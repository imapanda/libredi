import { FilesystemArchive } from "@libredi/archive";
import type { JobEnvelope } from "@libredi/contracts/jobs";
import { connectionConfig, PgTokenRepository } from "@libredi/db";
import pg from "pg";
import {
  type AcknowledgementStore,
  ALERT_WINDOW_DAYS,
  type AlertMessageSource,
} from "../alerts/incidents.ts";
import type { AlertOutbox, AlertSettingsRepository } from "../alerts/service.ts";
import type { AuditLog } from "../audit/log.ts";
import type { StoredToken, TokenRepository } from "../auth/repository.ts";
import type { As2CertificateRepository } from "../configuration/as2.ts";
import type { ConfigurationRepository } from "../configuration/repository.ts";
import type { EndpointSecretRepository } from "../configuration/secrets.ts";
import { PartnerBusy, type PartnerUsage } from "../messages/partner-limits.ts";
import type {
  DuplicateCheck,
  DuplicateIntake,
  DuplicateVerdict,
  IntakeArchive,
  IntakePorts,
  IntakeUnitOfWork,
  ProcessingQueue,
} from "../messages/ports.ts";
import {
  ContentTaken,
  checkDuplicate,
  deliversAgain,
  HISTORY_LIMITS,
  IdempotencyKeyTaken,
  idsStartingWith,
  type MappingVersionRef,
  type MessageFilter,
  type MessageHistory,
  type MessageReceipt,
  type MessageRepository,
  type MessageState,
  REPLAYABLE_STATES,
  type ReplayRecord,
  ReplayRefused,
  type ResendOutcome,
  SameFile,
  type StateCount,
  type StoredAcknowledgement,
  type StoredIssue,
  type StoredMessage,
  type StoredOutput,
  type TakenOver,
  WouldDeliverAgain,
} from "../messages/repository.ts";
import type {
  AwaitedAcknowledgements,
  FailedUnhandled,
  InProgress,
  MessageFigures,
  MessageFiguresSource,
  StateCount as StateFigure,
} from "../metrics.ts";
import type { SpecificationRepository } from "../specifications/service.ts";
import type { UsageReader } from "../usage/meter.ts";
import {
  PgAcknowledgementStore,
  PgAlertMessageSource,
  PgAlertOutbox,
  PgAlertSettingsRepository,
} from "./alerts.ts";
import { PgAs2CertificateRepository } from "./as2-certificates.ts";
import { PgAuditLog } from "./audit.ts";
import { isRowId, PgConfigurationRepository, wroteRow } from "./configuration.ts";
import { PgEndpointSecretRepository } from "./endpoint-secrets.ts";
import { PgSpecificationRepository } from "./specifications.ts";
import { inTransaction, sharedPool } from "./transaction.ts";
import { PgUsageReader } from "./usage.ts";

/*
 * The api's ports on PostgreSQL (the schema of packages/db) and on the shared archive folder,
 * plugged in by server.ts when LIBREDI_DATABASE_URL is set. Adapters only: the intake, the routes
 * and the console are unchanged.
 *
 * Not atomic yet: the intake records the message, then sends its job, in two calls, as its ports
 * are shaped. ADR 10 wants one transaction; that needs a unit of work in the intake service, for
 * the api session to decide (#317).
 */

const UNIQUE_VIOLATION = "23505";

/** How `api.replay_message` refuses (migrations 0008 and 0010), as the api answers it. */
const REPLAY_REFUSALS: Readonly<Record<string, 404 | 409 | 422>> = {
  "23503": 404, // foreign_key_violation: no such message
  [UNIQUE_VIOLATION]: 409, // the idempotency key was used for another message
  "55000": 409, // object_not_in_prerequisite_state: neither failed, delivered nor acknowledged
  "22023": 422, // invalid_parameter_value: no flow or file, or versions that do not fit
};

const rowId = (value: string | null): string | null =>
  value !== null && isRowId(value) ? value : null;

interface MessageRow {
  id: string;
  environment: string;
  direction: "inbound" | "outbound";
  partner_id: string | null;
  endpoint_id: string | null;
  file_sha256: string;
  file_name: string | null;
  size: string;
  state: MessageState;
  duplicate_of: string | null;
  replay_of: string | null;
  received_at: Date;
  error_code: string | null;
  error_message: string | null;
}

const SELECT = `SELECT m.id, e.key AS environment, m.direction, m.partner_id::text AS partner_id,
    m.endpoint_id::text AS endpoint_id, encode(m.file_sha256, 'hex') AS file_sha256, m.file_name,
    coalesce(a.size, 0)::text AS size, m.state, m.duplicate_of, m.replay_of, m.received_at,
    m.error->>'code' AS error_code, m.error->>'message' AS error_message
  FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
  LEFT JOIN api.archive_objects a ON a.sha256 = m.file_sha256`;

const toMessage = (row: MessageRow): StoredMessage => ({
  id: row.id,
  environment: row.environment,
  direction: row.direction,
  partnerId: row.partner_id,
  endpointId: row.endpoint_id,
  fileSha256: row.file_sha256,
  fileName: row.file_name,
  size: Number(row.size),
  state: row.state,
  duplicateOf: row.duplicate_of,
  replayOf: row.replay_of,
  receivedAt: new Date(row.received_at),
  ...(row.error_code === null || row.error_message === null
    ? {}
    : { error: { code: row.error_code, message: row.error_message } }),
});

