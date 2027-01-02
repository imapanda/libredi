import type { SqlClient } from "./queue.ts";

/*
 * Taking jobs from a queue. pgmq.read takes them by id: it goes through every job that is not ready
 * (the retries and the deferred deliveries of a long outage, a million of them on a bad day) before
 * it finds one that is, and it serves a partner's 100,000 files before the 3 of another. The
 * statement here costs a few index pages whatever the queue holds, and takes:
 *
 * - the jobs never read before (`last_read_at IS NULL`), in turn between the groups of the queue (a
 *   partner, an endpoint: SendOptions.group), and in the order they became ready within a group;
 * - the jobs read before (a retry that is due, a job whose worker died, one handed back for later
 *   with no attempt counted), apart, every other claim while there are any, so that neither kind
 *   waits for the whole of the other. `read_ct` does not tell them: handing a job back lowers it;
 * - a job read before **alone**, whatever the batch: when a job of a batch kills its worker, every
 *   job of the batch has been read once more. Taken together again, they would all run out of
 *   attempts with it. Its lease lasts a random time too, from one to two times the lease asked for:
 *   the jobs that several consumers of one process had in hand when it died come back at different
 *   moments, and not together again at each attempt (#903).
 *
 * It needs the two indexes of `queueIndexes` (api.prepare_queue creates them on the queues of a
 * deployment), which PostgreSQL 18 walks from one group to the next without reading what is between
 * (a skip scan). Everything else of pgmq stays: its tables, its sends, `read_ct` as the fence.
 */

/** The header pgmq names the group of a job by, as its own grouped reads do. */
export const GROUP_HEADER = "x-pgmq-group";

/** The header that counts the runs of a job that went past its time limit. */
export const TIMEOUTS_HEADER = "x-libredi-timeouts";

/** The table of a queue, its name checked by the caller. */
export const queueTable = (queue: string): string => `pgmq."q_${queue}"`;

const GROUP = `(coalesce(headers->>'${GROUP_HEADER}', '') COLLATE "C")`;

/** The two kinds of jobs, which each have an index: never read, and read before. */
const FRESH = "last_read_at IS NULL";
const READ = "last_read_at IS NOT NULL";

/**
 * The indexes the claims walk, in place of pgmq's own on `vt`: as many entries to write for each
 * change of a job, since a job is in one of the two. The same as api.prepare_queue (packages/db).
 */
export const queueIndexes = (queue: string): readonly string[] => [
  `CREATE INDEX IF NOT EXISTS "q_${queue}_fresh_idx" ON ${queueTable(queue)} (${GROUP}, vt) WHERE ${FRESH}`,
  `CREATE INDEX IF NOT EXISTS "q_${queue}_read_idx" ON ${queueTable(queue)} (${GROUP}, vt) WHERE ${READ}`,
  `DROP INDEX IF EXISTS pgmq."q_${queue}_vt_idx"`,
];

/** The first ready jobs of a kind, by group then readiness, after (`>`) or up to (`<=`) a group. */
const ready = (table: string, kind: string, side: string, from: string, limit: string) =>
  `SELECT msg_id FROM ${table}
      WHERE ${kind} AND ${GROUP} ${side}
        AND vt > ${from}::timestamptz AND vt <= (SELECT clock_timestamp())
      ORDER BY ${GROUP}, vt LIMIT ${limit} FOR UPDATE SKIP LOCKED`;

/** How long the lease of a job read before lasts, in leases: see the top of this file. */
export const leasesOfARetry = (random: () => number = Math.random): number => 1 + random();

/**
 * $1 the lease in seconds, $2 the most fresh jobs, $3 and $4 the last group served of the jobs read
 * before and of the fresh ones, $5 and $6 what `vt` is known to be above for each, $7 whether the
 * jobs read before come first. The groups after the last one come first, then the others: each WITH
 * query runs only when what reads it asks for a row.
 */
