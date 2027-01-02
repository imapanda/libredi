import { setTimeout as sleep } from "node:timers/promises";
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Job, JobTypes } from "./jobs.ts";
import {
  consume,
  createQueue,
  HEARTBEAT_TRIES,
  type Outcome,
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

describe("leases and shutdown", () => {
  let db: PGlite;

  beforeEach(async () => {
    db = await databaseWithPgmq();
    await createQueue(db, QUEUE);
    await db.query("CREATE TABLE handled (message_id text, attempt int)");
  }, 15_000);
  afterEach(() => db.close());

  const record = async (j: Job, client: SqlClient, delivery: { attempt: number }) => {
    await client.query("INSERT INTO handled VALUES ($1, $2)", [j.messageId, delivery.attempt]);
  };
  const handled = async () =>
    (await db.query<{ message_id: string; attempt: number }>("SELECT * FROM handled ORDER BY 1"))
      .rows;

  it("gives the job of a worker that died to another once its lease ends", async () => {
    await sendJob(db, types, QUEUE, job(1));
    // A worker reads it with a lease of one second, then is killed: its transaction, if it had
    // begun one, is rolled back with its connection, and it never deletes the job.
    await db.query("SELECT * FROM pgmq.read($1, 1, 1)", [QUEUE]);
    expect(await processJobs(db, types, QUEUE, record)).toEqual([]);
    await sleep(1100);
    expect(await processJobs(db, types, QUEUE, record)).toEqual([{ msgId: "1", result: "done" }]);
    expect(await handled()).toEqual([{ message_id: job(1).messageId, attempt: 2 }]);
  });

  it("finishes the job in hand when stopped, and hands back the others it read at once", async () => {
    for (const n of [1, 2, 3]) await sendJob(db, types, QUEUE, job(n));
    const stop = new AbortController();
    const outcomes = await processJobs(
      db,
      types,
      QUEUE,
      async (j, client, delivery) => {
        stop.abort(); // SIGTERM arrives while the first job is handled
        await record(j, client, delivery);
      },
      { batch: 3, visibilitySeconds: 600, signal: stop.signal },
    );
    expect(outcomes).toEqual([
      { msgId: "1", result: "done" },
      { msgId: "2", result: "released" },
      { msgId: "3", result: "released" },
    ]);
    // Not in 600 seconds: now, for the next worker.
    expect(await processJobs(db, types, QUEUE, record, { batch: 3 })).toEqual([
      { msgId: "2", result: "done" },
      { msgId: "3", result: "done" },
    ]);
    expect((await handled()).map((row) => row.message_id)).toEqual(
      [1, 2, 3].map((n) => job(n).messageId),
    );
  });

  it("reads nothing once stopped", async () => {
    await sendJob(db, types, QUEUE, job(1));
    const stop = new AbortController();
    stop.abort();
    expect(await processJobs(db, types, QUEUE, record, { signal: stop.signal })).toEqual([]);
    expect(await processJobs(db, types, QUEUE, record)).toEqual([{ msgId: "1", result: "done" }]);
  });

  it("consumes until stopped, then returns without waiting for the next poll", async () => {
    for (const n of [1, 2, 3]) await sendJob(db, types, QUEUE, job(n));
    const stop = new AbortController();
    const seen: Outcome[] = [];
    const running = consume(db, types, QUEUE, record, {
      signal: stop.signal,
      idleMs: 60_000,
      onOutcome: (outcome) => seen.push(outcome),
    });
    while (seen.length < 3) await sleep(10);
    const asked = Date.now();
    stop.abort();
    await running;
    expect(Date.now() - asked).toBeLessThan(1000);
    expect(seen.map((outcome) => outcome.result)).toEqual(["done", "done", "done"]);
    expect(await handled()).toHaveLength(3);
  });

  it("keeps the lease of a long job with a heartbeat on another connection, and stops it after", async () => {
    await sendJob(db, types, QUEUE, job(1));
    const beats: unknown[][] = [];
    const heartbeat: SqlClient = {
      query: async (text, values) => {
        beats.push([text.split(" ")[0], ...(values ?? [])]);
        // As the database answers while this worker holds the job.
        return { rows: [{ msg_id: 1 }] } as never;
      },
    };
    const outcomes = await processJobs(
      db,
      types,
      QUEUE,
      async () => {
        await sleep(2300);
      },
      { visibilitySeconds: 3, heartbeat },
    );
    expect(outcomes).toEqual([{ msgId: "1", result: "done" }]);
    // An UPDATE of the queue's table, fenced by the attempt read (msg_id 1, read_ct 1), for 3 s.
    expect(beats).toEqual([
      ["UPDATE", "1", 1, 3],
      ["UPDATE", "1", 1, 3],
    ]);
    await sleep(1100);
    expect(beats).toHaveLength(2);
  });

  it("pushes the lease of a job read before by a random time, never less than a lease (#903)", async () => {
    await sendJob(db, types, QUEUE, job(1));
    await db.query(`UPDATE pgmq.q_${QUEUE} SET read_ct = 1, last_read_at = now()`);
    const pushes: number[] = [];
    const heartbeat: SqlClient = {
      query: async (_text, values) => {
        pushes.push(Number(values?.[2]));
        return { rows: [{ msg_id: 1 }] } as never;
      },
    };
    await processJobs(db, types, QUEUE, () => sleep(4500), { visibilitySeconds: 3, heartbeat });
    expect(pushes.length).toBeGreaterThanOrEqual(2);
    for (const seconds of pushes) {
      expect(seconds).toBeGreaterThanOrEqual(3);
      expect(seconds).toBeLessThan(6);
    }
    expect(new Set(pushes).size).toBe(pushes.length);
  });

  it("keeps the lease through a heartbeat that fails now and then, trying again at the next tick", async () => {
    await sendJob(db, types, QUEUE, job(1));
    let calls = 0;
    const flaky: SqlClient = {
      query: async (sql, values) => {
        calls++;
        if (calls === 1) throw new Error("connection reset");
        return db.query(sql, values as unknown[]) as never;
      },
    };
    // Longer than the lease: only the heartbeats that went through keep it.
    const outcomes = await processJobs(db, types, QUEUE, () => sleep(3500), {
      visibilitySeconds: 3,
      heartbeat: flaky,
    });
    expect(outcomes).toEqual([{ msgId: "1", result: "done" }]);
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it(`gives the lease up after ${HEARTBEAT_TRIES} heartbeats fail in a row, and stops the handler`, async () => {
    await sendJob(db, types, QUEUE, job(1));
    let calls = 0;
    const lost: SqlClient = {
      query: async () => {
        calls++;
        throw new Error("connection lost");
      },
    };
    const outcomes = await processJobs(
      db,
      types,
      QUEUE,
      (_j, _client, delivery) => sleep(10_000, undefined, { signal: delivery.signal }),
      { visibilitySeconds: 3, heartbeat: lost },
    );
    expect(outcomes).toEqual([{ msgId: "1", result: "lost" }]);
    expect(calls).toBe(HEARTBEAT_TRIES);
  });

  it("gives the lease up when the heartbeats get no answer, with one waiting at a time, and ends all the same", async () => {
    await sendJob(db, types, QUEUE, job(1));
    let calls = 0;
    const silent: SqlClient = {
      query: () => {
        calls++;
        return new Promise(() => {}); // a network cut: no answer, no error
      },
    };
    const outcomes = await processJobs(
      db,
      types,
      QUEUE,
      (_j, _client, delivery) => sleep(20_000, undefined, { signal: delivery.signal }),
      { visibilitySeconds: 3, heartbeat: silent },
    );
    expect(outcomes).toEqual([{ msgId: "1", result: "lost" }]);
    expect(calls).toBe(1);
  }, 30_000);

  it("gives up a handler past its time limit even when its lease was lost before", async () => {
    await sendJob(db, types, QUEUE, job(1));
    const taken: SqlClient = { query: async () => ({ rows: [] }) };
    const outcome = processJobs(
      db,
      types,
      QUEUE,
      () => new Promise(() => {}), // stuck in a query: it does not hear that it must stop
      { visibilitySeconds: 1, timeoutMs: 1500, graceMs: 50, heartbeat: taken },
    );
    await expect(outcome).rejects.toMatchObject({ name: "JobTimeoutError" });
    await db.query("ROLLBACK");
  });
});
