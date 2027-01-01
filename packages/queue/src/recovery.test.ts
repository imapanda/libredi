import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Job, JobTypes } from "./jobs.ts";
import {
  consume,
  createQueue,
  deadLetterQueue,
  HEARTBEAT_TRIES,
  type Outcome,
  PermanentError,
  processJobs,
  redrive,
  type SqlClient,
  sendJob,
} from "./queue.ts";
import { databaseWithPgmq } from "./testing.ts";

/* What a queue promises when a statement fails in the middle, or now and then (#786). */

const types = new JobTypes([
  { type: "message.parse", version: 1, payloadSchema: { type: "object" } },
]);
const QUEUE = "parse";
const job: Job = {
  type: "message.parse",
  version: 1,
  messageId: "0190c2a4-7b2e-7c3d-8e4f-000000000001",
  environment: "test",
  enqueuedAt: "2030-10-15T08:30:00Z",
  payload: {},
};
const refuse = async () => {
  throw new PermanentError("refused");
};

describe("a queue whose statements fail", () => {
  let db: PGlite;
  beforeEach(async () => {
    db = await databaseWithPgmq();
    await createQueue(db, QUEUE);
    await sendJob(db, types, QUEUE, job);
  }, 15_000);
  afterEach(async () => {
    vi.useRealTimers();
    await db.close();
  });
  const count = async (queue: string) =>
    Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM pgmq.q_${queue}`)).rows[0]?.n);

  it("sends a dead letter back whole or not at all", async () => {
    await processJobs(db, types, QUEUE, refuse);
    expect([await count(QUEUE), await count(deadLetterQueue(QUEUE))]).toEqual([0, 1]);
    // The process stops after the job is sent back, before its letter is removed.
    const interrupted: SqlClient = {
      query: async (text, values) => {
        if (text.includes("pgmq.delete")) throw new Error("connection terminated");
        return (await db.query(text, values as unknown[])) as never;
      },
    };
    await expect(redrive(interrupted, QUEUE)).rejects.toThrow("connection terminated");
    // In both, the message would be processed again by each: sent twice to the partner.
    expect([await count(QUEUE), await count(deadLetterQueue(QUEUE))]).toEqual([0, 1]);
  });

  it("tells of a job given up, which the logs and the metrics count", async () => {
    const stop = new AbortController();
    const seen: Outcome[] = [];
    setTimeout(() => stop.abort(), 5_000).unref(); // or it would consume for ever
    await consume(db, types, QUEUE, refuse, {
      signal: stop.signal,
      idleMs: 10,
      onOutcome: (outcome) => {
        seen.push(outcome);
        stop.abort();
      },
    });
    expect(seen).toMatchObject([{ msgId: "1", result: "dead" }]);
  });

  it("keeps the lease of a long job whose heartbeats fail now and then", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let beats = 0;
    const heartbeat: SqlClient = {
      // Two failures in a row, one success: never as many failures in a row as end a lease.
      query: async () => {
        if (++beats % HEARTBEAT_TRIES !== 0) throw new Error("connection reset");
        return { rows: [{ msg_id: 1 }] } as never;
      },
    };
    const outcomes = await processJobs(
      db,
      types,
      QUEUE,
      async (_job, _client, { signal }) => {
        for (let beat = 0; beat < HEARTBEAT_TRIES * 4; beat++) {
          await vi.advanceTimersByTimeAsync(10_000); // a third of the lease
          signal.throwIfAborted();
        }
      },
      { heartbeat, visibilitySeconds: 30 },
    );
    expect(beats).toBe(HEARTBEAT_TRIES * 4);
    expect(outcomes).toEqual([{ msgId: "1", result: "done" }]);
  });
});