const claimStatement = (queue: string): string => {
  const table = queueTable(queue);
  return `WITH
    read_next AS MATERIALIZED (${ready(table, READ, "> $3", "$5", "1")}),
    read_first AS MATERIALIZED (${ready(table, READ, "<= $3", "$5", "1")}),
    fresh_next AS MATERIALIZED (${ready(table, FRESH, "> $4", "$6", "$2")}),
    fresh_first AS MATERIALIZED (${ready(table, FRESH, "<= $4", "$6", "$2")}),
    read AS MATERIALIZED (
      SELECT msg_id FROM read_next
      UNION ALL SELECT msg_id FROM read_first WHERE NOT EXISTS (SELECT FROM read_next)
    ),
    fresh AS MATERIALIZED (
      SELECT msg_id FROM fresh_next
      UNION ALL SELECT msg_id FROM fresh_first WHERE NOT EXISTS (SELECT FROM fresh_next)
    ),
    picked AS MATERIALIZED (
      SELECT msg_id, again, row_number() OVER () AS place FROM (
        SELECT msg_id, true AS again FROM read WHERE $7::boolean OR NOT EXISTS (SELECT FROM fresh)
        UNION ALL
        SELECT msg_id, false AS again FROM fresh WHERE NOT $7::boolean OR NOT EXISTS (SELECT FROM read)
      ) AS either
    )
    UPDATE ${table} AS job
      SET vt = clock_timestamp()
          + make_interval(secs => $1::float8 * CASE WHEN picked.again THEN 1 + random() ELSE 1 END),
        read_ct = read_ct + 1,
        last_read_at = clock_timestamp()
      FROM picked WHERE job.msg_id = picked.msg_id
      RETURNING job.msg_id::text AS msg_id, job.read_ct, job.message,
        coalesce(job.headers->>'${GROUP_HEADER}', '') AS job_group,
        job.headers->>'${TIMEOUTS_HEADER}' AS timeouts,
        extract(epoch FROM clock_timestamp() - job.enqueued_at)::float8 AS age,
        picked.again, picked.place::int AS place`;
};

/** The earliest `vt` of the jobs of a kind, or now when it is later: one index entry per group. */
const earliest = (table: string, kind: string) => `(WITH RECURSIVE heads AS (
      (SELECT ${GROUP} AS job_group, vt FROM ${table} WHERE ${kind} ORDER BY ${GROUP}, vt LIMIT 1)
      UNION ALL
      SELECT next.job_group, next.vt FROM heads CROSS JOIN LATERAL (
        SELECT ${GROUP} AS job_group, vt FROM ${table}
          WHERE ${kind} AND ${GROUP} > heads.job_group ORDER BY ${GROUP}, vt LIMIT 1
      ) AS next
    ) SELECT least(min(vt), clock_timestamp()) - interval '1 microsecond' FROM heads)::text`;

const boundsStatement = (queue: string): string =>
  `SELECT ${earliest(queueTable(queue), READ)} AS read, ${earliest(queueTable(queue), FRESH)} AS fresh`;

/** A job just taken. */
export interface ClaimedRow {
  readonly msg_id: string;
  /** The attempt this is: what fences every later statement on the job. */
  readonly read_ct: number;
  readonly message: unknown;
  /** Its group (SendOptions.group), or an empty string. */
  readonly group: string;
  /** How many of its runs went past their time limit. */
  readonly timeouts: number;
  /** Seconds since it was sent. */
  readonly age: number;
}

/** How often the jobs read before come first when the last look found none, in milliseconds. */
const LOOK_FOR_READ_EVERY_MS = 1000;

/** A claim slower than this has walked what is gone and cannot be removed yet. */
const SLOW_CLAIM_MS = 25;

/** A slow claim is made once in this many times what it took: a twentieth of the consumer's time. */
const SLOW_CLAIM_SHARE = 20;

