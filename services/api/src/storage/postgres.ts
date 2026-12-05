import { FilesystemArchive } from "@libredi/archive";
import type { JobEnvelope } from "@libredi/contracts/jobs";
import { PgTokenRepository } from "@libredi/db";
import pg from "pg";
import type { StoredToken, TokenRepository } from "../auth/repository.ts";
import type {
  DuplicateCheck,
  DuplicateIntake,
  DuplicateVerdict,
  EndpointDirectory,
  IntakeArchive,
  ProcessingQueue,
} from "../messages/ports.ts";
import {
  IdempotencyKeyTaken,
  type MessageFilter,
  type MessageRepository,
  type MessageState,
  type ReplayRecord,
  ReplayRefused,
  type StoredMessage,
} from "../messages/repository.ts";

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

/**
 * A message with the same content was recorded at the same moment (the unique index
 * `messages_same_content`): this one is its duplicate. The intake records it as such (#327 review,
 * point 5; the api moves this error to messages/ports.ts).
 */
export class ContentTaken extends Error {
  override readonly name = "ContentTaken";
  readonly existingId: string;
  constructor(existingId: string) {
    super(`a message with the same content was recorded at the same moment: ${existingId}`);
    this.existingId = existingId;
  }
}
const ROW_ID = /^[1-9][0-9]{0,18}$/;
const rowId = (value: string | null): string | null =>
  value !== null && ROW_ID.test(value) ? value : null;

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
}

