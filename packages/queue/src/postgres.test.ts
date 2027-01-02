import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Job, JobTypes } from "./jobs.ts";
import { createQueue, JobTimeoutError, processJobs, type SqlClient, sendJob } from "./queue.ts";

/*
 * On a real PostgreSQL with pgmq, where PGlite cannot show it: a handler stuck in a query past its
 * time limit, and two clocks that do not agree. Runs when LIBREDI_TEST_DATABASE_URL names such a database (scripts/chaos-queue.sh
 * sets it before the chaos test), on a queue of its own, removed afterwards.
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
