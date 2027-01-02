import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Claims } from "./claims.ts";
import { type Job, JobTypes } from "./jobs.ts";
import {
  consume,
  createQueue,
  JobTimeoutError,
  PermanentError,
  processJobs,
  type SqlClient,
  sendJob,
} from "./queue.ts";
import { buffersOfClaim } from "./testing.ts";

/*
 * On a real PostgreSQL with pgmq, where PGlite cannot show it: a handler stuck in a query past its
 * time limit, several replicas on one queue, rows that an old transaction keeps, and two clocks that
 * do not agree. Runs when LIBREDI_TEST_DATABASE_URL names such a database (scripts/chaos-queue.sh
 * sets it before the chaos test), on queues of its own, removed afterwards.
 */

const URL_ = process.env["LIBREDI_TEST_DATABASE_URL"] ?? "";

const types = new JobTypes([
  { type: "message.parse", version: 1, payloadSchema: { type: "object" } },
]);
const job: Job = {
  type: "message.parse",
  version: 1,
  messageId: "0190c2a4-7b2e-7c3d-8e4f-000000000001",
  environment: "test",
  enqueuedAt: "2030-10-15T08:30:00Z",
  payload: {},
};

describe.skipIf(URL_ === "")("the queue on PostgreSQL", () => {
  const queue = `timeout_${randomBytes(4).toString("hex")}`;
  let owner: pg.Client;

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: URL_ });
    await owner.connect();
    await createQueue(owner as unknown as SqlClient, queue);
    await owner.query(`CREATE TABLE ${queue}_handled (id text)`);
  });
  afterAll(async () => {
    await owner.query("SELECT pgmq.drop_queue($1)", [queue]).catch(() => undefined);
    await owner.query("SELECT pgmq.drop_queue($1)", [`${queue}_dlq`]).catch(() => undefined);
    await owner.query(`DROP TABLE IF EXISTS ${queue}_handled`);
    await owner.end();
  });

  it("gives up a handler stuck in a query at its time limit, without waiting for the query; the job comes back with nothing of it kept", async () => {
    await sendJob(owner as unknown as SqlClient, types, queue, job);
    const worker = new pg.Client({ connectionString: URL_ });
    await worker.connect();
    const started = performance.now();
    const outcome = processJobs(
      worker as unknown as SqlClient,
      types,
      queue,
      async (_j, client) => {
        await client.query(`INSERT INTO ${queue}_handled VALUES ('written')`);
        await client.query("SELECT pg_sleep(30)");
      },
      { timeoutMs: 500, graceMs: 100, visibilitySeconds: 2 },
    );
    await expect(outcome).rejects.toThrow(JobTimeoutError);
    // Not 30 s: the limit does not queue a ROLLBACK behind the stuck query.
    expect(performance.now() - started).toBeLessThan(5_000);

    // The caller gives the connection up; the server rolls the transaction back.
    await owner.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(30)%'",
    );
    await worker.end().catch(() => undefined);
    expect((await owner.query(`SELECT count(*)::int AS n FROM ${queue}_handled`)).rows).toEqual([
      { n: 0 },
    ]);

    // Once its lease ends, the job is read again, as its next attempt.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const again = await processJobs(
      owner as unknown as SqlClient,
      types,
      queue,
      async (_j, _c, delivery) => {
        expect(delivery.attempt).toBe(2);
      },
    );
    expect(again).toMatchObject([{ result: "done" }]);
  }, 30_000);

  /** Handles the jobs that can be read now: their attempts. */
  const read = async () => {
    const attempts: number[] = [];
    const outcomes = await processJobs(
      owner as unknown as SqlClient,
      types,
      queue,
      async (_j, _c, delivery) => {
        attempts.push(delivery.attempt);
      },
      { batch: 5 },
    );
    expect(outcomes.filter(({ result }) => result !== "done")).toEqual([]);
    return attempts;
  };

  it.each([
    ["ahead", 3],
    ["behind", -3],
  ])("keeps its delays when the clock of the machine is days %s", async (_which, days) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + days * 24 * 3_600_000 });
    try {
      const database = owner as unknown as SqlClient;
      await sendJob(database, types, queue, job, { delaySeconds: 3_600 });
      expect(await read()).toEqual([]);
      await sendJob(database, types, queue, job);
      expect(await read()).toEqual([1]);
    } finally {
      vi.useRealTimers();
      await owner.query(`DELETE FROM pgmq.q_${queue}`);
    }
  });

  it("reads the jobs sent before its own clock went back, once it has caught up", async () => {
    await sendJob(owner as unknown as SqlClient, types, queue, job);
    // What a clock that goes back by 2 s makes of a job sent before.
    await owner.query(
      `UPDATE pgmq.q_${queue} SET vt = vt + interval '2 s', enqueued_at = enqueued_at + interval '2 s'`,
    );
    expect(await read()).toEqual([]);
    await vi.waitFor(async () => expect(await read()).toEqual([1]), {
      timeout: 10_000,
      interval: 200,
    });
  }, 30_000);
});

