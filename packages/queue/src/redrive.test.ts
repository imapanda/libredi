import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Claims } from "./claims.ts";
import { createQueue, type DeadLetter, type SqlClient } from "./queue.ts";
import { redrive } from "./redrive.ts";
import { databaseWithPgmq } from "./testing.ts";

/* Sending dead letters back by the thousand. The cases of one letter are in queue.test.ts. */

const QUEUE = "deliver";
const DEAD = `pgmq.q_${QUEUE}_dlq`;

describe("redriving many dead letters", () => {
  let db: PGlite;

  beforeEach(async () => {
    db = await databaseWithPgmq();
    await createQueue(db, QUEUE);
  }, 15_000);
  afterEach(() => db.close());

  /** Dead letters numbered from 1, of one group out of `groups`. */
  const bury = (count: number, groups = 1) =>
    db.query(
      `INSERT INTO ${DEAD} (vt, headers, message)
        SELECT clock_timestamp(), jsonb_build_object('x-pgmq-group', 'e' || g % $2),
          jsonb_build_object('id', g::text, 'reason', 'Error: refused', 'attempts', 5,
            'message', jsonb_build_object('n', g))
        FROM generate_series(1, $1::int) g`,
      [count, groups],
    );
  const count = async (table: string) =>
    Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n);

  it("moves them all once, the oldest first, with their group, in a few statements", async () => {
    await bury(1200, 3);
    let statements = 0;
    const counting: SqlClient = {
      query: (text, values) => {
        statements++;
        return db.query(text, values as unknown[]) as never;
      },
    };
    expect(await redrive(counting, QUEUE, { limit: 10_000 })).toBe(1200);
    // Three pages, and one that finds nothing: not several statements for each letter.
    expect(statements).toBeLessThan(20);
    expect(await count(DEAD)).toBe(0);
    const { rows } = await db.query<{ n: number; name: string; read_ct: number }>(
      `SELECT (message->>'n')::int AS n, headers->>'x-pgmq-group' AS name, read_ct
        FROM pgmq.q_${QUEUE} ORDER BY msg_id`,
    );
    expect(rows.map((row) => row.n)).toEqual(Array.from({ length: 1200 }, (_, i) => i + 1));
    expect(rows[3]).toEqual({ n: 4, name: "e1", read_ct: 0 });
    // Taken in turn: the letters of one endpoint do not go before the others'.
    const claims = new Claims(() => 0);
    const groups = [];
    for (let i = 0; i < 4; i++) groups.push((await claims.take(db, QUEUE, 60, 1))[0]?.group);
    expect(groups).toEqual(["e0", "e1", "e2", "e0"]);
  });

  it("looks at each letter once, those left aside too, and leaves them as they were", async () => {
    await bury(1100);
    let looked = 0;
    const moved = await redrive(db, QUEUE, {
      limit: 10_000,
      select: (letter: DeadLetter) => {
        looked++;
        return Number(letter.id) > 1090;
      },
    });
    expect(moved).toBe(10);
    expect(looked).toBe(1100);
    const { rows } = await db.query(
      `SELECT count(*)::int AS n, max(read_ct) AS reads FROM ${DEAD} WHERE vt <= clock_timestamp()`,
    );
    expect(rows).toEqual([{ n: 1090, reads: 0 }]);
  });

  it("does not take the letters that fail again meanwhile, nor one that holds no job", async () => {
    await bury(600);
    await db.query(`INSERT INTO ${DEAD} (vt, message) VALUES (now(), '{"reason": "by hand"}')`);
    let pages = 0;
    const failingAgain: SqlClient = {
      query: async (text, values) => {
        // A consumer gives up the jobs as fast as they are sent.
        if (text === "COMMIT" && ++pages < 20) await bury(100);
        return db.query(text, values as unknown[]) as never;
      },
    };
    expect(await redrive(failingAgain, QUEUE, { limit: 100_000 })).toBe(600);
  });

  it("refuses a pace or a limit that is none", async () => {
    await expect(redrive(db, QUEUE, { perMinute: 0 })).rejects.toThrow(RangeError);
    await expect(redrive(db, QUEUE, { limit: Number.NaN })).rejects.toThrow(RangeError);
  });

  it("stops at its limit, in the middle of a page too", async () => {
    await bury(700);
    expect(await redrive(db, QUEUE, { limit: 503 })).toBe(503);
    expect(await count(DEAD)).toBe(197);
    expect(await count(`pgmq.q_${QUEUE}`)).toBe(503);
  });

  it("makes them ready at the pace it is given, from one page to the next", async () => {
    await bury(601);
    await redrive(db, QUEUE, { limit: 1000, perMinute: 60 });
    const { rows } = await db.query<{ n: number; seconds: number }>(
      `SELECT (message->>'n')::int AS n, extract(epoch FROM vt - enqueued_at)::float8 AS seconds
        FROM pgmq.q_${QUEUE} WHERE (message->>'n')::int IN (1, 2, 501, 601) ORDER BY msg_id`,
    );
    // One per second, whatever the time the pages took.
    for (const { n, seconds } of rows) {
      expect(seconds).toBeGreaterThanOrEqual(n - 1);
      expect(seconds).toBeLessThan(n + 10);
    }
    expect(rows).toHaveLength(4);
  });

  it("undoes the page that fails: each letter is back or still dead", async () => {
    await bury(900);
    let inserts = 0;
    const failing: SqlClient = {
      query: async (text, values) => {
        if (text.includes("INSERT INTO") && ++inserts === 2) {
          await db.query(text, values as unknown[]);
          throw new Error("connection reset"); // after the move, before its commit
        }
        return db.query(text, values as unknown[]) as never;
      },
    };
    await expect(redrive(failing, QUEUE, { limit: 10_000 })).rejects.toThrow("connection reset");
    expect(await count(DEAD)).toBe(400);
    expect(await count(`pgmq.q_${QUEUE}`)).toBe(500);
    // Run again, it goes on with what is left.
    expect(await redrive(db, QUEUE, { limit: 10_000 })).toBe(400);
  });
});
