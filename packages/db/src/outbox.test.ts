import { createHash } from "node:crypto";
import fc from "fast-check";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, sqlState, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * The transactional outbox (#88): a move that triggers a job and the job are written together, or
 * not at all, through api.move_and_enqueue. No service calls it, nor api.record_transition (#558):
 * they run here as their owner, and the worker's moves go through api.try_transition.
 */

const job = (messageId: string, type = "message.parse") => ({
  type,
  version: 1,
  messageId,
  environment: "test",
  enqueuedAt: "2030-10-15T08:30:00Z",
  payload: {},
});

describe.skipIf(TEST_DATABASE_URL === "")("the outbox", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  let environment: number;
  let created = 0;

  /** A new message, received. */
  const message = async (): Promise<string> => {
    const sha = createHash("sha256").update(`outbox ${created++}`).digest();
    await pool.query("INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1)", [sha]);
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO api.messages (environment_id, direction, file_sha256) VALUES ($1, 'inbound', $2) RETURNING id",
      [environment, sha],
    );
    return rows[0]?.id as string;
  };

  /** Runs `sql` as `role` (the owner by default) in a transaction, committed or rolled back. */
  const asRole = async (role: string, sql: string, values: unknown[], commit = true) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${role}`);
      const result = await client.query(sql, values);
      await client.query(commit ? "COMMIT" : "ROLLBACK");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };

  const asOwner = (sql: string, values: unknown[], commit = true) =>
    asRole("libredi_owner", sql, values, commit);
  const asWorker = (sql: string, values: unknown[]) => asRole("libredi_worker", sql, values);

  const jobsIn = async (queue: string) =>
    (
      await pool.query<{ message: { messageId: string } }>(`SELECT message FROM pgmq.q_${queue}`)
    ).rows.map((row) => row.message.messageId);
  const moves = async (to: string) =>
    (
      await pool.query<{ message_id: string }>(
        "SELECT message_id FROM api.transitions WHERE to_state = $1",
        [to],
      )
    ).rows.map((row) => row.message_id);

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    pool = new pg.Pool({ connectionString: database.url, max: 6 });
    environment = Number(
      (
        await pool.query(
          "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id",
        )
      ).rows[0]?.id,
    );
    // What a migration of the worker does: its queue, and the move that sends to it.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE libredi_owner");
      await client.query("SELECT pgmq.create('parse')");
      await client.query("SELECT api.grant_queue('parse', 'libredi_worker')");
      await client.query("INSERT INTO api.enqueuing_moves VALUES ('received', 'parsed', 'parse')");
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  it("records the move and sends its job in one call", async () => {
    const id = await message();
    const { rows } = await asOwner(
      "SELECT * FROM api.move_and_enqueue($1, 'received', 'parsed', 'worker', $2)",
      [id, job(id)],
    );
    expect(Number(rows[0]?.transition_id)).toBeGreaterThan(0);
    expect(Number(rows[0]?.job_id)).toBeGreaterThan(0);
    expect(await jobsIn("parse")).toContain(id);
    expect(await moves("parsed")).toContain(id);
  });

  it("refuses a move that sends a job without it, and a job sent with a move that sends none", async () => {
    const id = await message();
    expect(
      await sqlState(() =>
        asOwner("SELECT api.record_transition($1, 'received', 'parsed', 'worker')", [id]),
      ),
    ).toBe("22023");
    expect(
      await sqlState(() =>
        asOwner("SELECT * FROM api.move_and_enqueue($1, 'received', 'failed', 'worker', $2)", [
          id,
          job(id),
        ]),
      ),
    ).toBe("22023");
    // The internal function is not the services', and neither are the two above (#558).
    expect(
      await sqlState(() =>
        asWorker("SELECT api.apply_transition($1, 'received', 'parsed', 'worker')", [id]),
      ),
    ).toBe("42501");
    const calls: [string, unknown[]][] = [
      ["SELECT api.record_transition($1, 'received', 'parsed', 'worker')", [id]],
      ["SELECT * FROM api.move_and_enqueue($1, 'received', 'parsed', 'worker', $2)", [id, job(id)]],
    ];
    for (const [call, values] of calls) {
      expect(await sqlState(() => asWorker(call, values)), call).toBe("42501");
    }
  });

  it("refuses a job about another message, and sends nothing", async () => {
    const id = await message();
    const other = await message();
    expect(
      await sqlState(() =>
        asOwner("SELECT * FROM api.move_and_enqueue($1, 'received', 'parsed', 'worker', $2)", [
          id,
          job(other),
        ]),
      ),
    ).toBe("22023");
    expect(await jobsIn("parse")).not.toContain(other);
    expect(await moves("parsed")).not.toContain(id);
  });

  // Whatever happens (a stale state, a job about another message, a transaction rolled back), and
  // with several workers at once, the jobs of the queue are exactly the moves that committed.
  it("never leaves a job without its move, nor a move without its job", {
    timeout: 60_000,
  }, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            target: fc.nat({ max: 3 }),
            fault: fc.constantFrom("none", "none", "rollback", "wrong-message", "stale"),
          }),
          { minLength: 1, maxLength: 20 },
        ),
        async (operations) => {
          const ids = await Promise.all([message(), message(), message(), message()]);
          await Promise.all(
            operations.map(async ({ target, fault }) => {
              const id = ids[target] as string;
              const from = fault === "stale" ? "parsed" : "received";
              const about = fault === "wrong-message" ? (ids[(target + 1) % 4] as string) : id;
              await asOwner(
                `SELECT * FROM api.move_and_enqueue($1, '${from}', 'parsed', 'worker', $2)`,
                [id, job(about)],
                fault !== "rollback",
              ).catch(() => undefined);
            }),
          );
          const jobs = (await jobsIn("parse"))
            .filter((messageId) => ids.includes(messageId))
            .sort();
          const done = (await moves("parsed"))
            .filter((messageId) => ids.includes(messageId))
            .sort();
          expect(jobs).toEqual(done);
          // A message moves once: of two workers that got it, the second finds it moved on.
          expect(new Set(done).size).toBe(done.length);
        },
      ),
      { numRuns: 25 },
    );
  });
});