describe.skipIf(URL_ === "")("a dead letter on PostgreSQL", () => {
  it("is written although its hook waits for a lock nobody gives back", async () => {
    const queue = `hook_${randomBytes(4).toString("hex")}`;
    const worker = new pg.Client({ connectionString: URL_ });
    const holder = new pg.Client({ connectionString: URL_ });
    await Promise.all([worker.connect(), holder.connect()]);
    try {
      await createQueue(worker as unknown as SqlClient, queue);
      await worker.query(`CREATE TABLE ${queue}_messages (id int)`);
      await worker.query(`INSERT INTO ${queue}_messages VALUES (1)`);
      await holder.query("BEGIN");
      await holder.query(`SELECT FROM ${queue}_messages FOR UPDATE`);
      await sendJob(worker as unknown as SqlClient, types, queue, job);
      const outcomes = await processJobs(
        worker as unknown as SqlClient,
        types,
        queue,
        async () => {
          throw new PermanentError("refused");
        },
        {
          timeoutMs: 500,
          onDeadLetter: async (client) => {
            await client.query(`UPDATE ${queue}_messages SET id = 2`);
          },
        },
      );
      expect(outcomes).toMatchObject([
        { result: "dead", messageId: job.messageId, hookFailed: { errorCode: "57014" } },
      ]);
      const letters = await worker.query(`SELECT count(*)::int AS n FROM pgmq.q_${queue}_dlq`);
      expect(letters.rows).toEqual([{ n: 1 }]);
    } finally {
      await holder.end();
      await worker.query("SELECT pgmq.drop_queue($1)", [queue]).catch(() => undefined);
      await worker.query("SELECT pgmq.drop_queue($1)", [`${queue}_dlq`]).catch(() => undefined);
      await worker.query(`DROP TABLE IF EXISTS ${queue}_messages`);
      await worker.end();
    }
  }, 20_000);
});

