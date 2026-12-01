import { FilesystemArchive } from "@libredi/archive";
import type { JobEnvelope } from "@libredi/contracts/jobs";
import { PgTokenRepository } from "@libredi/db";
import pg from "pg";
import type { StoredToken, TokenRepository } from "../auth/repository.ts";
import type {
  DuplicateCheck,
  DuplicateIntake,
  DuplicateVerdict,
  IntakeArchive,
  ProcessingQueue,
} from "../messages/ports.ts";
import {
  IdempotencyKeyTaken,
  type MessageFilter,
  type MessageRepository,
  type MessageState,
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
  received_at: Date;
}

const SELECT = `SELECT m.id, e.key AS environment, m.direction, m.partner_id::text AS partner_id,
    m.endpoint_id::text AS endpoint_id, encode(m.file_sha256, 'hex') AS file_sha256, m.file_name,
    coalesce(a.size, 0)::text AS size, m.state, m.duplicate_of, m.received_at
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
      // The flow of the message, until the worker decides it from UNH: the flow that reads from
      // the endpoint, or the only flow of the partner in that direction.
      await client.query(
        `INSERT INTO api.messages (id, environment_id, direction, partner_id, endpoint_id, flow_id,
           file_sha256, file_name, state, duplicate_of, idempotency_key, received_at)
         SELECT $1, e.id, $3, $4::bigint, $5::bigint,
           coalesce(
             (SELECT f.id FROM api.flows f WHERE f.environment_id = e.id AND f.enabled
                AND f.direction = $3 AND f.source_endpoint_id = $5::bigint LIMIT 1),
             (SELECT min(f.id) FROM api.flows f WHERE f.environment_id = e.id AND f.enabled
                AND f.direction = $3 AND f.partner_id = $4::bigint HAVING count(*) = 1)),
           decode($6, 'hex'), $7, $8, $9, $10, $11
         FROM api.environments e WHERE e.key = $2`,
        [
          value.id,
          value.environment,
          value.direction,
          rowId(value.partnerId),
          rowId(value.endpointId),
          value.fileSha256,
          value.fileName,
          value.state,
          value.duplicateOf,
          idempotencyKey ?? null,
          value.receivedAt,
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
  readonly #repository: PgTokenRepository;

  constructor(pool: pg.Pool) {
    this.#repository = new PgTokenRepository(pool);
  }

  insert(token: StoredToken): Promise<void> {
    return this.#repository.insert(token);
  }

  async findById(id: string): Promise<StoredToken | undefined> {
    return this.#repository.findById(id);
  }

  async list(): Promise<StoredToken[]> {
    return this.#repository.list();
  }

  async revoke(id: string, at: Date): Promise<StoredToken | undefined> {
    return this.#repository.revoke(id, at);
  }
}

export interface PostgresStorage {
  readonly tokens: TokenRepository;
  readonly messages: MessageRepository;
  readonly duplicates: DuplicateCheck;
  readonly queue: ProcessingQueue;
  readonly archive: IntakeArchive;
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
    archive: await FilesystemArchive.open(archiveDir),
    close: () => pool.end(),
  };
}