/** Longest time the claims start where the jobs began, in milliseconds: a job before that waits for it. */
const LONGEST_BOUND_MS = 10_000;

/**
 * Where a consumer is in its queue: the group it served last, and which kind of job comes first at
 * its next claim. One per consumer, kept from a claim to the next; a new one starts at the first
 * group.
 *
 * It also keeps the claims fast while PostgreSQL cannot remove what is gone: as long as an old
 * transaction runs (the dump of a backup, for half an hour), the index entries of every job done
 * since it began stay, at the front of their group. A claim that took long is followed by a look at
 * where the jobs begin, and the next ones start there, for 20 times what it took and ten seconds at
 * most. A job that appears before that place meanwhile (its sender sent it long before it committed,
 * or a replica that stops hands it back) waits until then, or for another consumer.
 */
export class Claims {
  readonly #clock: () => number;
  #readAfter = "";
  #freshAfter = "";
  #readAbove = "-infinity";
  #freshAbove = "-infinity";
  #boundedUntil = Number.NEGATIVE_INFINITY;
  #lookAgainAt = Number.NEGATIVE_INFINITY;
  #lookedForReadAt = Number.NEGATIVE_INFINITY;
  #foundRead = false;
  #readCameFirst = false;

  /** `clock` in milliseconds, for tests. */
  constructor(clock: () => number = () => performance.now()) {
    this.#clock = clock;
  }

  /** Takes the next jobs: up to `limit` never read before, or one read before. */
  async take(
    client: SqlClient,
    queue: string,
    leaseSeconds: number,
    limit: number,
  ): Promise<ClaimedRow[]> {
    const started = this.#clock();
    const readFirst = this.#foundRead
      ? !this.#readCameFirst
      : started - this.#lookedForReadAt >= LOOK_FOR_READ_EVERY_MS;
    const bounded = started < this.#boundedUntil;
    const { rows } = await client.query<{
      msg_id: string;
      read_ct: number;
      message: unknown;
      job_group: string;
      timeouts: string | null;
      age: number;
      again: boolean;
      place: number;
    }>(claimStatement(queue), [
      leaseSeconds,
      limit,
      this.#readAfter,
      this.#freshAfter,
      bounded ? this.#readAbove : "-infinity",
      bounded ? this.#freshAbove : "-infinity",
      readFirst,
    ]);
    const took = this.#clock() - started;
    rows.sort((a, b) => a.place - b.place);
    const jobs = rows.map((row) => ({
      msg_id: String(row.msg_id),
      read_ct: row.read_ct,
      message: row.message,
      group: row.job_group,
      timeouts: Number(row.timeouts ?? 0) || 0,
      age: Math.max(0, row.age),
    }));
    const last = rows.at(-1);
    const wasRead = last?.again === true;
    if (wasRead) this.#readAfter = last.job_group;
    else if (last !== undefined) this.#freshAfter = last.job_group;
    if (readFirst) this.#lookedForReadAt = started;
    if (readFirst || wasRead) this.#foundRead = wasRead;
    this.#readCameFirst = readFirst;
    if (!bounded && took > SLOW_CLAIM_MS && started >= this.#lookAgainAt) {
      // The jobs are taken: a look that fails must not lose them to their lease. The claims go on
      // as slow as they were, and the look is not tried again before its time.
      const found = await this.#bound(client, queue).catch(() => false);
      const now = this.#clock();
      this.#lookAgainAt = now + Math.min(SLOW_CLAIM_SHARE * (now - started), LONGEST_BOUND_MS);
      if (found) this.#boundedUntil = this.#lookAgainAt;
    }
    return jobs;
  }

  async #bound(client: SqlClient, queue: string): Promise<boolean> {
    const { rows } = await client.query<{ read: string; fresh: string }>(boundsStatement(queue));
    const bounds = rows[0];
    if (bounds === undefined) return false;
    this.#readAbove = bounds.read;
    this.#freshAbove = bounds.fresh;
    return true;
  }
}