describe.skipIf(URL_ === "")("the queue on PostgreSQL, at volume", () => {
  const queue = `volume_${randomBytes(4).toString("hex")}`;
  const table = `pgmq.q_${queue}`;
  let owner: pg.Client;
  const connect = async () => {
    const client = new pg.Client({ connectionString: URL_ });
    await client.connect();
    return client;
  };

  beforeAll(async () => {
    owner = await connect();
    await createQueue(owner as unknown as SqlClient, queue);
  });
  afterAll(async () => {
    await owner.query("SELECT pgmq.drop_queue($1)", [queue]).catch(() => undefined);
    await owner.query("SELECT pgmq.drop_queue($1)", [`${queue}_dlq`]).catch(() => undefined);
    await owner.end();
  });

  /** Sends `count` jobs over `groups` groups, which can be read in `hours`. */
  const fill = (count: number, groups: number, hours: number) =>
    owner.query(
      `INSERT INTO ${table} (vt, read_ct, last_read_at, headers, message)
        SELECT clock_timestamp() + make_interval(hours => $3), CASE WHEN $3 > 0 THEN g % 2 ELSE 0 END,
          CASE WHEN $3 > 0 AND g % 2 = 1 THEN now() END,
          jsonb_build_object('x-pgmq-group', 'p' || g % $2), $4::jsonb
        FROM generate_series(1, $1::int) g`,
      [count, groups, hours, JSON.stringify(job)],
    );

  it("has 8 replicas take each job once, in a few pages each, while 200,000 others wait for their time", async () => {
    await fill(200_000, 50, 1);
    await owner.query(`ANALYZE ${table}`);
    await fill(2000, 20, 0);
    const pages = async () =>
      Number(
        (
          await owner.query(
            `SELECT heap_blks_hit + heap_blks_read + idx_blks_hit + idx_blks_read AS n
              FROM pg_statio_all_tables WHERE relid = $1::regclass`,
            [table],
          )
        ).rows[0]?.n,
      );
    await owner.query("SELECT pg_stat_force_next_flush()");
    const before = await pages();
    const stop = new AbortController();
    const outcomes: string[] = [];
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        const client = await connect();
        await consume(client as unknown as SqlClient, types, queue, async () => {}, {
          signal: stop.signal,
          idleMs: 20,
          onOutcome: (outcome) => {
            outcomes.push(`${outcome.msgId} ${outcome.result}`);
            if (outcomes.length >= 2000) stop.abort();
          },
        });
        await client.end(); // what it read is counted as it leaves
      }),
    );
    expect(new Set(outcomes).size).toBe(outcomes.length);
    expect(outcomes.filter((outcome) => !outcome.endsWith(" done"))).toEqual([]);
    expect(
      (await owner.query(`SELECT count(*)::int AS n FROM ${table} WHERE vt <= now()`)).rows,
    ).toEqual([{ n: 0 }]);
    // Each job is a claim and a removal; the replicas also look at an empty queue at the end.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(((await pages()) - before) / 2000).toBeLessThan(400);
  }, 60_000);

  it("passes 500 partners that have nothing ready in a page or two each", async () => {
    await owner.query(`TRUNCATE ${table}`);
    await fill(100_000, 500, 1); // an outage: each has 100 new jobs and 100 retries that wait
    await owner.query(
      `INSERT INTO ${table} (vt, headers, message) VALUES (now(), '{"x-pgmq-group": "q"}', $1)`,
      [JSON.stringify(job)],
    );
    const client = owner as unknown as SqlClient;
    expect(await buffersOfClaim(client, queue)).toBeLessThan(4000);
    expect((await new Claims().take(client, queue, 60, 1))[0]?.group).toBe("q");
  }, 60_000);

  it("keeps the claims short while an old transaction keeps the rows of the jobs done since", async () => {
    await owner.query(`TRUNCATE ${table}`);
    await fill(10, 10, 0);
    const old = await connect();
    try {
      // The dump of a backup: one snapshot for as long as it takes.
      await old.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await old.query(`SELECT count(*) FROM ${table}`);
      await fill(30_000, 10, 0);
      await owner.query(
        `UPDATE ${table} SET read_ct = 1, last_read_at = now(), vt = clock_timestamp() + interval '1 ms'`,
      );
      await owner.query(`DELETE FROM ${table}`);
      await fill(50, 10, 0);

      // The consumer's clock, by hand: its claim took long.
      let now = 0;
      const claims = new Claims(() => now);
      const client: SqlClient = {
        query: (text, values) => {
          now += 40;
          return owner.query(text, values) as never;
        },
      };
      expect(await buffersOfClaim(owner as unknown as SqlClient, queue)).toBeGreaterThan(5000);
      expect(await claims.take(client, queue, 60, 1)).toHaveLength(1);
      expect(await buffersOfClaim(owner as unknown as SqlClient, queue, claims)).toBeLessThan(300);
      expect(await claims.take(client, queue, 60, 1)).toHaveLength(1);
    } finally {
      await old.end();
    }
  }, 60_000);
});
