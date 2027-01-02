import { setTimeout as sleep } from "node:timers/promises";
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Job, JobTypes } from "./jobs.ts";
import {
  createQueue,
  type DeadLetter,
  deadLetterQueue,
  JobTimeoutError,
  LeaseLostError,
  PermanentError,
  processJobs,
  type SqlClient,
  sendJob,
} from "./queue.ts";
import { databaseWithPgmq } from "./testing.ts";

const types = new JobTypes([
  { type: "message.parse", version: 1, payloadSchema: { type: "object" } },
]);
const QUEUE = "parse";

const job = (n: number): Job => ({
  type: "message.parse",
  version: 1,
  messageId: `0190c2a4-7b2e-7c3d-8e4f-${String(n).padStart(12, "0")}`,
  environment: "test",
  enqueuedAt: "2030-10-15T08:30:00Z",
  payload: {},
});

describe("fencing, poison jobs and time limits", () => {
  let db: PGlite;
  /** As another worker reading the job: pgmq.read counts one more read. */
  const readByAnother = (client: SqlClient, id: string) =>
    client.query(`UPDATE pgmq.q_${QUEUE} SET read_ct = read_ct + 1 WHERE msg_id = $1`, [id]);
  const handled = async () => (await db.query("SELECT * FROM handled")).rows.length;
  const inQueue = async () =>
    (
      await db.query<{ msg_id: number; read_ct: number }>(
        `SELECT msg_id, read_ct FROM pgmq.q_${QUEUE}`,
      )
    ).rows;

  beforeEach(async () => {
    db = await databaseWithPgmq();
    await createQueue(db, QUEUE);
    await db.query("CREATE TABLE handled (message_id text)");
  }, 15_000);
  afterEach(() => db.close());

  it("names the dead-letter queue as the Go connectors do", () => {
    expect(deadLetterQueue("parse")).toBe("parse_dlq");
  });

  it("keeps nothing of a worker whose job another worker read meanwhile: the effect applies once", async () => {
    await sendJob(db, types, QUEUE, job(1));
    const outcomes = await processJobs(db, types, QUEUE, async (j, client, delivery) => {
      await client.query("INSERT INTO handled VALUES ($1)", [j.messageId]);
      // The lease ended while this worker was slow, and another worker read the job.
      await readByAnother(client, delivery.msgId);
    });
    expect(outcomes).toEqual([{ msgId: "1", result: "lost" }]);
    // The write of the handler was rolled back with the failed removal; the job is still queued.
    expect(await handled()).toBe(0);
    expect(await inQueue()).toEqual([{ msg_id: 1, read_ct: 1 }]);
  });

  it("does not delay, release or dead-letter a job it no longer holds", async () => {
    for (const n of [1, 2]) await sendJob(db, types, QUEUE, job(n));
    const stop = new AbortController();
    const outcomes = await processJobs(
      db,
      types,
      QUEUE,
      async (_j, client) => {
        stop.abort();
        // Meanwhile, the second job of the batch was read by another worker.
        await readByAnother(client, "2");
      },
      { batch: 2, visibilitySeconds: 600, signal: stop.signal },
    );
    expect(outcomes).toEqual([
      { msgId: "1", result: "done" },
      { msgId: "2", result: "lost" },
    ]);
    // The other worker's lease (600 s from the read) was not shortened to now.
    const [left] = (
      await db.query<{ hidden: boolean }>(
        `SELECT vt > clock_timestamp() + interval '60 seconds' AS hidden FROM pgmq.q_${QUEUE}`,
      )
    ).rows;
    expect(left?.hidden).toBe(true);
  });

  it("keeps nothing of the dead-letter hook when the lease is lost meanwhile: the job stays for its holder", async () => {
    await sendJob(db, types, QUEUE, job(1));
    const outcomes = await processJobs(
      db,
      types,
      QUEUE,
      async () => {
        throw new PermanentError("given up");
      },
      {
        onDeadLetter: async (client, letter) => {
          // The hook fails the message, then the lease turns out to be another worker's.
          await client.query("INSERT INTO handled VALUES ('failed by the hook')");
          await readByAnother(client, letter.id);
        },
      },
    );
    expect(outcomes).toEqual([{ msgId: "1", result: "lost" }]);
    // Neither the hook's write nor the letter: the message is as the other worker will find it.
    expect(await handled()).toBe(0);
    // Still queued, as the other worker holds it (the simulated read rolls back with the rest).
    expect(await inQueue()).toEqual([{ msg_id: 1, read_ct: 1 }]);
    const letters = await db.query(`SELECT * FROM pgmq.q_${deadLetterQueue(QUEUE)}`);
    expect(letters.rows).toEqual([]);
  });

  it("gives up a poison job without running it: read more often than allowed, its worker died each time", async () => {
    await sendJob(db, types, QUEUE, job(1));
    // Three workers read it and died before finishing (no failure was ever recorded).
    await db.query(`UPDATE pgmq.q_${QUEUE} SET read_ct = 3`);
    let ran = 0;
    const outcomes = await processJobs(
      db,
      types,
      QUEUE,
      async () => {
        ran++;
      },
      { retry: { maxAttempts: 3 } },
    );
    expect(ran).toBe(0);
    expect(outcomes).toEqual([
      {
        msgId: "1",
        result: "dead",
        messageId: job(1).messageId,
        errorName: "PoisonJob",
        error: "poison: read 4 times without finishing, more than the 3 attempts allowed",
      },
    ]);
    const letters = await db.query<{ message: DeadLetter }>(
      `SELECT message FROM pgmq.q_${QUEUE}_dlq`,
    );
    expect(letters.rows.map((row) => row.message)).toEqual([
      {
        id: "1",
        message: job(1),
        reason: outcomes[0]?.result === "dead" ? outcomes[0].error : "",
        attempts: 4,
      },
    ]);
    expect(await inQueue()).toEqual([]);
    // Deleted, not archived: its letter keeps it.
    expect((await db.query(`SELECT msg_id FROM pgmq.a_${QUEUE}`)).rows).toEqual([]);
  });

  it("stops a handler past its time limit, and gives up the connection rather than reuse it", async () => {
    await sendJob(db, types, QUEUE, job(1));
    let signal: AbortSignal | undefined;
    const started = Date.now();
    await expect(
      processJobs(
        db,
        types,
        QUEUE,
        async (_j, _client, delivery) => {
          signal = delivery.signal;
          await new Promise(() => {}); // never answers
        },
        { timeoutMs: 200, graceMs: 100, visibilitySeconds: 1 },
      ),
    ).rejects.toThrow(JobTimeoutError);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(signal?.aborted).toBe(true);
    // The service exits; its connection closes, which rolls its transaction back.
    await db.query("ROLLBACK");
    await sleep(1100);
    // The job comes back to another worker once its lease ends.
    expect(await processJobs(db, types, QUEUE, async () => {})).toEqual([
      { msgId: "1", result: "done" },
    ]);
  });

  it("tells a handler that lost its lease to stop, and keeps nothing of it", async () => {
    await sendJob(db, types, QUEUE, job(1));
    // The heartbeat finds that another worker has read the job: its fenced update changes nothing.
    const heartbeat: SqlClient = { query: async () => ({ rows: [] }) };
    let reason: unknown;
    const outcomes = await processJobs(
      db,
      types,
      QUEUE,
      async (j, client, delivery) => {
        await client.query("INSERT INTO handled VALUES ($1)", [j.messageId]);
        await new Promise((_, reject) =>
          delivery.signal.addEventListener("abort", () => {
            reason = delivery.signal.reason;
            reject(delivery.signal.reason);
          }),
        );
      },
      { visibilitySeconds: 3, heartbeat },
    );
    expect(reason).toBeInstanceOf(LeaseLostError);
    expect(outcomes).toEqual([{ msgId: "1", result: "lost" }]);
    expect(await handled()).toBe(0);
  });
});
