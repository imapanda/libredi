import { readFileSync } from "node:fs";
import type { PGlite } from "@electric-sql/pglite";
import Ajv2020 from "ajv/dist/2020.js";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InvalidJobError, isMessageJob, type Job, JobTypes } from "./jobs.ts";
import {
  consume,
  createQueue,
  DEFAULT_RETRY,
  type DeadLetter,
  deadLetterQueue,
  HAND_BACK_GRACE_MS,
  JobTimeoutError,
  PermanentError,
  processJobs,
  retryDelaySeconds,
  type SqlClient,
  sendJob,
} from "./queue.ts";
import { redrive } from "./redrive.ts";
import { databaseWithPgmq } from "./testing.ts";

const PARSE = {
  type: "message.parse",
  version: 1,
  payloadSchema: {
    type: "object",
    required: ["archiveSha256"],
    properties: { archiveSha256: { type: "string", pattern: "^[0-9a-f]{64}$" } },
    additionalProperties: false,
  },
};
const TICK = {
  type: "schedule.tick",
  version: 1,
  payloadSchema: { type: "object" },
  messageId: "none",
} as const;
const types = new JobTypes([PARSE, TICK]);

const job = (n = 1, payload: Record<string, unknown> = { archiveSha256: "a".repeat(64) }): Job => ({
  type: "message.parse",
  version: 1,
  messageId: `0190c2a4-7b2e-7c3d-8e4f-${String(n).padStart(12, "0")}`,
  environment: "test",
  enqueuedAt: "2030-10-15T08:30:00Z",
  payload,
});

describe("JobTypes", () => {
  it("accepts a job that follows the envelope and the schema of its type", () => {
    expect(types.check(job())).toEqual(job());
    expect(isMessageJob(types.check(job()))).toBe(true);
  });

  it("accepts a job about no message, without messageId, for a type that says so", () => {
    const { messageId: _none, ...tick } = { ...job(), type: "schedule.tick", payload: {} };
    expect(types.check(tick)).toEqual(tick);
    expect(isMessageJob(types.check(tick))).toBe(false);
  });

  it.each([
    [
      "a job about a message without messageId",
      { ...job(), messageId: undefined },
      "job type message.parse version 1 is about a message: it needs a messageId",
    ],
    [
      "a job about no message with a messageId",
      { ...job(), type: "schedule.tick" },
      "job type schedule.tick version 1 is about no message: it takes no messageId",
    ],
    [
      "a type that is not known",
      { ...job(), type: "message.map" },
      "job type message.map version 1 is not known",
    ],
    [
      "a version that is not known",
      { ...job(), version: 2 },
      "job type message.parse version 2 is not known",
    ],
    [
      "a payload that does not follow its schema",
      job(1, { archiveSha256: "zz" }),
      "the payload of message.parse version 1 is not valid",
    ],
  ])("refuses %s", (_label, value, message) => {
    expect(() => types.check(value)).toThrow(InvalidJobError);
    expect(() => types.check(value)).toThrow(message);
  });

  it("refuses a type registered twice", () => {
    expect(() => new JobTypes([PARSE, PARSE])).toThrow("registered twice");
  });
});

describe("retryDelaySeconds", () => {
  it("doubles from the base delay, within the jitter, up to the longest delay", () => {
    const policy = { ...DEFAULT_RETRY, baseDelaySeconds: 5, maxDelaySeconds: 3600, jitter: 0.2 };
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 30 }),
        fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
        (attempt, r) => {
          const exact = Math.min(3600, 5 * 2 ** (attempt - 1));
          const delay = retryDelaySeconds(attempt, policy, () => r);
          return delay >= Math.floor(exact * 0.8) && delay <= Math.ceil(exact * 1.2) && delay >= 1;
        },
      ),
    );
    expect([1, 2, 3, 4].map((a) => retryDelaySeconds(a, { ...policy, jitter: 0 }))).toEqual([
      5, 10, 20, 40,
    ]);
  });
});

