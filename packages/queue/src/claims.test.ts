import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Claims } from "./claims.ts";
import { InvalidJobError, type Job, JobTypes } from "./jobs.ts";
import {
  createQueue,
  type DeadLetter,
  JobTimeoutError,
  MAX_TIMEOUTS,
  PermanentError,
  processJobs,
  type SqlClient,
  sendJob,
} from "./queue.ts";
import { redrive } from "./redrive.ts";
import { buffersOfClaim, databaseWithPgmq } from "./testing.ts";

const types = new JobTypes([
  { type: "message.parse", version: 1, payloadSchema: { type: "object" } },
]);
const QUEUE = "parse";

/** A consumer whose claims are never slow, whatever the machine does. */
const consumer = () => new Claims(() => 0);

const job = (n: number): Job => ({
  type: "message.parse",
  version: 1,
  messageId: `0190c2a4-7b2e-7c3d-8e4f-${String(n).padStart(12, "0")}`,
  environment: "test",
  enqueuedAt: "2030-10-15T08:30:00Z",
  payload: {},
});

describe("taking jobs", () => {
  let db: PGlite;

  beforeEach(async () => {
    db = await databaseWithPgmq();
    await createQueue(db, QUEUE);
  }, 15_000);
  afterEach(() => db.close());

  /** Sends `count` jobs of a group at once, ready or hidden for an hour, read before or not. */
  const fill = (group: string, count: number, state: { hidden?: boolean; reads?: number } = {}) =>
    db.query(
      `INSERT INTO pgmq.q_${QUEUE} (vt, read_ct, last_read_at, headers, message)
        SELECT clock_timestamp() + make_interval(hours => $3), $4::int,
          CASE WHEN $4::int > 0 THEN now() END,
          jsonb_build_object('x-pgmq-group', $1::text), $5::jsonb
        FROM generate_series(1, $2::int)`,
      [group, count, state.hidden ? 1 : 0, state.reads ?? 0, JSON.stringify(job(0))],
    );
  const groupsOf = async (claims: Claims, turns: number, limit = 1) => {
    const taken: string[] = [];
    for (let i = 0; i < turns; i++) {
      taken.push(...(await claims.take(db, QUEUE, 60, limit)).map((row) => row.group));
    }
    return taken;
  };

  it("takes a job in a few pages, however many others wait for their time", async () => {
    // An outage: the retries of a partner and the deferred deliveries of another, before the one
    // job that is ready. pgmq.read goes through all of them.
    await fill("down", 10_000, { hidden: true, reads: 1 });
    await fill("busy", 10_000, { hidden: true });
    await sendJob(db, types, QUEUE, job(1), { group: "up" });
    await db.query(`ANALYZE pgmq.q_${QUEUE}`);
    expect(await buffersOfClaim(db, QUEUE)).toBeLessThan(150);
    expect((await consumer().take(db, QUEUE, 60, 1))[0]?.group).toBe("up");
  });

  it("serves the groups in turn: 3 jobs of one do not wait for the 2,000 of another", async () => {
    await fill("big", 2000);
    await fill("small", 3);
    await sendJob(db, types, QUEUE, job(1)); // of no group
    expect(await groupsOf(consumer(), 8)).toEqual([
      "big",
      "small",
      "",
      "big",
      "small",
      "big",
      "small",
      "big",
    ]);
  });

  it("takes the jobs of a group in the order they became ready", async () => {
    for (const n of [1, 2, 3]) await sendJob(db, types, QUEUE, job(n), { group: "a" });
    const ids = (await consumer().take(db, QUEUE, 60, 3)).map((row) => row.msg_id);
    expect(ids).toEqual(["1", "2", "3"]);
  });

  it("takes the jobs read before and the new ones by turns, so that neither waits for all the other", async () => {
    await fill("a", 5, { reads: 1 });
    await fill("a", 5);
    const reads: number[] = [];
    const claims = consumer();
    for (let i = 0; i < 8; i++) {
      reads.push((await claims.take(db, QUEUE, 60, 1))[0]?.read_ct ?? 0);
    }
    expect(reads).toEqual([2, 1, 2, 1, 2, 1, 2, 1]);
  });

  it("takes a job handed back for later when its time comes, before those sent since, its attempt not counted", async () => {
    await fill("a", 1);
    const claims = consumer();
    const [first] = await claims.take(db, QUEUE, 60, 1);
    await fill("a", 50);
    // Handed back without counting the attempt, as the connectors do when an endpoint is busy.
    await db.query(
      `UPDATE pgmq.q_${QUEUE} SET vt = clock_timestamp(), read_ct = read_ct - 1 WHERE msg_id = $1`,
      [first?.msg_id],
    );
    const next = await consumer().take(db, QUEUE, 60, 10);
    expect(next.map((row) => [row.msg_id, row.read_ct])).toEqual([[first?.msg_id, 1]]);
  });

  it("does not let a job that kills its worker take the rest of its batch to the dead letters", async () => {
    for (const n of [1, 2, 3, 4]) await sendJob(db, types, QUEUE, job(n));
    const ran: string[] = [];
    let killed = false;
    // A killed worker records nothing, neither the retry nor anything after it: its transaction
    // ends with its connection, and what it held comes back when the leases end.
    const worker: SqlClient = {
      query: async (text, values) => {
        if (killed) throw new Error("killed");
        return db.query(text, values as unknown[]) as never;
      },
    };
    const handler = async (j: Job) => {
      killed = j.messageId === job(2).messageId;
      if (killed) throw new Error("killed");
      ran.push(j.messageId ?? "");
    };
    for (let life = 0; life < 12; life++) {
      killed = false;
      await processJobs(worker, types, QUEUE, handler, {
        batch: 4,
        retry: { maxAttempts: 3 },
      }).catch(() => undefined);
      if (killed) await db.query("ROLLBACK");
      await db.query(`UPDATE pgmq.q_${QUEUE} SET vt = clock_timestamp()`);
    }
    expect(ran.sort()).toEqual([1, 3, 4].map((n) => job(n).messageId));
    const letters = await db.query<{ message: DeadLetter }>(
      `SELECT message FROM pgmq.q_${QUEUE}_dlq`,
    );
    expect(letters.rows.map((row) => (row.message.message as Job).messageId)).toEqual([
      job(2).messageId,
    ]);
  });

  it("gives the jobs read before leases that end at different moments, never sooner than asked for (#903)", async () => {
    // Jobs that several consumers of one process had in hand when it died: taken together again at
    // each attempt, they would be given up with the one that kills it.
    await fill("a", 40, { reads: 1 });
    await fill("b", 40);
    const claims = consumer();
    for (let i = 0; i < 80; i++) await claims.take(db, QUEUE, 60, 1);
    const { rows } = await db.query<{ again: boolean; least: number; most: number; n: number }>(
      `SELECT read_ct > 1 AS again, min(lease) AS least, max(lease) AS most,
          count(DISTINCT round(lease))::int AS n
        FROM (SELECT read_ct, extract(epoch FROM vt - last_read_at)::float8 AS lease
          FROM pgmq.q_${QUEUE}) AS leases GROUP BY 1 ORDER BY 1`,
    );
    const [fresh, again] = rows;
    expect(fresh).toMatchObject({ again: false, n: 1 });
    expect(fresh?.least).toBeCloseTo(60, 0);
    expect(again?.least).toBeGreaterThan(59.9);
    expect(again?.most).toBeLessThan(120.1);
    expect(again?.n).toBeGreaterThan(15);
  });

  it("hands back a job it never started as if it had not read it: same attempt, same place", async () => {
    for (const n of [1, 2, 3, 4]) await sendJob(db, types, QUEUE, job(n));
    // Sent a second apart: this PostgreSQL's clock counts milliseconds.
    await db.query(
      `UPDATE pgmq.q_${QUEUE} SET enqueued_at = now() - make_interval(secs => 10 - msg_id),
        vt = now() - make_interval(secs => 10 - msg_id)`,
    );
    const stop = new AbortController();
    const outcomes = await processJobs(db, types, QUEUE, async () => stop.abort(), {
      batch: 3,
      signal: stop.signal,
    });
    expect(outcomes.map((o) => o.result)).toEqual(["done", "released", "released"]);
    // As many restarts as it takes: a job nobody ran does not run out of attempts, nor lose its turn.
    const attempts: [string | undefined, number][] = [];
    const handler = async (j: Job, _client: SqlClient, delivery: { attempt: number }) => {
      attempts.push([j.messageId, delivery.attempt]);
    };
    await processJobs(db, types, QUEUE, handler, { batch: 3 });
    expect(attempts).toEqual([2, 3, 4].map((n) => [job(n).messageId, 1]));
  });

  it("does not run a job of its batch that another worker has read while it ran the ones before", async () => {
    for (const n of [1, 2, 3]) await sendJob(db, types, QUEUE, job(n));
    const ran: string[] = [];
    const outcomes = await processJobs(
      db,
      types,
      QUEUE,
      async (j) => {
        ran.push(j.messageId ?? "");
        if (ran.length > 1) return;
        await new Promise((resolve) => setTimeout(resolve, 1100));
        // Its lease of one second ended meanwhile, and another worker read the second job.
        await db.query(
          `UPDATE pgmq.q_${QUEUE} SET read_ct = read_ct + 1, vt = clock_timestamp() + interval '1 minute'
            WHERE msg_id = 2`,
        );
      },
      { batch: 3, visibilitySeconds: 1 },
    );
    expect(outcomes.map((o) => o.result)).toEqual(["done", "lost", "done"]);
    expect(ran).toEqual([job(1).messageId, job(3).messageId]);
  });

  it(`gives a job up after ${MAX_TIMEOUTS} runs that used up their time, whatever its retry policy`, async () => {
    await sendJob(db, types, QUEUE, job(1), { group: "slow" });
    let runs = 0;
    const run = () =>
      processJobs(
        db,
        types,
        QUEUE,
        () => {
          runs++;
          return new Promise(() => {}); // never answers
        },
        // The transaction of the handler is open on the same connection here: on a second one, as
        // in the worker, the count does not wait for it.
        {
          timeoutMs: 50,
          graceMs: 20,
          retry: { maxAttempts: 16 },
          heartbeat: {
            query: async (text, values) => {
              await db.query("ROLLBACK");
              return db.query(text, values as unknown[]) as never;
            },
          },
        },
      );
    for (let i = 0; i < MAX_TIMEOUTS; i++) await expect(run()).rejects.toThrow(JobTimeoutError);
    // Ready at once for another replica, and not run again.
    expect(await run()).toMatchObject([{ result: "dead", errorName: "JobTimeoutError" }]);
    expect(runs).toBe(MAX_TIMEOUTS);
  });

  it("hands back the jobs of a batch that were not started when one uses up its time, and tells what became of each", async () => {
    for (const n of [1, 2, 3, 4]) await sendJob(db, types, QUEUE, job(n));
    const told: string[] = [];
    const late = processJobs(
      db,
      types,
      QUEUE,
      (j) => (j.messageId === job(2).messageId ? new Promise(() => {}) : Promise.resolve()),
      {
        batch: 4,
        timeoutMs: 50,
        graceMs: 20,
        onOutcome: (o) => told.push(`${o.msgId} ${o.result}`),
        heartbeat: {
          query: async (text, values) => {
            if (told.length === 1) await db.query("ROLLBACK").catch(() => undefined);
            return db.query(text, values as unknown[]) as never;
          },
        },
      },
    );
    await expect(late).rejects.toMatchObject({ name: "JobTimeoutError", code: "JOB_TIMEOUT" });
    expect(told).toEqual(["1 done", "3 released", "4 released"]);
    const left = await db.query(`SELECT msg_id::int, read_ct FROM pgmq.q_${QUEUE} ORDER BY 1`);
    expect(left.rows).toEqual([
      { msg_id: 2, read_ct: 1 },
      { msg_id: 3, read_ct: 0 },
      { msg_id: 4, read_ct: 0 },
    ]);
  });

  it("says when a run that used up its time could not be counted", async () => {
    await sendJob(db, types, QUEUE, job(1));
    const late = processJobs(db, types, QUEUE, () => new Promise(() => {}), {
      timeoutMs: 50,
      graceMs: 20,
      heartbeat: {
        query: async () => {
          throw new Error("connection reset");
        },
      },
    });
    await expect(late).rejects.toMatchObject({
      name: "JobTimeoutError",
      code: "JOB_TIMEOUT_NOT_COUNTED",
    });
    await db.query("ROLLBACK");
  });

  it("keeps the group of a job in its dead letter, and gives it back when it is redriven", async () => {
    await sendJob(db, types, QUEUE, job(1), { group: "partner-7" });
    await processJobs(db, types, QUEUE, async () => {
      throw new PermanentError("refused");
    });
    expect(await redrive(db, QUEUE)).toBe(1);
    expect((await consumer().take(db, QUEUE, 60, 1))[0]?.group).toBe("partner-7");
  });

  it.each([
    ["longer than the index holds", "x".repeat(201)],
    ["of fewer characters, and more bytes", "\u{1f4e6}".repeat(60)],
    ["with a character jsonb refuses", "partner\u00007"],
  ])("refuses a group %s, before it reaches the queue", async (_what, group) => {
    await expect(sendJob(db, types, QUEUE, job(1), { group })).rejects.toThrow(InvalidJobError);
  });

  describe("when a claim is slow (rows gone that an old transaction keeps)", () => {
    // The clock of the consumer: each statement takes `cost` milliseconds.
    const slow = (cost: { ms: number }) => {
      let now = 0;
      const texts: unknown[][] = [];
      const client: SqlClient = {
        query: async (text, values) => {
          now += cost.ms;
          texts.push(values ?? []);
          return db.query(text, values as unknown[]) as never;
        },
      };
      return { client, clock: () => now, pass: (ms: number) => (now += ms), texts };
    };

    it("starts the next claims where the jobs begin, and looks at all of them again in time", async () => {
      await fill("a", 5);
      const cost = { ms: 40 };
      const { client, clock, pass, texts } = slow(cost);
      const claims = new Claims(clock);
      expect(await claims.take(client, QUEUE, 60, 1)).toHaveLength(1);
      expect(texts).toHaveLength(2); // the claim, then where the jobs begin
      cost.ms = 1;
      expect(await claims.take(client, QUEUE, 60, 1)).toHaveLength(1);
      expect(texts).toHaveLength(3);
      expect(texts[0]?.slice(4, 6)).toEqual(["-infinity", "-infinity"]);
      expect(texts[2]?.slice(4, 6)).not.toContain("-infinity");

      // A sender that began long ago commits now: its job is before where the claims start.
      await db.query(
        `INSERT INTO pgmq.q_${QUEUE} (vt, headers, message)
          VALUES (clock_timestamp() - interval '1 hour', '{"x-pgmq-group": "late"}', '{}')`,
      );
      expect(await groupsOfSlow(claims, client, 2)).not.toContain("late");
      // 20 times the 80 ms the slow claim and its look took, at most.
      pass(1600);
      expect(await groupsOfSlow(claims, client, 1)).toEqual(["late"]);
    });

    const groupsOfSlow = async (claims: Claims, client: SqlClient, turns: number) => {
      const taken: string[] = [];
      for (let i = 0; i < turns; i++) {
        taken.push(...(await claims.take(client, QUEUE, 60, 1)).map((row) => row.group));
      }
      return taken;
    };

    it("starts there for ten seconds at most, however long the claim took", async () => {
      await fill("a", 3);
      const { client, clock, pass, texts } = slow({ ms: 2000 });
      const claims = new Claims(clock);
      await claims.take(client, QUEUE, 60, 1); // and the look: 4 s in all
      pass(9_999);
      await claims.take(client, QUEUE, 60, 1);
      expect(texts[2]?.[4]).not.toBe("-infinity");
      await claims.take(client, QUEUE, 60, 1);
      expect(texts[3]?.[4]).toBe("-infinity");
    });

    it("keeps the job it took when the look at where the jobs begin fails, and does not look again at once", async () => {
      await fill("a", 3);
      let now = 0;
      let statements = 0;
      const client: SqlClient = {
        query: async (text, values) => {
          now += 40;
          statements++;
          if (!text.includes("UPDATE")) throw new Error("statement timeout");
          return db.query(text, values as unknown[]) as never;
        },
      };
      const claims = new Claims(() => now);
      expect(await claims.take(client, QUEUE, 60, 1)).toHaveLength(1);
      expect(statements).toBe(2);
      expect(await claims.take(client, QUEUE, 60, 1)).toHaveLength(1);
      expect(statements).toBe(3);
    });
  });
});
