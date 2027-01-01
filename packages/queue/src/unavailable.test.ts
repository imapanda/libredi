import { setTimeout as sleep } from "node:timers/promises";
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Job, JobTypes } from "./jobs.ts";
import {
  createQueue,
  DEFAULT_RETRY,
  deadLetterQueue,
  deferralSeconds,
  JobTimeoutError,
  LONGEST_DEFERRAL_SECONDS,
  Outage,
  processJobs,
  type SqlClient,
  sendJob,
  UnavailableError,
} from "./queue.ts";
import { databaseWithPgmq } from "./testing.ts";

/*
 * What becomes of a job whose dependency is down, or whose handler goes past its time limit
 * (docs/failure-modes.md): it waits or is tried again, and nothing else of the worker stops.
 */

const types = new JobTypes([
  { type: "message.map", version: 1, payloadSchema: { type: "object" } },
]);
const QUEUE = "map";

const job = (n = 1): Job => ({
  type: "message.map",
  version: 1,
  messageId: `0190c2a4-7b2e-7c3d-8e4f-${String(n).padStart(12, "0")}`,
  environment: "test",
  enqueuedAt: "2030-10-15T08:30:00Z",
  payload: {},
});

describe("a job that cannot be done now", () => {
  let db: PGlite;

  beforeEach(async () => {
    db = await databaseWithPgmq();
    await createQueue(db, QUEUE);
    await db.query("CREATE TABLE handled (attempt int)");
  }, 15_000);
  afterEach(() => db.close());

  /** The job in the queue: its attempts, and the seconds until it can be read. */
  const waiting = async () =>
    (
      await db.query<{ attempts: number; wait: number }>(
        `SELECT read_ct AS attempts, extract(epoch FROM vt - clock_timestamp())::float8 AS wait
          FROM pgmq.q_${QUEUE}`,
      )
    ).rows;
  const now = () => db.query(`UPDATE pgmq.q_${QUEUE} SET vt = clock_timestamp()`);
  const sentAgo = (interval: string) =>
    db.query(`UPDATE pgmq.q_${QUEUE} SET enqueued_at = clock_timestamp() - $1::interval`, [
      interval,
    ]);
  const letters = async () =>
    (await db.query(`SELECT message FROM pgmq.q_${deadLetterQueue(QUEUE)}`)).rows.length;
  const down = async () => {
    throw new UnavailableError("the translator does not answer");
  };
  const steady = { random: () => 0.5 };

  it("waits for a dependency that is down however often it is read, then is done as at its first attempt", async () => {
    await sendJob(db, types, QUEUE, job());
    for (let i = 0; i < 3 * DEFAULT_RETRY.maxAttempts; i++) {
      const [outcome] = await processJobs(db, types, QUEUE, down, steady);
      expect(outcome).toEqual({
        msgId: "1",
        result: "deferred",
        delaySeconds: 5,
        errorName: "UnavailableError",
        error: "UnavailableError: the translator does not answer",
      });
      expect((await waiting())[0]?.attempts).toBe(0);
      await now();
    }
    const outcomes = await processJobs(db, types, QUEUE, async (_job, client, delivery) => {
      await client.query("INSERT INTO handled VALUES ($1)", [delivery.attempt]);
    });
    expect(outcomes).toEqual([{ msgId: "1", result: "done" }]);
    expect((await db.query("SELECT * FROM handled")).rows).toEqual([{ attempt: 1 }]);
    expect(await letters()).toBe(0);
  });

  it("waits as long as the outage has lasted, when that is known, whatever its own age", async () => {
    await sendJob(db, types, QUEUE, job());
    for (const [age, downForSeconds, delay] of [
      ["2 hours", 0, 5], // a service that restarts, in front of an old backlog
      ["2 hours", 30, 30],
      ["2 hours", 7_200, LONGEST_DEFERRAL_SECONDS],
      ["10 seconds", 7_200, 10], // sent during a long outage that may end at any moment
    ] as const) {
      await sentAgo(age);
      const [outcome] = await processJobs(
        db,
        types,
        QUEUE,
        async () => {
          throw new UnavailableError("down", { downForSeconds });
        },
        steady,
      );
      expect(outcome).toMatchObject({ result: "deferred" });
      const waits = (outcome as { delaySeconds: number }).delaySeconds;
      expect(Math.abs(waits - delay)).toBeLessThanOrEqual(1);
      await now();
    }
  });

  it("knows how long an outage has lasted from its first failure in a row", () => {
    let clock = 5_000;
    const outage = new Outage(() => clock);
    expect(outage.lasts()).toBe(0);
    clock += 40_000;
    expect(outage.lasts()).toBe(40);
    outage.over();
    clock += 60_000;
    expect(outage.lasts()).toBe(0);
  });

  it("waits as long as it has waited already, up to five minutes", async () => {
    await sendJob(db, types, QUEUE, job());
    for (const [age, delay] of [
      ["1 second", 5],
      ["40 seconds", 40],
      ["2 days", LONGEST_DEFERRAL_SECONDS],
    ] as const) {
      await sentAgo(age);
      const [outcome] = await processJobs(db, types, QUEUE, down, steady);
      expect(outcome).toMatchObject({ result: "deferred", delaySeconds: delay });
      const [row] = await waiting();
      expect(Math.abs((row?.wait ?? 0) - delay)).toBeLessThan(3);
      await now();
    }
    expect(deferralSeconds(40, DEFAULT_RETRY, () => 0)).toBe(32);
    expect(deferralSeconds(40, DEFAULT_RETRY, () => 1)).toBe(48);
  });

  it("is given up after its attempts once the dependency has been down for days", async () => {
    await sendJob(db, types, QUEUE, job());
    await sentAgo("3 days 1 minute");
    const results: string[] = [];
    for (let i = 0; i < DEFAULT_RETRY.maxAttempts; i++) {
      results.push((await processJobs(db, types, QUEUE, down))[0]?.result ?? "none");
      await now();
    }
    expect(results).toEqual(["retry", "retry", "retry", "retry", "dead"]);
    expect(await letters()).toBe(1);
  });

  it("still counts the attempts of a failure of the job itself between two outages", async () => {
    await sendJob(db, types, QUEUE, job());
    const fails = async () => {
      throw new Error("a bug");
    };
    const results: string[] = [];
    for (const handler of [fails, down, fails, down, down, fails, fails, down, fails]) {
      results.push((await processJobs(db, types, QUEUE, handler))[0]?.result ?? "none");
      await now();
    }
    expect(results.filter((result) => result === "retry")).toHaveLength(4);
    expect(results.at(-1)).toBe("dead");
  });

  it("changes nothing for the worker that took the job since", async () => {
    await sendJob(db, types, QUEUE, job());
    const [outcome] = await processJobs(db, types, QUEUE, async () => {
      // Its lease ended, and another worker has read the job.
      await db.query(`UPDATE pgmq.q_${QUEUE} SET read_ct = read_ct + 1`);
      await db.query("COMMIT");
      throw new UnavailableError("the translator does not answer");
    });
    expect(outcome).toEqual({ msgId: "1", result: "lost" });
    expect((await waiting())[0]?.attempts).toBe(2);
  });

  it("rolls back and is tried again when it goes past its time limit, and the worker goes on", async () => {
    await sendJob(db, types, QUEUE, job(1));
    await sendJob(db, types, QUEUE, job(2));
    const outcomes = await processJobs(
      db,
      types,
      QUEUE,
      async (j, client, delivery) => {
        await client.query("INSERT INTO handled VALUES ($1)", [delivery.attempt]);
        if (j.messageId === job(2).messageId) return;
        // Waits for an answer, and stops when it is told to.
        await sleep(60_000, undefined, { signal: delivery.signal });
      },
      { ...steady, batch: 2, timeoutMs: 30, graceMs: 5_000 },
    );
    expect(outcomes).toEqual([
      {
        msgId: "1",
        result: "retry",
        delaySeconds: 5,
        errorName: "JobTooLongError",
        errorCode: "JOB_TOO_LONG",
        error: "JobTooLongError: the job took longer than 30 ms",
      },
      { msgId: "2", result: "done" },
    ]);
    // Of the two jobs, only the second left what it wrote.
    expect((await db.query("SELECT * FROM handled")).rows).toHaveLength(1);
  });

  it("stops the worker when its handler does not stop: its connection may still be in use", async () => {
    await sendJob(db, types, QUEUE, job());
    const asked: string[] = [];
    const client: SqlClient = {
      query: (text, values) => {
        asked.push(text);
        return db.query(text, values) as never;
      },
    };
    await expect(
      processJobs(client, types, QUEUE, () => new Promise<void>(() => undefined), {
        timeoutMs: 20,
        graceMs: 20,
      }),
    ).rejects.toBeInstanceOf(JobTimeoutError);
    expect(asked.at(-1)).toBe("BEGIN");
    await db.query("ROLLBACK");
  });
});