describe("queues on pgmq", () => {
  let db: PGlite;
  const QUEUE = "parse";

  /** Makes every job of a queue visible now, as if its delay had passed. */
  const fastForward = (queue: string) =>
    db.query(`UPDATE pgmq.q_${queue} SET vt = clock_timestamp() - interval '1 second'`);
  const count = async (queue: string) =>
    Number(
      (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pgmq.q_${queue}`)).rows[0]?.n,
    );

  beforeEach(async () => {
    db = await databaseWithPgmq();
    await createQueue(db, QUEUE);
    await db.query("CREATE TABLE handled (message_id text)");
  }, 15_000);
  afterEach(() => db.close());

  it("sends a valid job, and refuses an invalid one before it reaches the queue", async () => {
    expect(await sendJob(db, types, QUEUE, job())).toBe("1");
    await expect(sendJob(db, types, QUEUE, job(2, { archiveSha256: 1 }))).rejects.toThrow(
      InvalidJobError,
    );
    expect(await count(QUEUE)).toBe(1);
  });

  it("sends a job with the transaction of the state change, or not at all", async () => {
    await db.query("BEGIN");
    await sendJob(db, types, QUEUE, job());
    await db.query("ROLLBACK");
    expect(await count(QUEUE)).toBe(0);
  });

  it("waits with the wait it is given when the queue is empty, and reads again once it returns", async () => {
    const stop = new AbortController();
    const waits: number[] = [];
    const done: string[] = [];
    const running = consume(
      db,
      types,
      QUEUE,
      async (j) => {
        done.push(j.messageId ?? "");
      },
      {
        signal: stop.signal,
        idleMs: 60_000,
        // A job arrives while the consumer waits: the wait ends at once, as a notification would.
        wait: async (idleMs) => {
          waits.push(idleMs);
          if (waits.length === 1) await sendJob(db, types, QUEUE, job(3));
          else stop.abort();
        },
      },
    );
    await running;
    expect(waits).toEqual([60_000, 60_000]);
    expect(done).toEqual([job(3).messageId]);
  });

  it("removes a job its handler did, with what the handler wrote, in one transaction", async () => {
    await sendJob(db, types, QUEUE, job(7));
    const outcomes = await processJobs(db, types, QUEUE, async (j, client, delivery) => {
      expect(delivery.attempt).toBe(1);
      await client.query("INSERT INTO handled VALUES ($1)", [j.messageId]);
    });
    expect(outcomes).toEqual([{ msgId: "1", result: "done" }]);
    expect(await count(QUEUE)).toBe(0);
    expect((await db.query("SELECT * FROM handled")).rows).toHaveLength(1);
    expect(await processJobs(db, types, QUEUE, async () => {})).toEqual([]);
  });

  it("keeps a copy of a job done in the archive when asked", async () => {
    await sendJob(db, types, QUEUE, job());
    await processJobs(db, types, QUEUE, async () => {}, { done: "archive" });
    expect((await db.query(`SELECT count(*)::int AS n FROM pgmq.a_${QUEUE}`)).rows[0]).toEqual({
      n: 1,
    });
  });

  it("retries a transient failure with backoff, rolling back what the handler wrote, then dead-letters it", async () => {
    await sendJob(db, types, QUEUE, job(3));
    const failing = async (j: Job, client: SqlClient) => {
      await client.query("INSERT INTO handled VALUES ($1)", [j.messageId]);
      throw new Error("the translator did not answer");
    };
    const options = { retry: { maxAttempts: 3, baseDelaySeconds: 10, jitter: 0 } };
    expect(await processJobs(db, types, QUEUE, failing, options)).toEqual([
      {
        msgId: "1",
        result: "retry",
        delaySeconds: 10,
        errorName: "Error",
        error: "Error: the translator did not answer",
      },
    ]);
    // Hidden until its delay has passed.
    expect(await processJobs(db, types, QUEUE, failing, options)).toEqual([]);
    await fastForward(QUEUE);
    expect(await processJobs(db, types, QUEUE, failing, options)).toMatchObject([
      { result: "retry", delaySeconds: 20 },
    ]);
    await fastForward(QUEUE);
    expect(await processJobs(db, types, QUEUE, failing, options)).toMatchObject([
      { result: "dead", error: "Error: the translator did not answer" },
    ]);
    expect((await db.query("SELECT * FROM handled")).rows).toHaveLength(0);
    expect(await count(QUEUE)).toBe(0);
    const letters = await db.query<{ message: DeadLetter }>(
      `SELECT message FROM pgmq.q_${deadLetterQueue(QUEUE)}`,
    );
    // The letter of the Go connectors (#300): id, the job as it was, why, and how often it was read.
    expect(letters.rows[0]?.message).toEqual({
      id: "1",
      message: job(3),
      reason: "Error: the translator did not answer",
      attempts: 3,
    });
    // The job is deleted with its letter sent, in the same transaction: the letter keeps it.
    expect((await db.query(`SELECT msg_id FROM pgmq.a_${QUEUE}`)).rows).toEqual([]);
  });

  it("names the error of an outcome by its kind and code only, never by what it quotes", async () => {
    await sendJob(db, types, QUEUE, job(5));
    const quoting = Object.assign(new PermanentError("price 12.50 for GLN 5412345000013"), {
      code: "INVALID_PRICE",
    });
    const [outcome] = await processJobs(db, types, QUEUE, async () => {
      throw quoting;
    });
    expect(outcome).toMatchObject({ errorName: "PermanentError", errorCode: "INVALID_PRICE" });
    const { error: _text, ...loggable } = outcome as { error: string };
    expect(JSON.stringify(loggable)).not.toMatch(/12\.50|5412345000013/);

    await sendJob(db, types, QUEUE, job(6));
    const odd = Object.assign(new Error("x"), { code: "a code with 12.50 in it" });
    Object.defineProperty(odd, "name", { value: "Name with 5412345000013 in it" });
    const [other] = await processJobs(db, types, QUEUE, async () => {
      throw odd;
    });
    expect(other).toMatchObject({ result: "retry", errorName: "Error" });
    expect(other).not.toHaveProperty("errorCode");
  });

  it("dead-letters a permanent failure at once, and a job that is not valid without handling it", async () => {
    await sendJob(db, types, QUEUE, job(4));
    expect(
      await processJobs(db, types, QUEUE, async () => {
        throw new PermanentError("the mapping refuses this order");
      }),
    ).toMatchObject([
      {
        result: "dead",
        // What a log line may carry: the kind of error, never its text (#400).
        errorName: "PermanentError",
        error: "PermanentError: the mapping refuses this order",
      },
    ]);
    // Sent by another service, bypassing the schema.
    await db.query("SELECT pgmq.send($1, $2::jsonb)", [
      QUEUE,
      JSON.stringify({ type: "nonsense" }),
    ]);
    let handled = 0;
    const outcomes = await processJobs(db, types, QUEUE, async () => {
      handled++;
    });
    expect(outcomes).toMatchObject([
      { result: "dead", error: expect.stringContaining("InvalidJobError") },
    ]);
    expect(handled).toBe(0);
    expect(await count(deadLetterQueue(QUEUE))).toBe(2);
  });

  it.each([
    ["a character jsonb refuses", "cell \u0000 is empty", "cell \ufffd is empty"],
    ["half of a pair", "cell \ud83d ends here", "cell \ufffd ends here"],
    [
      "a pair where its text is cut",
      `${"x".repeat(1999)}\u{1f4e6} and more`,
      `${"x".repeat(1999)}\ufffd`,
    ],
    ["a name no error should have", "quoted", "quoted", "Odd\u0000Name"],
  ])(
    "writes the letter of a job whose error holds %s",
    async (_what, text, kept, name?: string) => {
      await sendJob(db, types, QUEUE, job(4));
      const outcomes = await processJobs(db, types, QUEUE, async () => {
        const error = new PermanentError(text);
        if (name !== undefined) Object.defineProperty(error, "name", { value: name });
        throw error;
      });
      expect(outcomes).toMatchObject([{ result: "dead" }]);
      const letters = await db.query<{ message: DeadLetter }>(
        `SELECT message FROM pgmq.q_${deadLetterQueue(QUEUE)}`,
      );
      const prefix = name === undefined ? "PermanentError" : "Odd\ufffdName";
      expect(letters.rows[0]?.message.reason).toBe(`${prefix}: ${kept}`);
    },
  );

  describe("the hook of a dead letter", () => {
    beforeEach(() => db.query("CREATE TABLE given_up (id text, reason text)"));
    const record = (calls: DeadLetter[]) => async (client: SqlClient, letter: DeadLetter) => {
      calls.push(letter);
      await client.query("INSERT INTO given_up VALUES ($1, $2)", [letter.id, letter.reason]);
    };
    const given = async () => (await db.query("SELECT * FROM given_up")).rows;

    it("is called once with the letter for a permanent failure, and commits with the letter", async () => {
      await sendJob(db, types, QUEUE, job(5));
      const calls: DeadLetter[] = [];
      const outcomes = await processJobs(
        db,
        types,
        QUEUE,
        async () => {
          throw new PermanentError("refused");
        },
        { onDeadLetter: record(calls) },
      );
      expect(outcomes).toMatchObject([{ result: "dead" }]);
      expect(calls).toEqual([
        { id: "1", message: job(5), reason: "PermanentError: refused", attempts: 1 },
      ]);
      expect(await given()).toEqual([{ id: "1", reason: "PermanentError: refused" }]);
      expect(await count(deadLetterQueue(QUEUE))).toBe(1);
    });

    it("is called on the last attempt, and not before", async () => {
      await sendJob(db, types, QUEUE, job(6));
      const calls: DeadLetter[] = [];
      const options = {
        retry: { maxAttempts: 2, baseDelaySeconds: 10, jitter: 0 },
        onDeadLetter: record(calls),
      };
      const failing = async () => {
        throw new Error("down");
      };
      expect(await processJobs(db, types, QUEUE, failing, options)).toMatchObject([
        { result: "retry" },
      ]);
      expect(calls).toHaveLength(0);
      await fastForward(QUEUE);
      expect(await processJobs(db, types, QUEUE, failing, options)).toMatchObject([
        { result: "dead" },
      ]);
      expect(calls).toMatchObject([{ reason: "Error: down", attempts: 2 }]);
    });

    it("is called for a job that is not valid, and for a poison job", async () => {
      const calls: DeadLetter[] = [];
      const options = { retry: { maxAttempts: 2 }, onDeadLetter: record(calls) };
      await db.query("SELECT pgmq.send($1, $2::jsonb)", [
        QUEUE,
        JSON.stringify({ type: "nonsense" }),
      ]);
      expect(await processJobs(db, types, QUEUE, async () => {}, options)).toMatchObject([
        { result: "dead" },
      ]);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.message).toEqual({ type: "nonsense" });
      await sendJob(db, types, QUEUE, job(7));
      // Read twice already, its worker died each time: this read is the third.
      await db.query(`UPDATE pgmq.q_${QUEUE} SET read_ct = 2`);
      let handled = 0;
      expect(
        await processJobs(
          db,
          types,
          QUEUE,
          async () => {
            handled++;
          },
          options,
        ),
      ).toMatchObject([{ result: "dead", error: expect.stringContaining("poison") }]);
      expect(handled).toBe(0);
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({ message: job(7), attempts: 3 });
      expect(await given()).toHaveLength(2);
    });

    it("rolls back what a hook that throws wrote, dead-letters the job all the same, and says so", async () => {
      await sendJob(db, types, QUEUE, job(8));
      const outcomes = await processJobs(
        db,
        types,
        QUEUE,
        async () => {
          throw new PermanentError("refused");
        },
        {
          onDeadLetter: async (client) => {
            await client.query("INSERT INTO given_up VALUES ('x', 'y')");
            throw new Error("the hook failed");
          },
        },
      );
      expect(outcomes).toMatchObject([
        {
          result: "dead",
          error: "PermanentError: refused",
          hookFailed: { errorName: "Error", error: "Error: the hook failed" },
        },
      ]);
      expect(await given()).toEqual([]);
      expect(await count(QUEUE)).toBe(0);
      expect(await count(deadLetterQueue(QUEUE))).toBe(1);
    });

    it("rolls back a hook that fails in SQL, and the letter is still sent", async () => {
      await sendJob(db, types, QUEUE, job(9));
      const outcomes = await processJobs(
        db,
        types,
        QUEUE,
        async () => {
          throw new PermanentError("refused");
        },
        {
          onDeadLetter: async (client) => {
            await client.query("INSERT INTO no_such_table VALUES (1)");
          },
        },
      );
      expect(outcomes).toMatchObject([{ result: "dead" }]);
      expect(await count(deadLetterQueue(QUEUE))).toBe(1);
    });

    it("changes nothing without a hook", async () => {
      await sendJob(db, types, QUEUE, job(10));
      expect(
        await processJobs(db, types, QUEUE, async () => {
          throw new PermanentError("refused");
        }),
      ).toMatchObject([{ result: "dead" }]);
      expect(await given()).toEqual([]);
      expect(await count(deadLetterQueue(QUEUE))).toBe(1);
    });
  });

  describe("a worker that stops with a job in hand", () => {
    const stopping = async (
      handler: (signal: AbortSignal, stop: () => void) => Promise<void>,
      heartbeat?: boolean,
    ) => {
      await sendJob(db, types, QUEUE, job());
      const handBack = new AbortController();
      const signals: AbortSignal[] = [];
      const processed = processJobs(
        db,
        types,
        QUEUE,
        async (_job, client, delivery) => {
          signals.push(delivery.signal);
          await client.query("CREATE TABLE IF NOT EXISTS public.half_done (n int)");
          await handler(delivery.signal, () => handBack.abort());
        },
        { handBack: handBack.signal, ...(heartbeat === true ? { heartbeat: db } : {}) },
      );
      const outcome = await processed.then(
        (outcomes) => outcomes,
        (error: unknown) => error,
      );
      return { outcome, signal: signals[0] };
    };
    const waiting = async () =>
      (
        await db.query<{ read_ct: number; ready: boolean }>(
          `SELECT read_ct, vt <= clock_timestamp() AS ready FROM pgmq.q_${QUEUE}`,
        )
      ).rows;

    it("tells its handler to stop, undoes what it did, and hands it back with no attempt spent", async () => {
      const { outcome, signal } = await stopping(async (told, stop) => {
        setTimeout(stop, 5);
        await new Promise((_, reject) => told.addEventListener("abort", () => reject(told.reason)));
      });
      expect(outcome).toMatchObject([{ result: "released" }]);
      expect(signal?.aborted).toBe(true);
      expect(await waiting()).toEqual([{ read_ct: 0, ready: true }]);
      const { rows } = await db.query("SELECT to_regclass('public.half_done') AS found");
      expect(rows).toEqual([{ found: null }]);
      // Another worker, or this one started again, does it.
      expect(await processJobs(db, types, QUEUE, async () => {})).toMatchObject([
        { result: "done" },
      ]);
    });

    it("keeps what a handler that ends all the same has done", async () => {
      const { outcome } = await stopping(async (_told, stop) => stop());
      expect(outcome).toMatchObject([{ result: "done" }]);
      expect(await waiting()).toEqual([]);
      await db.query("DROP TABLE public.half_done");
    });

    it("gives up a handler that does not stop", async () => {
      const started = Date.now();
      let end = () => {};
      const { outcome } = await stopping(async (_told, stop) => {
        stop();
        await new Promise<void>((resolve) => {
          end = resolve;
        });
      });
      expect(outcome).toBeInstanceOf(JobTimeoutError);
      expect(Date.now() - started).toBeGreaterThanOrEqual(HAND_BACK_GRACE_MS);
      end();
      await db.query("ROLLBACK");
    });
  });

  it("redrives the dead letters chosen back to their queue, counting attempts from 1 again", async () => {
    for (const n of [1, 2, 3]) await sendJob(db, types, QUEUE, job(n));
    const fail = async () => {
      throw new PermanentError("not yet");
    };
    await processJobs(db, types, QUEUE, fail, { batch: 3 });
    expect(await count(deadLetterQueue(QUEUE))).toBe(3);

    const moved = await redrive(db, QUEUE, {
      select: (letter) => (letter.message as Job).messageId?.endsWith("2") === true,
    });
    expect(moved).toBe(1);
    expect(await count(deadLetterQueue(QUEUE))).toBe(2);
    const outcomes = await processJobs(db, types, QUEUE, async (j, _client, delivery) => {
      expect(j.messageId?.endsWith("2")).toBe(true);
      expect(delivery.attempt).toBe(1);
    });
    expect(outcomes).toMatchObject([{ result: "done" }]);
    // The letters left aside are still there, and visible for the next redrive.
    expect(await redrive(db, QUEUE)).toBe(2);
    expect(await count(QUEUE)).toBe(2);
  });

  it("writes letters that follow contracts/jobs/dead-letter.schema.json, and redrives one the Go connectors wrote", async () => {
    const schema = JSON.parse(
      readFileSync(
        new URL("../../../contracts/jobs/dead-letter.schema.json", import.meta.url),
        "utf8",
      ),
    );
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    const valid = ajv.compile(schema);

    await sendJob(db, types, QUEUE, job(5));
    await processJobs(db, types, QUEUE, async () => {
      throw new PermanentError("refused");
    });
    const [written] = (
      await db.query<{ message: DeadLetter }>(
        `SELECT message FROM pgmq.q_${deadLetterQueue(QUEUE)}`,
      )
    ).rows;
    expect(valid(written?.message), JSON.stringify(valid.errors)).toBe(true);
    expect(typeof written?.message.id).toBe("string");

    // A letter as the Go connectors write it (contracts/jobs/examples/dead-letter.json), its id a
    // string past 2^53, which a number would round.
    const fromGo = {
      id: "9007199254740993",
      message: job(6),
      reason: "dropfolder: a file already exists under that name: orders.csv",
      attempts: 1,
    };
    expect(valid(fromGo)).toBe(true);
    await db.query("DELETE FROM pgmq.q_" + deadLetterQueue(QUEUE));
    await db.query("SELECT pgmq.send($1, $2::jsonb)", [
      deadLetterQueue(QUEUE),
      JSON.stringify(fromGo),
    ]);
    expect(await redrive(db, QUEUE)).toBe(1);
    const back = await processJobs(db, types, QUEUE, async (j, _client, delivery) => {
      expect(j).toEqual(job(6));
      expect(delivery.attempt).toBe(1);
    });
    expect(back).toMatchObject([{ result: "done" }]);
  });

  it("refuses a queue name that is not one", async () => {
    await expect(sendJob(db, types, "parse; drop table x", job())).rejects.toThrow(
      "is not a queue name",
    );
  });
});