const SELECT = `SELECT m.id, e.key AS environment, m.direction, m.partner_id::text AS partner_id,
    m.endpoint_id::text AS endpoint_id, encode(m.file_sha256, 'hex') AS file_sha256, m.file_name,
    coalesce(a.size, 0)::text AS size, m.state, m.duplicate_of, m.replay_of, m.received_at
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
});

/** A LIKE pattern that matches `text` literally, anywhere. */
const containing = (text: string) =>
  `%${text.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;

export class PgMessageRepository implements MessageRepository {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async insert(value: StoredMessage, idempotencyKey?: string): Promise<void> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), $2) ON CONFLICT DO NOTHING",
        [value.fileSha256, value.size],
      );
      // The direction is the intake's (#326), stored as it answered it. The intake gives no flow
      // yet: the flow is the endpoint's (by id or by name, as the connectors name endpoints) in
      // that direction, or else the partner's only flow in that direction. The partner is the
      // intake's; when it gives none (a file from the ERP), the flow's, which numbering needs.
      // The column of the idempotency key comes with the schema of #237: named only when a key is
      // given, so that an intake without one works on the schema of main.
      const [keyColumn, keyValue] =
        idempotencyKey === undefined ? ["", ""] : [", idempotency_key", ", $11"];
      await client.query(
        `WITH env AS (SELECT id FROM api.environments WHERE key = $2),
            ep AS (SELECT en.id FROM api.endpoints en JOIN env ON en.environment_id = env.id
                  WHERE en.id::text = $5 OR en.name = $5 LIMIT 1),
            fl AS (SELECT f.id, f.partner_id FROM api.flows f JOIN env ON f.environment_id = env.id
                  WHERE f.enabled AND f.direction = $3 AND f.source_endpoint_id = (SELECT id FROM ep) LIMIT 1),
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
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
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
        const [original] = (
          await this.#pool.query<{ id: string }>(
            `SELECT m.id FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
              WHERE e.key = $1 AND m.direction = $2 AND m.partner_id IS NOT DISTINCT FROM $3::bigint
                AND m.file_sha256 = decode($4, 'hex') AND m.duplicate_of IS NULL`,
            [value.environment, value.direction, rowId(value.partnerId), value.fileSha256],
          )
        ).rows;
        if (original !== undefined) throw new ContentTaken(original.id);
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Calls `api.replay_message`, which holds the rules (migration 0010): the versions are those of
   * the mappings of the message's flow, in order, read from api.mapping_versions by mapping and
   * number; it writes `message.replay` to the audit log of the schema. Whether this call made the
   * replay or gave back an earlier one (same idempotency key) is read from the row's transaction.
   */
  async replay(record: ReplayRecord): Promise<{ message: StoredMessage; replayed: boolean }> {
    const original = await this.findById(record.originalId);
    if (original === undefined || original.environment !== record.environment) {
      throw new ReplayRefused(404, "There is no message with this id in this environment.");
    }
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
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
        throw new ReplayRefused(422, `Mapping ${step?.mappingId} has no version ${step?.version}.`);
      }
      const [made] = (
        await client.query<{ id: string }>(
          "SELECT api.replay_message($1, 'token', $2, $3::bigint[], $4, $5) AS id",
          [
            original.id,
            record.actor.id,
            versions.map((row) => row.id),
            record.reason,
            record.idempotencyKey,
          ],
        )
      ).rows;
      const [row] = (
        await client.query<MessageRow & { mine: boolean }>(
          `${SELECT.replace("SELECT ", "SELECT m.xmin = pg_current_xact_id()::xid AS mine, ")} WHERE m.id = $1`,
          [made?.id],
        )
      ).rows;
      await client.query("COMMIT");
      if (row === undefined) throw new Error("api.replay_message gave no message");
      return { message: toMessage(row), replayed: !row.mine };
    } catch (error) {
      await client.query("ROLLBACK");
      const { code, message } = error as { code?: string; message?: string };
      const status = code === undefined ? undefined : REPLAY_REFUSALS[code];
      if (status !== undefined) {
        throw new ReplayRefused(status, `The replay is refused: ${message}.`);
      }
      throw error;
    } finally {
      client.release();
    }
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

  async list(filter: MessageFilter): Promise<StoredMessage[]> {
    const values: unknown[] = [filter.environment];
    const where = ["e.key = $1"];
    const parameter = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    if (filter.state !== undefined) where.push(`m.state = ${parameter(filter.state)}`);
    if (filter.partnerId !== undefined)
      where.push(`m.partner_id::text = ${parameter(filter.partnerId)}`);
    if (filter.receivedFrom !== undefined)
      where.push(`m.received_at >= ${parameter(filter.receivedFrom)}`);
    if (filter.receivedTo !== undefined)
      where.push(`m.received_at < ${parameter(filter.receivedTo)}`);
    if (filter.text !== undefined) {
      const text = parameter(containing(filter.text));
      where.push(`(m.file_name ILIKE ${text} OR m.id::text ILIKE ${text})`);
    }
    if (filter.before !== undefined) where.push(`m.id < ${parameter(filter.before)}::uuid`);
    const limit = parameter(filter.limit);
    const sql = `${SELECT} WHERE ${where.join(" AND ")} ORDER BY m.id DESC LIMIT ${limit}`;
    return (await this.#pool.query<MessageRow>(sql, values)).rows.map(toMessage);
  }
}

/**
 * Duplicates by content, read from the originals in api.messages. The claim is the insertion: the
 * unique index on content admits one original, and a copy recorded at the same moment fails its
 * insertion; the intake then gives its keys back (nothing to do here) and the sender retries.
 */
export class PgDuplicateCheck implements DuplicateCheck {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async check(intake: DuplicateIntake): Promise<DuplicateVerdict> {
    const [row] = (
      await this.#pool.query<{ id: string }>(
        `SELECT m.id FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
          WHERE e.key = $1 AND m.direction = $2 AND m.partner_id IS NOT DISTINCT FROM $3::bigint
            AND m.file_sha256 = decode($4, 'hex') AND m.duplicate_of IS NULL AND m.id <> $5::uuid`,
        [
          intake.environment,
          intake.direction,
          rowId(intake.partnerId),
          intake.contentSha256,
          intake.messageId,
        ],
      )
    ).rows;
    return row === undefined ? { duplicate: false } : { duplicate: true, duplicateOf: row.id };
  }

  async release(_messageId: string): Promise<void> {
    // Nothing was written by check: the insertion that failed claimed nothing.
  }
}

/**
 * The endpoints of api.endpoints, for the intake to take a file's direction and partner from the
 * endpoint it came through (#326): named as the connectors name them, or by id. A disabled endpoint
 * is unknown: a file from it is refused (422) rather than guessed.
 */
export class PgEndpointDirectory implements EndpointDirectory {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async endpoint(
    environment: string,
    endpointId: string,
  ): Promise<{ id: string; partnerId: string | null } | undefined> {
    const [row] = (
      await this.#pool.query<{ id: string; partner_id: string | null }>(
        `SELECT en.id::text AS id, en.partner_id::text AS partner_id
          FROM api.endpoints en JOIN api.environments e ON e.id = en.environment_id
          WHERE e.key = $1 AND (en.name = $2 OR en.id::text = $2) AND en.enabled
          ORDER BY en.name = $2 DESC LIMIT 1`,
        [environment, endpointId],
      )
    ).rows;
    return row === undefined ? undefined : { id: row.id, partnerId: row.partner_id };
  }
}

/** Jobs to the worker: pgmq.send on the queue (api.grant_queue gives the api `messages`). */
export class PgProcessingQueue implements ProcessingQueue {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async send(queue: string, job: JobEnvelope): Promise<void> {
    await this.#pool.query("SELECT pgmq.send($1, $2::jsonb)", [queue, JSON.stringify(job)]);
  }
}

/** The TokenRepository of the api on api.tokens (packages/db, #318). */
export class PgTokens implements TokenRepository {
  readonly #pool: pg.Pool;
  readonly #repository: PgTokenRepository;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
    this.#repository = new PgTokenRepository(pool);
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
   * With a check (#376: the last admin may not be revoked), the target and the admins are locked
   * in one transaction, so that two revocations at once cannot both pass it.
   */
  async revoke(
    id: string,
    at: Date,
    check?: (target: StoredToken, admins: readonly StoredToken[]) => void,
  ): Promise<StoredToken | undefined> {
    if (check === undefined)
      return (await this.#repository.revoke(id, at)) as StoredToken | undefined;
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT id FROM api.tokens WHERE role = 'admin' OR id = $1 ORDER BY id FOR UPDATE",
        [id],
      );
      const tokens = new PgTokenRepository(client);
      const target = (await tokens.findById(id)) as StoredToken | undefined;
      if (target === undefined || target.revokedAt !== null) {
        await client.query("COMMIT");
        return target;
      }
      const admins = (await tokens.list()).filter((token) => token.role === "admin");
      check(target, admins as StoredToken[]);
      const revoked = await tokens.revoke(id, at);
      await client.query("COMMIT");
      return revoked as StoredToken | undefined;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

export interface PostgresStorage {
  readonly tokens: TokenRepository;
  readonly messages: MessageRepository;
  readonly duplicates: DuplicateCheck;
  readonly queue: ProcessingQueue;
  readonly archive: IntakeArchive;
  readonly endpoints: EndpointDirectory;
  close(): Promise<void>;
}

/** Everything the api keeps, on PostgreSQL and on the archive folder shared with the services. */
export async function postgresStorage(
  databaseUrl: string,
  archiveDir: string,
): Promise<PostgresStorage> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  return {
    tokens: new PgTokens(pool),
    messages: new PgMessageRepository(pool),
    duplicates: new PgDuplicateCheck(pool),
    queue: new PgProcessingQueue(pool),
    endpoints: new PgEndpointDirectory(pool),
    archive: await FilesystemArchive.open(archiveDir),
    close: () => pool.end(),
  };
}