/** A LIKE pattern that matches `text` literally, anywhere. */
const containing = (text: string) =>
  `%${text.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;

/**
 * Where an adapter writes: the pool, each write in a transaction of its own, or the connection of
 * a unit of work (PgIntakeUnitOfWork), inside its transaction.
 */
type Db = pg.Pool | pg.PoolClient;

/**
 * What the partner $2 sent today in the environment $1, files and bytes of the originals, from the
 * row that counts its last day (migration 0054, #853), and its files since $3, counted on the index
 * messages_partner_recorded (migration 0027, #479): its inbound messages but replays, by the time
 * the database recorded them. Today is the day (UTC) of the database, which dates what it counts.
 * What it reads does not grow with the day, as long as $3 is a moment ago.
 */
export const PARTNER_USAGE_SQL = `SELECT coalesce(max(d.files), 0)::text AS files,
    coalesce(max(d.bytes), 0)::text AS bytes,
    (SELECT count(*) FROM api.messages m
      WHERE m.environment_id = (SELECT id FROM api.environments WHERE key = $1)
        AND m.partner_id = $2::bigint AND m.direction = 'inbound' AND m.replay_of IS NULL
        AND NOT m.replay AND m.recorded_at >= $3::timestamptz)::text AS recent
  FROM api.partner_days d
  WHERE d.partner_id = $2::bigint
    AND d.environment_id = (SELECT id FROM api.environments WHERE key = $1)
    AND d.day = (clock_timestamp() AT TIME ZONE 'UTC')::date`;

/** Longest a file waits for the other files of its partner to be recorded (#480). */
export const PARTNER_LOCK_TIMEOUT = "5s";

/**
 * The partner a message is recorded with, as SQL over the parameters named: the intake's, or, for a
 * file of the ERP (no partner at intake), the partner of the first enabled flow of its endpoint in
 * its direction. The insert stores this one, so the duplicate check and the lookup of an original
 * must look for it too, or a second copy of an ERP file misses its original (#427).
 */
function recordedPartner(p: {
  environment: string;
  direction: string;
  partner: string;
  endpoint: string;
}) {
  return `coalesce(${p.partner}::bigint, (SELECT f.partner_id FROM api.flows f
      JOIN api.environments fe ON fe.id = f.environment_id
      WHERE fe.key = ${p.environment} AND f.enabled AND f.direction = ${p.direction}
        AND f.source_endpoint_id::text = ${p.endpoint} ORDER BY f.id LIMIT 1))`;
}

/**
 * Runs `work` in a transaction of its own on the pool, or in a savepoint of the unit of work's
 * transaction: a statement refused there (a unique violation) is undone alone, and the
 * transaction can go on to say why.
 */
async function atomically(db: Db, work: (client: pg.PoolClient) => Promise<void>): Promise<void> {
  if (db instanceof pg.Pool) return inTransaction(db, work);
  await db.query("SAVEPOINT adapter_write");
  try {
    await work(db);
    await db.query("RELEASE SAVEPOINT adapter_write");
  } catch (error) {
    await db.query("ROLLBACK TO SAVEPOINT adapter_write");
    throw error;
  }
}

export class PgMessageRepository implements MessageRepository {
  readonly #pool: Db;

  constructor(pool: Db) {
    this.#pool = pool;
  }

  async insert(value: StoredMessage, idempotencyKey?: string): Promise<void> {
    try {
      await atomically(this.#pool, async (client) => {
        await client.query(
          "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), $2) ON CONFLICT DO NOTHING",
          [value.fileSha256, value.size],
        );
        // The direction is the intake's (#326), stored as it answered it, and so is the endpoint, by
        // its id (#376 resolves the names the connectors give). The intake gives no flow yet: the flow
        // is the endpoint's in that direction, or else the partner's only flow in that direction. The partner is the
        // intake's; when it gives none (a file from the ERP), the flow's, which numbering needs.
        // The column of the idempotency key comes with the schema of #237: named only when a key is
        // given, so that an intake without one works on the schema of main.
        const [keyColumn, keyValue] =
          idempotencyKey === undefined ? ["", ""] : [", idempotency_key", ", $11"];
        const recorded = await client.query(
          `WITH env AS (SELECT id FROM api.environments WHERE key = $2),
            ep AS (SELECT en.id FROM api.endpoints en JOIN env ON en.environment_id = env.id
                  WHERE en.id::text = $5),
            fl AS (SELECT f.id, f.partner_id FROM api.flows f JOIN env ON f.environment_id = env.id
                  WHERE f.enabled AND f.direction = $3 AND f.source_endpoint_id = (SELECT id FROM ep)
                  ORDER BY f.id LIMIT 1),
            fallback AS (SELECT min(f.id) AS id FROM api.flows f JOIN env ON f.environment_id = env.id
                  WHERE f.enabled AND f.direction = $3 AND f.partner_id = $4::bigint HAVING count(*) = 1)
          INSERT INTO api.messages (id, environment_id, direction, partner_id, endpoint_id, flow_id,
            file_sha256, file_name, state, duplicate_of, received_at${keyColumn})
          SELECT $1, env.id, $3,
            coalesce($4::bigint, (SELECT partner_id FROM fl)), (SELECT id FROM ep),
            coalesce((SELECT id FROM fl), (SELECT id FROM fallback)),
            decode($6, 'hex'), $7, $8, $9, $10${keyValue}
          FROM env`,
          [
            value.id,
            value.environment,
            value.direction,
            rowId(value.partnerId),
            value.endpointId,
            value.fileSha256,
            value.fileName,
            value.state,
            value.duplicateOf,
            value.receivedAt,
            ...(idempotencyKey === undefined ? [] : [idempotencyKey]),
          ],
        );
        // Without the environment's row nothing is recorded: the unit of work must not go on to
        // send the job of a message that does not exist (#419).
        wroteRow(recorded, value.environment);
      });
    } catch (error) {
      const { code, constraint } = error as { code?: string; constraint?: string };
      if (
        code === UNIQUE_VIOLATION &&
        constraint === "messages_idempotency_key" &&
        idempotencyKey !== undefined
      ) {
        const earlier = await this.findByIdempotencyKey(value.environment, idempotencyKey);
        if (earlier !== undefined) throw new IdempotencyKeyTaken(earlier.id);
      }
      if (code === UNIQUE_VIOLATION && constraint === "messages_same_content") {
        // The same file, from the same partner and direction, recorded at the same moment by
        // another request: the original is that one.
        const partner = recordedPartner({
          environment: "$1",
          direction: "$2",
          partner: "$3",
          endpoint: "$5",
        });
        const [original] = (
          await this.#pool.query<{ id: string }>(
            `SELECT m.id FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
              WHERE e.key = $1 AND m.direction = $2 AND m.partner_id IS NOT DISTINCT FROM ${partner}
                AND m.file_sha256 = decode($4, 'hex') AND m.duplicate_of IS NULL
                AND NOT m.replay`,
            [
              value.environment,
              value.direction,
              rowId(value.partnerId),
              value.fileSha256,
              value.endpointId,
            ],
          )
        ).rows;
        if (original !== undefined) throw new ContentTaken(original.id);
      }
      throw error;
    }
  }

  /**
   * Calls `api.replay_message`, which holds the rules (migration 0010): the versions are those of
   * the mappings of the message's flow, in order, read from api.mapping_versions by mapping and
   * number; it writes `message.replay` to the audit log of the schema. In the intake's unit of
   * work (PgIntakeUnitOfWork), it runs in a savepoint of its transaction, with the job. A replay
   * already made with the same idempotency key is given back as it is (`replayed`). Two requests
   * with the same key at the same moment (a double click, a client retrying a slow answer) are put
   * in a row by a lock of the transaction on the key (#583): the second waits for the first to
   * commit, then finds its replay and gives it back, so that one job is sent and one replay is
   * recorded, never two.
   */
  async replay(record: ReplayRecord): Promise<{ message: StoredMessage; replayed: boolean }> {
    const original = await this.findById(record.originalId);
    if (original === undefined || original.environment !== record.environment) {
      throw new ReplayRefused(404, "There is no message with this id in this environment.");
    }
    if (record.idempotencyKey !== null) {
      const earlier = await this.findByIdempotencyKey(record.environment, record.idempotencyKey);
      if (earlier !== undefined) {
        if (earlier.replayOf !== original.id) {
          throw new ReplayRefused(
            409,
            `This Idempotency-Key was used for message ${earlier.id}. Use a new key for a new replay.`,
          );
        }
        return { message: earlier, replayed: true };
      }
    }
    let made: StoredMessage | undefined;
    let earlier: StoredMessage | undefined;
    try {
      await atomically(this.#pool, async (client) => {
        if (record.idempotencyKey !== null) {
          // Held until the transaction ends: a request with the same key waits here, then sees
          // the replay the first one committed (each statement reads what is committed).
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `libredi.replay.${record.environment}.${record.idempotencyKey}`,
          ]);
          const [row] = (
            await client.query<MessageRow>(
              `${SELECT} WHERE e.key = $1 AND m.idempotency_key = $2`,
              [record.environment, record.idempotencyKey],
            )
          ).rows;
          if (row !== undefined) {
            earlier = toMessage(row);
            return;
          }
        }
        if (original.duplicateOf !== null) {
          const first = await client.query(
            "SELECT FROM api.messages WHERE id = $1 AND encode(file_sha256, 'hex') = $2",
            [original.duplicateOf, original.fileSha256],
          );
          if (first.rowCount !== 0) throw new SameFile(original.duplicateOf);
        }
        checkDuplicate(original, record);
        // One still in progress is refused by the function below.
        const again = REPLAYABLE_STATES.includes(original.state)
          ? await this.#deliversAgain(client, original.id)
          : undefined;
        if (again !== undefined && !record.deliverAgain) throw new WouldDeliverAgain(again);
        const versions = (
          await client.query<{ id: string | null }>(
            `SELECT v.id::text AS id
              FROM unnest($1::text[], $2::int[]) WITH ORDINALITY AS c(mapping_id, version, position)
              LEFT JOIN api.mapping_versions v ON v.mapping_id::text = c.mapping_id AND v.version = c.version
              ORDER BY c.position`,
            [record.versions.map((v) => v.mappingId), record.versions.map((v) => v.version)],
          )
        ).rows;
        const missing = versions.findIndex((row) => row.id === null);
        if (missing !== -1) {
          const step = record.versions[missing];
          throw new ReplayRefused(
            422,
            `Mapping ${step?.mappingId} has no version ${step?.version}.`,
          );
        }
        const [replay] = (
          await client.query<{ id: string }>(
            "SELECT api.replay_message($1, 'token', $2, $3::bigint[], $4, $5, $6::bigint, $7) AS id",
            [
              original.id,
              record.actor.id,
              versions.map((row) => row.id),
              record.reason,
              record.idempotencyKey,
              rowId(record.flowId),
              record.newOrders,
            ],
          )
        ).rows;
        const [row] = (await client.query<MessageRow>(`${SELECT} WHERE m.id = $1`, [replay?.id]))
          .rows;
        made = row === undefined ? undefined : toMessage(row);
      });
    } catch (error) {
      const { code, message } = error as { code?: string; message?: string };
      const status = code === undefined ? undefined : REPLAY_REFUSALS[code];
      if (status !== undefined) {
        throw new ReplayRefused(status, `The replay is refused: ${message}.`);
      }
      throw error;
    }
    if (earlier !== undefined) {
      if (earlier.replayOf !== original.id) {
        throw new ReplayRefused(
          409,
          `This Idempotency-Key was used for message ${earlier.id}. Use a new key for a new replay.`,
        );
      }
      return { message: earlier, replayed: true };
    }
    if (made === undefined) throw new Error("api.replay_message gave no message");
    return { message: made, replayed: false };
  }

  /**
   * Why a replay would deliver again, inside its transaction: the messages of one file, which
   * replays link, are replayed one after the other (a lock of the transaction on the first of
   * them), so that two people who replay at the same moment do not both pass. Few messages each
   * time, by the primary key and the index on replay_of.
   */
  async #deliversAgain(client: pg.PoolClient, id: string): Promise<string | undefined> {
    // The message, the one it replays, and so on up to the first one received; then, for a copy
    // found a duplicate, the message it repeats.
    const up = (
      await client.query<{ id: string; copied: boolean }>(
        `WITH RECURSIVE up AS (
            SELECT id, replay_of, duplicate_of, 0 AS step, false AS copied
              FROM api.messages WHERE id = $1
            UNION ALL
            SELECT m.id, m.replay_of, m.duplicate_of, up.step + 1, up.copied OR up.replay_of IS NULL
              FROM up JOIN api.messages m ON m.id = coalesce(up.replay_of, up.duplicate_of)
          )
          SELECT id, copied FROM up ORDER BY step`,
        [id],
      )
    ).rows;
    const before = up.filter((row) => !row.copied).map((row) => row.id);
    const first = before.at(-1) ?? id;
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `libredi.replayed.${up.at(-1)?.id ?? id}`,
    ]);
    // Read under the lock: what another replay committed while this one waited is seen.
    const { rows } = await client.query<{
      id: string;
      state: MessageState;
      errorCode: string | undefined;
      inPart: boolean;
      deliveredSince: boolean;
      copy: boolean;
    }>(
      `WITH RECURSIVE family AS (
          SELECT id, false AS copy FROM api.messages WHERE id = $1
          UNION ALL
          SELECT m.id, f.copy OR m.copy FROM family f CROSS JOIN LATERAL (
            SELECT r.id, false AS copy FROM api.messages r WHERE r.replay_of = f.id
            UNION ALL
            SELECT d.id, true FROM api.messages d WHERE d.duplicate_of = f.id
          ) m
        )
        SELECT m.id, family.copy, m.state, m.error->>'code' AS "errorCode", EXISTS (
            SELECT FROM api.outputs o JOIN api.output_files f ON f.output_id = o.id
              WHERE o.message_id = m.id AND f.delivered_at IS NOT NULL) AS "inPart",
            EXISTS (SELECT FROM api.transitions t, api.messages asked
              WHERE t.message_id = m.id AND t.to_state = 'delivered'
                AND asked.id = $2 AND t.at > asked.received_at) AS "deliveredSince"
          FROM family JOIN api.messages m USING (id) ORDER BY m.id DESC`,
      [first, id],
    );
    const message = rows.find((row) => row.id === id);
    if (message === undefined) return undefined;
    return deliversAgain(
      message,
      rows.filter((row) => row.id !== id && (!before.includes(row.id) || row.deliveredSince)),
    );
  }

  async takenOver(ids: readonly string[]): Promise<ReadonlyMap<string, TakenOver>> {
    if (ids.length === 0) return new Map();
    const { rows } = await this.#pool.query<{ of: string; id: string; state: MessageState }>(
      `SELECT o.id AS of, t.id, t.state FROM unnest($1::uuid[]) AS o(id)
        CROSS JOIN LATERAL (
          WITH RECURSIVE later AS (
            SELECT r.id, r.state FROM api.messages r WHERE r.replay_of = o.id
            UNION ALL
            SELECT r.id, r.state FROM later l JOIN api.messages r ON r.replay_of = l.id
          )
          SELECT id, state FROM later ORDER BY state = 'failed', id DESC LIMIT 1
        ) t`,
      [[...ids]],
    );
    return new Map(rows.map((row) => [row.of, { id: row.id, state: row.state }]));
  }

  async findById(id: string): Promise<StoredMessage | undefined> {
    const [row] = (await this.#pool.query<MessageRow>(`${SELECT} WHERE m.id = $1`, [id])).rows;
    return row === undefined ? undefined : toMessage(row);
  }

  async findByIdempotencyKey(environment: string, key: string): Promise<StoredMessage | undefined> {
    const [row] = (
      await this.#pool.query<MessageRow>(`${SELECT} WHERE e.key = $1 AND m.idempotency_key = $2`, [
        environment,
        key,
      ])
    ).rows;
    return row === undefined ? undefined : toMessage(row);
  }

  /**
   * Newest first by the time of reception, each page on an index (migration 0039): that of the
   * environment or of the partner, those of the failed messages and of the duplicates, all in that
   * order; the table of the messages in progress; the index of the file names. Only a state that
   * most messages end in (delivered, acknowledged) has none: a list of it is read from the newest
   * messages, and is slow where no message is in it. The environment is given by its id, read
   * first: joined by its key, it would be a filter on the messages of every environment.
   */
  async list(filter: MessageFilter): Promise<StoredMessage[]> {
    if (filter.partnerId !== undefined && !isRowId(filter.partnerId)) return [];
    const values: unknown[] = [filter.environment];
    const where = ["m.environment_id = (SELECT id FROM api.environments WHERE key = $1)"];
    const parameter = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    // No index has `state`: a failed message and a duplicate are found by what only they have, which
    // the schema guarantees (an error, an original). Not with `state` besides: PostgreSQL would take
    // the two conditions for independent, and expect next to nothing.
    if (filter.state === "failed") where.push("m.error IS NOT NULL");
    else if (filter.state === "duplicate") where.push("m.duplicate_of IS NOT NULL");
    else if (filter.state !== undefined) {
      where.push(`m.state = ${parameter(filter.state)}`);
      if (IN_PROGRESS.includes(filter.state))
        where.push("m.id IN (SELECT message_id FROM api.messages_in_progress)");
    }
    if (filter.partnerId !== undefined)
      where.push(`m.partner_id =${parameter(filter.partnerId)}::bigint`);
    if (filter.receivedFrom !== undefined)
      where.push(`m.received_at >= ${parameter(filter.receivedFrom)}`);
    if (filter.receivedTo !== undefined)
      where.push(`m.received_at < ${parameter(filter.receivedTo)}`);
    if (filter.text !== undefined) {
      const named = `m.file_name ILIKE ${parameter(containing(filter.text))}`;
      const ids = idsStartingWith(filter.text);
      where.push(
        ids === undefined
          ? named
          : `(${named} OR m.id BETWEEN ${parameter(ids.first)}::uuid AND ${parameter(ids.last)}::uuid)`,
      );
    }
    if (filter.before !== undefined) {
      // Where the page before stopped. Retention may have removed that message meanwhile: the time
      // in its id, when the api recorded it, then stands for it. A file is never recorded before it
      // is received, so nothing is skipped, and what came between the two is given again. An id
      // that is no message's and has no time starts from the newest.
      const before = `${parameter(filter.before)}::uuid`;
      where.push(`(m.received_at, m.id) < (coalesce(
          (SELECT received_at FROM api.messages WHERE id = ${before}),
          uuid_extract_timestamp(${before}), 'infinity'), ${before})`);
    }
    const limit = parameter(filter.limit);
    const sql = `${SELECT} WHERE ${where.join(" AND ")}
      ORDER BY m.received_at DESC, m.id DESC LIMIT ${limit}`;
    return (await this.#pool.query<MessageRow>(sql, values)).rows.map(toMessage);
  }

  /** On the index of the environment and the reception time: a period of days reads few pages. */
  async counts(environment: string, since: Date): Promise<StateCount[]> {
    const rows = (
      await this.#pool.query<{ partner_id: string | null; state: MessageState; count: string }>(
        `SELECT m.partner_id::text AS partner_id, m.state, count(*)::text AS count
          FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
          WHERE e.key = $1 AND m.received_at >= $2
          GROUP BY m.partner_id, m.state`,
        [environment, since],
      )
    ).rows;
    return rows.map((row) => ({
      partnerId: row.partner_id,
      state: row.state,
      count: Number(row.count),
    }));
  }

  async flowOf(id: string): Promise<string | null | undefined> {
    const [row] = (
      await this.#pool.query<{ flow_id: string | null }>(
        "SELECT flow_id::text AS flow_id FROM api.messages WHERE id = $1",
        [id],
      )
    ).rows;
    return row === undefined ? undefined : row.flow_id;
  }

  /**
   * An advisory lock of the transaction on the partner of an environment: the intake's unit of
   * work takes it before it reads the partner's usage and records a file, and keeps it until it
   * commits (#480). The first key names the lock's purpose, the second the partner. A unit waits
   * PARTNER_LOCK_TIMEOUT at most, holding its connection: past it, PartnerBusy (503). The wait
   * alone does not spare the pool: what does is how many files come in at once, a few per replica
   * through `POST /messages` (CONCURRENT_UPLOADS), as many as the connectors send through the
   * archived route.
   */
  async lockPartner(environment: string, partnerId: string): Promise<void> {
    await this.#pool.query(`SET LOCAL lock_timeout = '${PARTNER_LOCK_TIMEOUT}'`);
    try {
      await this.#pool.query("SELECT pg_advisory_xact_lock(7230480, hashtext($1 || ':' || $2))", [
        environment,
        partnerId,
      ]);
    } catch (error) {
      if ((error as { code?: unknown }).code === "55P03") {
        throw new PartnerBusy("Other files of the partner are being recorded. Retry in a moment.");
      }
      throw error;
    }
    await this.#pool.query("SET LOCAL lock_timeout = DEFAULT");
  }

  async partnerUsage(
    environment: string,
    partnerId: string,
    _day: Date,
    recent: Date,
  ): Promise<PartnerUsage> {
    if (!isRowId(partnerId)) return { files: 0, bytes: 0, recentFiles: 0 };
    const [row] = (
      await this.#pool.query<{ files: string; bytes: string; recent: string }>(PARTNER_USAGE_SQL, [
        environment,
        partnerId,
        recent,
      ])
    ).rows;
    return {
      files: Number(row?.files ?? 0),
      bytes: Number(row?.bytes ?? 0),
      recentFiles: Number(row?.recent ?? 0),
    };
  }

  async resendAcknowledgement(
    environment: string,
    id: string,
    sha256: string,
  ): Promise<ResendOutcome> {
    const { rows } = await this.#pool.query<{ outcome: ResendOutcome }>(
      "SELECT api.resend_acknowledgement($1, $2, $3) AS outcome",
      [environment, id, sha256],
    );
    return rows[0]?.outcome ?? "unknown";
  }

  /**
   * Reads what the worker recorded of a message (#122): api.transitions, the error of
   * api.messages, api.documents (migration 0015), api.outputs and their files, and the messages
   * that replay it, and its acknowledgements (migration 0038). Small queries on the indexes of message_id, none of them a scan.
   */
  async history(id: string): Promise<MessageHistory | undefined> {
    const [message] = (
      await this.#pool.query<{
        error: unknown;
        replay_of: string | null;
        replay_ids: string[] | null;
      }>(
        `SELECT error, replay_of, replay_mapping_version_ids::text[] AS replay_ids
          FROM api.messages WHERE id = $1`,
        [id],
      )
    ).rows;
    if (message === undefined) return undefined;
    const transitions = (
      await this.#pool.query<{
        from_state: MessageState;
        to_state: MessageState;
        at: Date;
        component: string;
        flow_id: string | null;
        mapping_version_ids: string[] | null;
        detail: unknown;
      }>(
        `SELECT from_state, to_state, at, component, flow_id::text AS flow_id,
            mapping_version_ids::text[] AS mapping_version_ids, detail
          FROM api.transitions WHERE message_id = $1 ORDER BY id LIMIT $2`,
        [id, HISTORY_LIMITS.transitions + 1],
      )
    ).rows;
    const documents = (
      await this.#pool.query<{
        position: number;
        reference: string | null;
        message_type: string | null;
        message_version: string | null;
        edifact_sha256: string | null;
        edifact_size: string | null;
        canonical_sha256: string | null;
        canonical_size: string | null;
      }>(
        `SELECT d.position, d.reference, d.message_type, d.message_version,
            encode(d.edifact_sha256, 'hex') AS edifact_sha256, ea.size::text AS edifact_size,
            encode(d.canonical_sha256, 'hex') AS canonical_sha256, ca.size::text AS canonical_size
          FROM api.documents d
          LEFT JOIN api.archive_objects ea ON ea.sha256 = d.edifact_sha256
          LEFT JOIN api.archive_objects ca ON ca.sha256 = d.canonical_sha256
          WHERE d.message_id = $1 ORDER BY d.position LIMIT $2`,
        [id, HISTORY_LIMITS.documents],
      )
    ).rows;
    const files = (
      await this.#pool.query<{
        version: number;
        created_at: Date;
        mapping_version_ids: string[];
        file_name: string;
        sha256: string;
        size: string;
        delivered_at: Date | null;
        receipt: MessageReceipt | null;
      }>(
        `SELECT o.version, o.created_at, o.mapping_version_ids::text[] AS mapping_version_ids,
            f.file_name, encode(f.sha256, 'hex') AS sha256, a.size::text AS size, f.delivered_at,
            f.receipt
          FROM api.outputs o
          JOIN api.output_files f ON f.output_id = o.id
          JOIN api.archive_objects a ON a.sha256 = f.sha256
          WHERE o.message_id = $1 ORDER BY o.version, f.file_name LIMIT $2`,
        [id, HISTORY_LIMITS.outputFiles],
      )
    ).rows;
    const acknowledgements = (
      await this.#pool.query<{
        role: string;
        position: number;
        interchange_reference: string;
        outcome: StoredAcknowledgement["outcome"];
        at: Date;
        file_name: string | null;
        sha256: string;
        size: string;
        control_reference: string | null;
        delivered_at: Date | null;
        failed_at: Date | null;
        error: unknown;
        contrl_message_id: string | null;
        applied: boolean | null;
        count: string;
      }>(
        `SELECT count(*) OVER () AS count, a.role, a.position, a.interchange_reference, a.outcome, a.at, f.file_name,
            encode(a.sha256, 'hex') AS sha256, o.size::text AS size, a.control_reference,
            a.delivered_at, a.failed_at, a.error, a.contrl_message_id, a.applied
          FROM api.acknowledgements a
          JOIN api.message_files f
            ON f.message_id = a.message_id AND f.role = a.role AND f.sha256 = a.sha256
          JOIN api.archive_objects o ON o.sha256 = a.sha256
          WHERE a.message_id = $1 ORDER BY a.id DESC LIMIT $2`,
        [id, HISTORY_LIMITS.acknowledgements],
      )
    ).rows.reverse();
    // What was sent last: an outbound message is known by its last interchange.
    const [sent] = (
      await this.#pool.query<{ requested: boolean | null; awaited_since: Date | null }>(
        `SELECT acknowledgement_requested AS requested, acknowledgement_awaited_since AS awaited_since
          FROM api.interchanges WHERE message_id = $1 AND direction = 'outbound'
          ORDER BY position DESC LIMIT 1`,
        [id],
      )
    ).rows;
    const replays = (
      await this.#pool.query<{ id: string; state: MessageState; received_at: Date }>(
        `SELECT id, state, received_at FROM api.messages WHERE replay_of = $1
          ORDER BY id DESC LIMIT $2`,
        [id, HISTORY_LIMITS.replays],
      )
    ).rows;
    // A history cut at its first moves may miss the last move to `mapped`: read it on its own.
    const truncated = transitions.length > HISTORY_LIMITS.transitions;
    const [lastMapped] = truncated
      ? (
          await this.#pool.query<{
            at: Date;
            flow_id: string | null;
            mapping_version_ids: string[] | null;
          }>(
            `SELECT at, flow_id::text AS flow_id, mapping_version_ids::text[] AS mapping_version_ids
              FROM api.transitions WHERE message_id = $1 AND to_state = 'mapped'
              ORDER BY id DESC LIMIT 1`,
            [id],
          )
        ).rows
      : [];
    // The mapping versions named by the moves, the outputs and the replay, with the name of their
    // mapping and their number (#452), and the names of the flows: two lookups by primary key. A
    // version is never deleted (the api has no right to), so every id is found.
    const versionIds = [
      ...new Set([
        ...(lastMapped?.mapping_version_ids ?? []),
        ...transitions.flatMap((row) => row.mapping_version_ids ?? []),
        ...files.flatMap((row) => row.mapping_version_ids),
        ...(message.replay_ids ?? []),
      ]),
    ];
    const versions = new Map(
      versionIds.length === 0
        ? []
        : (
            await this.#pool.query<{
              id: string;
              mapping_id: string;
              name: string;
              version: number;
            }>(
              `SELECT v.id::text AS id, v.mapping_id::text AS mapping_id, m.name, v.version
                FROM api.mapping_versions v JOIN api.mappings m ON m.id = v.mapping_id
                WHERE v.id = ANY($1::bigint[])`,
              [versionIds],
            )
          ).rows.map((row) => [
            row.id,
            { versionId: row.id, mappingId: row.mapping_id, name: row.name, version: row.version },
          ]),
    );
    const named = (ids: readonly string[] | null): MappingVersionRef[] =>
      (ids ?? []).flatMap((versionId) => {
        const found = versions.get(versionId);
        return found === undefined ? [] : [found];
      });
    const flowIds = [
      ...new Set(
        [...transitions, ...(lastMapped === undefined ? [] : [lastMapped])].flatMap((row) =>
          row.flow_id === null ? [] : [row.flow_id],
        ),
      ),
    ];
    const flowNames = new Map(
      flowIds.length === 0
        ? []
        : (
            await this.#pool.query<{ id: string; name: string }>(
              "SELECT id::text AS id, name FROM api.flows WHERE id = ANY($1::bigint[])",
              [flowIds],
            )
          ).rows.map((row) => [row.id, row.name]),
    );
    const outputs: StoredOutput[] = [];
    for (const file of files) {
      let output = outputs.at(-1);
      if (output?.version !== file.version) {
        output = {
          version: file.version,
          createdAt: new Date(file.created_at),
          mappings: named(file.mapping_version_ids),
          files: [],
        };
        outputs.push(output);
      }
      (output.files as StoredOutput["files"][number][]).push({
        fileName: file.file_name,
        sha256: file.sha256,
        size: Number(file.size),
        deliveredAt: file.delivered_at === null ? null : new Date(file.delivered_at),
        receipt: file.receipt,
      });
    }
    const archived = (sha256: string | null, size: string | null) =>
      sha256 === null ? null : { sha256, size: Number(size ?? 0) };
    return {
      error: storedError(message.error),
      transitions: transitions.slice(0, HISTORY_LIMITS.transitions).map((row) => {
        const detail = jsonObject(row.detail);
        return {
          from: row.from_state,
          to: row.to_state,
          at: new Date(row.at),
          component: row.component,
          flowId: row.flow_id,
          flowName: row.flow_id === null ? null : (flowNames.get(row.flow_id) ?? null),
          // The worker names the versions it ran in the detail (`orders-in@3`) when they are not
          // ids of api.mapping_versions.
          mappingVersions: row.mapping_version_ids ?? strings(detail?.["mappingVersions"]),
          mappings: named(row.mapping_version_ids),
          error: codeAndMessage(detail?.["error"]),
        };
      }),
      transitionsTruncated: transitions.length > HISTORY_LIMITS.transitions,
      documents: documents.map((row) => ({
        position: row.position,
        reference: row.reference,
        messageType: row.message_type,
        messageVersion: row.message_version,
        edifact: archived(row.edifact_sha256, row.edifact_size),
        canonical: archived(row.canonical_sha256, row.canonical_size),
      })),
      outputs,
      replays: replays.map((row) => ({
        id: row.id,
        state: row.state,
        receivedAt: new Date(row.received_at),
      })),
      // The versions stay when retention removed the message it replays.
      replayedWith:
        message.replay_of === null && message.replay_ids === null
          ? null
          : named(message.replay_ids),
      acknowledgements: {
        requested: sent?.requested ?? null,
        awaitedSince: dateOrNull(sent?.awaited_since),
        count: Number(acknowledgements[0]?.count ?? 0),
        items: acknowledgements.map((row) => ({
          direction: row.role === "acknowledgement-sent" ? "sent" : "received",
          position: row.position,
          interchange: row.interchange_reference,
          outcome: row.outcome,
          at: new Date(row.at),
          file: { fileName: row.file_name, sha256: row.sha256, size: Number(row.size) },
          reference: row.control_reference,
          deliveredAt: dateOrNull(row.delivered_at),
          failedAt: dateOrNull(row.failed_at),
          error: codeAndMessage(row.error),
          messageId: row.contrl_message_id,
          applied: row.applied,
        })),
      },
      ...(truncated
        ? {
            processedWith:
              lastMapped === undefined
                ? null
                : {
                    flow:
                      lastMapped.flow_id === null
                        ? null
                        : {
                            id: lastMapped.flow_id,
                            name: flowNames.get(lastMapped.flow_id) ?? null,
                          },
                    mappings: named(lastMapped.mapping_version_ids),
                    at: new Date(lastMapped.at),
                  },
          }
        : {}),
    };
  }
}

/*
 * The jsonb the worker writes (api.messages.error, api.transitions.detail), read defensively: a
 * value of another shape is left out rather than failing the page that shows it.
 */

const jsonObject = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

const count = (value: unknown, min: number): number | null =>
  Number.isSafeInteger(value) && (value as number) >= min ? (value as number) : null;

const dateOrNull = (value: Date | null | undefined): Date | null =>
  value === null || value === undefined ? null : new Date(value);

function codeAndMessage(value: unknown): { code: string; message: string } | null {
  const object = jsonObject(value);
  const code = text(object?.["code"]);
  const message = text(object?.["message"]);
  return code === null || message === null ? null : { code, message };
}

function storedIssue(value: unknown): StoredIssue | undefined {
  const issue = jsonObject(value);
  const offset = count(issue?.["offset"], 0);
  const severity = issue?.["severity"];
  const known = codeAndMessage(issue);
  if (issue === undefined || known === null || offset === null) return undefined;
  if (severity !== "error" && severity !== "warning") return undefined;
  return {
    ...known,
    severity,
    expected: text(issue["expected"]),
    found: text(issue["found"]),
    tag: text(issue["tag"]),
    element: count(issue["element"], 1),
    component: count(issue["component"], 1),
    offset,
  };
}

function storedError(value: unknown): MessageHistory["error"] {
  const known = codeAndMessage(value);
  if (known === null) return null;
  const error = jsonObject(value);
  const issues = Array.isArray(error?.["issues"]) ? (error["issues"] as unknown[]) : [];
  return {
    ...known,
    issues: issues.map(storedIssue).filter((issue) => issue !== undefined),
    issueCount: count(error?.["issueCount"], 0),
  };
}

/**
 * Duplicates by content, read from the originals in api.messages. The claim is the insertion: the
 * unique index on content admits one original, and a copy recorded at the same moment fails its
 * insertion; the intake then gives its keys back (nothing to do here) and the sender retries.
 */
export class PgDuplicateCheck implements DuplicateCheck {
  readonly #pool: Db;

  constructor(pool: Db) {
    this.#pool = pool;
  }

  async check(intake: DuplicateIntake): Promise<DuplicateVerdict> {
    // The original is looked for with the partner the message will be recorded with (#427), and
    // is never a replay, which is a message of its own with the same content.
    const partner = recordedPartner({
      environment: "$1",
      direction: "$2",
      partner: "$3",
      endpoint: "$6",
    });
    const [row] = (
      await this.#pool.query<{ id: string }>(
        `SELECT m.id FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
          WHERE e.key = $1 AND m.direction = $2 AND m.partner_id IS NOT DISTINCT FROM ${partner}
            AND m.file_sha256 = decode($4, 'hex') AND m.duplicate_of IS NULL
            AND NOT m.replay AND m.id <> $5::uuid`,
        [
          intake.environment,
          intake.direction,
          rowId(intake.partnerId),
          intake.contentSha256,
          intake.messageId,
          intake.endpointId ?? null,
        ],
      )
    ).rows;
    return row === undefined ? { duplicate: false } : { duplicate: true, duplicateOf: row.id };
  }

  async release(_messageId: string): Promise<void> {
    // Nothing was written by check: the insertion that failed claimed nothing.
  }
}

/** The steps of processing, received to mapped: a message there has not reached its end. */
const IN_PROGRESS = ["received", "parsed", "validated", "mapped"];

/**
 * Whether nobody acknowledged the alert of a message, as SQL: its incident is incidentId of
 * @libredi/alerts, the kind, the message and when it entered its state, in milliseconds.
 */
const alertOpen = (kind: string, environment: string, message: string, since: string) =>
  `NOT EXISTS (
    SELECT FROM api.alert_acknowledgements k
    WHERE k.environment_id = ${environment} AND k.incident = encode(sha256(convert_to(
      '${kind}' || chr(10) || ${message} || chr(10) || to_char(
        ${since} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'UTF8')), 'hex')
  )`;

/**
 * The figures of metrics.ts, each from a query of its own that reads what it counts and no more. Not
 * one snapshot: a message that moves between two queries may be in both figures, or in neither, until
 * the next count, a minute later.
 */
export class PgMessageFigures implements MessageFiguresSource {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  /**
   * Every environment comes back, and every step, those at zero too. One query that fails fails the
   * count: the figures of before stay, with their time.
   */
  async read(): Promise<MessageFigures> {
    const steps = await this.#steps();
    return {
      states: [...steps, ...(await this.#failed())],
      inProgress: steps,
      failedUnhandled: await this.#failedUnhandled(),
      acknowledgements: await this.#acknowledgements(),
      nextTokenExpiry: await this.#nextTokenExpiry(),
    };
  }

  /**
   * The messages in each step, and since when the oldest is in it (api.messages_in_progress).
   * `updated_at` is when a message entered its state: api.apply_transition alone writes it.
   */
  async #steps(): Promise<(StateFigure & InProgress)[]> {
    const { rows } = await this.#pool.query<{
      environment: string;
      state: string;
      count: string;
      oldest_seconds: number;
    }>(
      `SELECT e.key AS environment, s.state, coalesce(p.count, 0) AS count,
          coalesce(extract(epoch FROM now() - p.since), 0)::float8 AS oldest_seconds
        FROM api.environments e
        CROSS JOIN unnest($1::text[]) AS s(state)
        LEFT JOIN (
          SELECT m.environment_id, m.state, count(*) AS count, min(m.updated_at) AS since
          FROM api.messages_in_progress p JOIN api.messages m ON m.id = p.message_id
          GROUP BY m.environment_id, m.state
        ) p ON p.environment_id = e.id AND p.state = s.state`,
      [IN_PROGRESS],
    );
    return rows.map(({ environment, state, count, oldest_seconds }) => ({
      environment,
      state,
      count: Number(count),
      oldestSeconds: Math.max(0, oldest_seconds),
    }));
  }

  /** The failed messages, handled or not, from the index of those that have an error alone. */
  async #failed(): Promise<StateFigure[]> {
    const { rows } = await this.#pool.query<{ environment: string; count: string }>(
      `SELECT e.key AS environment, (
          SELECT count(*) FROM api.messages m
          WHERE m.environment_id = e.id AND m.error IS NOT NULL
        ) AS count
        FROM api.environments e`,
    );
    return rows.map(({ environment, count }) => ({
      environment,
      state: "failed",
      count: Number(count),
    }));
  }

  /**
   * The failed messages that wait for a person, among those the in-app alerts look back at. One that
   * was replayed waits for nobody: its replay carries it on. Nor does one whose alert a person
   * acknowledged.
   * None where the saved alert settings turn the alerts on failed messages off: nothing could be
   * acknowledged there (#668).
   */
  async #failedUnhandled(): Promise<FailedUnhandled[]> {
    const { rows } = await this.#pool.query<{ environment: string; count: string }>(
      `SELECT e.key AS environment, CASE WHEN a.settings -> 'failed' = 'false'::jsonb THEN 0 ELSE (
          SELECT count(*) FROM api.messages m
          WHERE m.environment_id = e.id AND m.error IS NOT NULL
            AND m.received_at >= now() - make_interval(hours => $1)
            AND NOT EXISTS (SELECT FROM api.messages r WHERE r.replay_of = m.id)
            AND ${alertOpen(
              "failed",
              "e.id",
              "m.id",
              `coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id),
                m.received_at)`,
            )}
        ) END AS count
        FROM api.environments e
        LEFT JOIN api.alert_settings a ON a.environment_id = e.id`,
      [ALERT_WINDOW_DAYS * 24],
    );
    return rows.map(({ environment, count }) => ({ environment, count: Number(count) }));
  }

  /**
   * The messages whose interchange asked its partner for a CONTRL that has not come (#653), from the
   * index of those that are awaited alone. Not past the days the in-app alerts look back, and not one
   * sent before the api kept whether it asked: a partner that was asked nothing would be told late.
   * Nor one that a person dealt with: the message replayed, or its alert acknowledged.
   */
  async #acknowledgements(): Promise<AwaitedAcknowledgements[]> {
    const { rows } = await this.#pool.query<{
      environment: string;
      awaited: string;
      oldest_seconds: number;
    }>(
      `SELECT e.key AS environment, count(DISTINCT i.message_id) AS awaited,
          coalesce(extract(epoch FROM now() - min(i.acknowledgement_awaited_since)), 0)::float8
            AS oldest_seconds
        FROM api.environments e
        LEFT JOIN api.interchanges i ON i.environment_id = e.id AND i.acknowledgement_requested
          AND i.acknowledgement_awaited_since >= now() - make_interval(hours => $1)
          AND NOT EXISTS (SELECT FROM api.messages r WHERE r.replay_of = i.message_id)
          AND ${alertOpen(
            "missing-acknowledgement",
            "e.id",
            "i.message_id",
            "(SELECT max(t.at) FROM api.transitions t WHERE t.message_id = i.message_id)",
          )}
        GROUP BY e.key`,
      [ALERT_WINDOW_DAYS * 24],
    );
    return rows.map(({ environment, awaited, oldest_seconds }) => ({
      environment,
      awaited: Number(awaited),
      oldestSeconds: Math.max(0, oldest_seconds),
    }));
  }

  /**
   * The expiry of the unrevoked token that expires first, or that expired less than a week ago: what
   * used it has just stopped. Not the tokens made for 30 days or less, whose end was the intention,
   * nor the bootstrap token of .env, which lasts a day.
   */
  async #nextTokenExpiry(): Promise<Date | undefined> {
    const { rows } = await this.#pool.query<{ next: Date | null }>(
      `SELECT min(t.expires_at) AS next FROM api.tokens t
        WHERE t.revoked_at IS NULL AND NOT t.bootstrap
          AND t.expires_at > now() - interval '7 days'
          AND t.expires_at - t.created_at > interval '30 days'`,
    );
    return rows[0]?.next ?? undefined;
  }
}

/** Jobs to the worker: pgmq.send on the queue (api.grant_send lets the api send to `messages`). */
export class PgProcessingQueue implements ProcessingQueue {
  readonly #pool: Db;

  constructor(pool: Db) {
    this.#pool = pool;
  }

  async send(queue: string, job: JobEnvelope, group?: string): Promise<void> {
    // pgmq's own header for a group, which the claims of packages/queue read.
    const headers = group === undefined ? null : JSON.stringify({ "x-pgmq-group": group });
    await this.#pool.query("SELECT pgmq.send($1, $2::jsonb, $3::jsonb)", [
      queue,
      JSON.stringify(job),
      headers,
    ]);
  }
}

/** The TokenRepository of the api on api.tokens (packages/db, #318). */
export class PgTokens implements TokenRepository {
  readonly #pool: pg.Pool;
  readonly #repository: PgTokenRepository;

  constructor(pool: pg.Pool) {
    this.#pool = sharedPool(pool);
    this.#repository = new PgTokenRepository(this.#pool);
  }

  insert(token: StoredToken): Promise<void> {
    return this.#repository.insert(token);
  }

  // The database always gives a token's environments (migration 0010): a TokenRecord read back is
  // a StoredToken.
  async findById(id: string): Promise<StoredToken | undefined> {
    return (await this.#repository.findById(id)) as StoredToken | undefined;
  }

  async list(): Promise<StoredToken[]> {
    return (await this.#repository.list()) as StoredToken[];
  }

  /**
   * With `check`, one transaction: the admin tokens and the target are locked (FOR UPDATE) before
   * the check runs, so that two revocations at the same moment are checked one after the other
   * (the last admin token cannot be revoked twice over).
   */
  async revoke(
    id: string,
    at: Date,
    check?: (target: StoredToken, admins: readonly StoredToken[]) => void,
  ): Promise<StoredToken | undefined> {
    if (check === undefined)
      return (await this.#repository.revoke(id, at)) as StoredToken | undefined;
    return inTransaction(this.#pool, async (client) => {
      await client.query(
        "SELECT id FROM api.tokens WHERE role = 'admin' OR id = $1 ORDER BY id FOR UPDATE",
        [id],
      );
      const tokens = new PgTokenRepository(client);
      const target = (await tokens.findById(id)) as StoredToken | undefined;
      if (target === undefined) return target;
      // The check sees the token as it is, revoked or retiring (a rotation refuses one already
      // replaced), under the lock.
      const admins = (await tokens.list()).filter((token) => token.role === "admin");
      check(target, admins as StoredToken[]);
      if (target.revokedAt !== null && target.revokedAt.getTime() <= at.getTime()) return target;
      return (await tokens.revoke(id, at)) as StoredToken | undefined;
    });
  }
}

/**
 * The unit of work of the intake (#376): the claim of the duplicate keys, the message and its
 * `message.parse` job, in one transaction on one connection (ADR 10), or none of them (#369).
 */
export class PgIntakeUnitOfWork implements IntakeUnitOfWork {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async run<T>(work: (ports: IntakePorts) => Promise<T>): Promise<T> {
    return inTransaction(this.#pool, (client) =>
      work({
        duplicates: new PgDuplicateCheck(client),
        messages: new PgMessageRepository(client),
        queue: new PgProcessingQueue(client),
      }),
    );
  }
}

export interface PostgresStorage {
  readonly tokens: TokenRepository;
  readonly messages: MessageRepository;
  readonly duplicates: DuplicateCheck;
  readonly queue: ProcessingQueue;
  readonly archive: IntakeArchive;
  readonly unitOfWork: IntakeUnitOfWork;
  readonly configuration: ConfigurationRepository;
  /** The audit log, in the database: shared by the replicas, kept across restarts (#468). */
  readonly audit: AuditLog;
  readonly endpointSecrets: EndpointSecretRepository;
  readonly as2Certificates: As2CertificateRepository;
  readonly specifications: SpecificationRepository;
  readonly alertMessages: AlertMessageSource;
  readonly alertAcknowledgements: AcknowledgementStore;
  readonly figures: MessageFiguresSource;
  readonly alertSettings: AlertSettingsRepository;
  readonly alertTests: AlertOutbox;
  readonly usage: UsageReader;
  /** Answers when the database runs a statement for this api, on its own connections (/readyz). */
  ping(): Promise<void>;
  close(): Promise<void>;
}

export interface PostgresStorageOptions {
  /**
   * Longest a statement may run before PostgreSQL cancels it (#396): an expensive query cannot
   * hold a connection of the pool. Default {@link STATEMENT_TIMEOUT_MS}.
   */
  readonly statementTimeoutMs?: number;
  /** Longest to open a connection, or to wait for a free one. Default 10 s (@libredi/db). */
  readonly connectTimeoutMs?: number;
  /**
   * Longest a transaction may stay open and idle before PostgreSQL ends its session: one left
   * open by a fault would hold its locks. Above the longest route. None by default.
   */
  readonly idleInTransactionTimeoutMs?: number;
  /**
   * Connections of the pool, at most: each counts against PostgreSQL's max_connections, with
   * those of the other replicas and services (docs/operations.md#connections). Default 10.
   */
  readonly maxConnections?: number;
}

const STATEMENT_TIMEOUT_MS = 30_000;

/** Everything the api keeps, on PostgreSQL and on the archive folder shared with the services. */
export async function postgresStorage(
  databaseUrl: string,
  archiveDir: string,
  options: PostgresStorageOptions = {},
): Promise<PostgresStorage> {
  const pool = new pg.Pool({
    // Nothing waits for ever for a database that does not answer (docs/failure-modes.md).
    ...connectionConfig(databaseUrl, {
      statementMs: options.statementTimeoutMs ?? STATEMENT_TIMEOUT_MS,
      ...(options.connectTimeoutMs === undefined ? {} : { connectMs: options.connectTimeoutMs }),
      ...(options.idleInTransactionTimeoutMs === undefined
        ? {}
        : { idleInTransactionMs: options.idleInTransactionTimeoutMs }),
    }),
    max: options.maxConnections ?? 10,
  });
  // A session that PostgreSQL ends (one of the timeouts above, a restart) emits "error" on its
  // client, or on the pool when the client is idle. Unheard, the event would stop the process; the
  // query that used the client fails on its own, and the pool drops a client that is broken.
  pool.on("error", () => {});
  pool.on("connect", (client) => {
    client.on("error", () => {});
  });
  return {
    tokens: new PgTokens(pool),
    messages: new PgMessageRepository(pool),
    duplicates: new PgDuplicateCheck(pool),
    queue: new PgProcessingQueue(pool),
    unitOfWork: new PgIntakeUnitOfWork(pool),
    configuration: new PgConfigurationRepository(pool),
    audit: new PgAuditLog(pool),
    endpointSecrets: new PgEndpointSecretRepository(pool),
    as2Certificates: new PgAs2CertificateRepository(pool),
    specifications: new PgSpecificationRepository(pool),
    alertMessages: new PgAlertMessageSource(pool),
    alertAcknowledgements: new PgAcknowledgementStore(pool),
    figures: new PgMessageFigures(pool),
    alertSettings: new PgAlertSettingsRepository(pool),
    alertTests: new PgAlertOutbox(pool),
    usage: new PgUsageReader(pool),
    archive: await FilesystemArchive.open(archiveDir),
    ping: async () => {
      await pool.query("SELECT 1");
    },
    close: () => pool.end(),
  };
}
