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
 * environment and direction, on the index of api.messages (environment_id, received_at). A file
 * received is an original: not a duplicate, whose bytes the archive had, nor a replay, which is no
 * new file. Where a message is now (`delivered`, `failed`) counts replays too.
 */
export const USAGE_SQL = `SELECT to_char(m.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
    e.key AS environment, m.direction,
    count(*) FILTER (WHERE m.duplicate_of IS NULL AND m.replay_of IS NULL)::text AS received,
    count(*) FILTER (WHERE m.duplicate_of IS NOT NULL)::text AS duplicates,
    count(*) FILTER (WHERE m.state IN ('delivered', 'acknowledged'))::text AS delivered,
    count(*) FILTER (WHERE m.state = 'failed')::text AS failed,
    coalesce(sum(a.size) FILTER (WHERE m.duplicate_of IS NULL AND m.replay_of IS NULL), 0)::text
      AS archived_bytes
  FROM api.messages m
  JOIN api.environments e ON e.id = m.environment_id
  LEFT JOIN api.archive_objects a ON a.sha256 = m.file_sha256
  WHERE e.key = ANY($3::text[]) AND m.received_at >= $1::timestamptz AND m.received_at < $2::timestamptz
  GROUP BY 1, 2, 3
  ORDER BY 1, 2, 3`;

export class PgUsageReader implements UsageReader {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async report(from: string, to: string, environments: readonly string[]): Promise<UsageRow[]> {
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
