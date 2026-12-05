import fc from "fast-check";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * Recurring jobs without a leader (#89): replicas of the worker call worker.run_due_schedules at
 * the same moments, and each period of a schedule still gives one job.
 */

const T0 = Date.parse("2030-10-15T00:00:00Z");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

describe.skipIf(TEST_DATABASE_URL === "")("schedules", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  let created = 0;

  /** A new queue and an hourly schedule on it, first due at T0. Returns the queue. */
  const schedule = async (spec: { every?: string; dailyAt?: string } = { every: "1 hour" }) => {
    const queue = `ticks_${created++}`;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE libredi_owner");
      await client.query("SELECT pgmq.create($1)", [queue]);
      await client.query("SELECT api.grant_queue($1, 'libredi_worker')", [queue]);
      await client.query(
        "INSERT INTO worker.schedules (name, queue, job, every, daily_at, next_run_at) VALUES ($1, $2, $3, $4, $5, $6)",
        [
          queue.replaceAll("_", "-"),
          queue,
          { type: "retention.sweep", version: 1 },
          spec.every ?? null,
          spec.dailyAt ?? null,
          iso(T0),
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return queue;
  };

  /** One replica's call, as the worker, at a given time. */
  const run = async (at: number) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE libredi_worker");
      const { rows } = await client.query("SELECT * FROM worker.run_due_schedules(10, $1)", [
        iso(at),
      ]);
      await client.query("COMMIT");
      return rows;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };

  const sent = async (queue: string) =>
    (
      await pool.query<{ message: { enqueuedAt: string; payload: { scheduledFor: string } } }>(
        `SELECT message FROM pgmq.q_${queue} ORDER BY msg_id`,
      )
    ).rows.map((row) => row.message.payload.scheduledFor);

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    pool = new pg.Pool({ connectionString: database.url, max: 8 });
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  it("sends a job when a schedule is due, with the time it was due, and not before", async () => {
    const queue = await schedule();
    await run(T0 - 1000);
    expect(await sent(queue)).toEqual([]);
    await run(T0 + 5_000);
    expect(await sent(queue)).toEqual(["2030-10-15T00:00:00Z"]);
    await run(T0 + 10_000);
    expect(await sent(queue)).toHaveLength(1);
  });

  it("sends one job after a long stop, and stays on its grid", async () => {
    const queue = await schedule();
    await run(T0 + 5 * HOUR + 17 * 60_000);
    await run(T0 + 5 * HOUR + 59 * 60_000);
    await run(T0 + 6 * HOUR);
    expect(await sent(queue)).toEqual(["2030-10-15T00:00:00Z", "2030-10-15T06:00:00Z"]);
  });

  it("runs a daily schedule once a day at its time, in UTC", async () => {
    const queue = await schedule({ dailyAt: "02:30" });
    for (const at of [T0, T0 + HOUR, T0 + 2.5 * HOUR, T0 + 3 * HOUR, T0 + 26.5 * HOUR])
      await run(at);
    expect(await sent(queue)).toEqual([
      "2030-10-15T00:00:00Z",
      "2030-10-15T02:30:00Z",
      "2030-10-16T02:30:00Z",
    ]);
  });

  it("refuses a schedule with both or neither of every and daily_at, or too frequent", async () => {
    const insert = (every: string | null, daily: string | null) =>
      pool.query(
        "INSERT INTO worker.schedules (name, queue, job, every, daily_at, next_run_at) VALUES ('x', 'x', '{}', $1, $2, now())",
        [every, daily],
      );
    await expect(insert(null, null)).rejects.toMatchObject({ code: "23514" });
    await expect(insert("1 hour", "02:00")).rejects.toMatchObject({ code: "23514" });
    await expect(insert("10 seconds", null)).rejects.toMatchObject({ code: "23514" });
  });

  // Several replicas call at the same moments: each due time still gives one job, never two.
  it("never sends a period twice, whatever the replicas", { timeout: 60_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .array(fc.integer({ min: 0, max: 10 * 60 }), { minLength: 1, maxLength: 12 })
          .map((minutes) => [...minutes].sort((a, b) => a - b)),
        fc.integer({ min: 2, max: 6 }),
        async (minutes, replicas) => {
          const queue = await schedule();
          for (const minute of minutes) {
            await Promise.all(Array.from({ length: replicas }, () => run(T0 + minute * 60_000)));
          }
          // The model: one replica alone, calling at the same moments.
          let next = T0;
          const expected: string[] = [];
          for (const minute of minutes) {
            const now = T0 + minute * 60_000;
            if (now >= next) {
              expected.push(iso(next).replace(".000Z", "Z"));
              next = next + HOUR * (Math.floor((now - next) / HOUR) + 1);
            }
          }
          expect(await sent(queue)).toEqual(expected);
        },
      ),
      { numRuns: 15 },
    );
  });
});
