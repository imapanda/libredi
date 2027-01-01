import type pg from "pg";
import {
  dayStart,
  nextDay,
  type UsageDirection,
  type UsageReader,
  type UsageRow,
  ZERO,
} from "../usage/meter.ts";

/*
 * The usage of GET /usage (#177, #582) read from the messages of the database: what it says
 * survives a restart and is the same on every replica, without a table of its own. A message that
 * retention removed is no longer counted.
 */

/**
 * The messages received from $1 until before $2, in the environments $3, per day (UTC),
 * environment and direction. A file received is an original: not a duplicate, whose bytes the
 * archive had, nor a replay, which is no new file. Where a message is now (`delivered`, `failed`)
 * counts replays too.
 *
 * The environments are found first, by id, so that the planner takes the index of api.messages
 * (environment_id, received_at) for a short period and joins the archive by a hash for a long one:
 * with 2 million messages in a year, about half a second for the 30 days of the console, and four
 * seconds for the year.
 */
export const USAGE_SQL = `SELECT to_char(u.day, 'YYYY-MM-DD') AS day, e.key AS environment, u.direction,
    u.received::text, u.duplicates::text, u.delivered::text, u.failed::text, u.archived_bytes::text
  FROM (
    SELECT (m.received_at AT TIME ZONE 'UTC')::date AS day, m.environment_id, m.direction,
      count(*) FILTER (WHERE m.duplicate_of IS NULL AND m.replay_of IS NULL) AS received,
      count(*) FILTER (WHERE m.duplicate_of IS NOT NULL) AS duplicates,
      count(*) FILTER (WHERE m.state IN ('delivered', 'acknowledged')) AS delivered,
      count(*) FILTER (WHERE m.state = 'failed') AS failed,
      coalesce(sum(a.size) FILTER (WHERE m.duplicate_of IS NULL AND m.replay_of IS NULL), 0)
        AS archived_bytes
    FROM api.messages m LEFT JOIN api.archive_objects a ON a.sha256 = m.file_sha256
    WHERE m.environment_id = ANY(ARRAY(SELECT id FROM api.environments WHERE key = ANY($3::text[])))
      AND m.received_at >= $1::timestamptz AND m.received_at < $2::timestamptz
    GROUP BY 1, 2, 3
  ) u JOIN api.environments e ON e.id = u.environment_id
  ORDER BY u.day, e.key, u.direction`;

/** Reports one replica reads at once, each on a connection of the pool. */
const REPORTS_AT_ONCE = 2;

/** As many reports are being read as a replica reads at once. */
export class UsageBusy extends Error {
  override readonly name = "UsageBusy";
  readonly statusCode = 503;
  readonly expose = true;
  readonly retryAfterSeconds = 5;
  constructor() {
    super("Other reports of usage are being read: try again in a few seconds.");
  }
}

export class PgUsageReader implements UsageReader {
  readonly #pool: pg.Pool;
  /** The reports being read, by what they ask. */
  readonly #reading = new Map<string, Promise<UsageRow[]>>();

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  /**
   * The same report asked again while it is read (a page reloaded) waits for the same query, and a
   * replica reads a few at once: a long period takes seconds on a connection that the intake needs.
   */
  async report(from: string, to: string, environments: readonly string[]): Promise<UsageRow[]> {
    const key = JSON.stringify([from, to, [...environments].sort()]);
    let reading = this.#reading.get(key);
    if (reading === undefined) {
      if (this.#reading.size >= REPORTS_AT_ONCE) throw new UsageBusy();
      reading = this.#read(from, to, environments).finally(() => this.#reading.delete(key));
      this.#reading.set(key, reading);
    }
    return reading;
  }

  async #read(from: string, to: string, environments: readonly string[]): Promise<UsageRow[]> {
    const { rows } = await this.#pool.query<{
      day: string;
      environment: string;
      direction: UsageDirection;
      received: string;
      duplicates: string;
      delivered: string;
      failed: string;
      archived_bytes: string;
    }>(USAGE_SQL, [dayStart(from), nextDay(to), [...environments]]);
    return rows.map((row) => ({
      ...ZERO,
      day: row.day,
      environment: row.environment,
      direction: row.direction,
      received: Number(row.received),
      duplicates: Number(row.duplicates),
      delivered: Number(row.delivered),
      failed: Number(row.failed),
      archivedBytes: Number(row.archived_bytes),
    }));
  }
}
