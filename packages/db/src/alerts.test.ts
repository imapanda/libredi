import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "./migrate.ts";
import { seedYear } from "./seed.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * The messages that alert (api.alert_messages, migration 0051), for the sweep of the worker and the
 * console: the ones that the rules name, and read without the others. Who is told of them is in
 * services/worker/src/runtime/alerts.test.ts.
 */

const LIST = "SELECT id, state, since, partner, file_name, error, acknowledgement_requested";

/** The rules as they read, every message of the period looked at. */
const RULES = `${LIST} FROM (
  SELECT m.id, m.state, p.name AS partner, m.file_name, m.error,
    coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id), m.received_at) AS since,
    CASE WHEN m.state = 'delivered' AND m.direction = 'outbound' THEN (
      SELECT i.acknowledgement_requested FROM api.interchanges i
        WHERE i.message_id = m.id ORDER BY i.position DESC LIMIT 1) END AS acknowledgement_requested
  FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
  LEFT JOIN api.partners p ON p.id = m.partner_id
  WHERE e.key = $1 AND m.received_at >= $2 AND (m.state <> 'delivered' OR m.direction = 'outbound')
) m
WHERE (state = 'failed' AND $3)
  OR (state IN ('received', 'parsed', 'validated', 'mapped') AND since <= $4)
  OR (state = 'delivered' AND since <= $5 AND acknowledgement_requested IS NOT FALSE
    AND EXISTS (SELECT FROM api.interchanges i WHERE i.message_id = m.id))
ORDER BY id`;
const FUNCTION = `${LIST} FROM api.alert_messages($1, $2, $3, $4, $5) ORDER BY id`;

describe.skipIf(TEST_DATABASE_URL === "")("the messages that alert", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000);

  beforeAll(async () => {
    database = await freshDatabase();
    await seedYear(database.url, { messages: 6_000, days: 60, partners: 10, seed: 5 });
    pool = new pg.Pool({ connectionString: database.url, max: 1 });
    // Sent by a worker that did not record what its interchanges ask for.
    await pool.query(
      "UPDATE api.interchanges SET acknowledgement_requested = NULL WHERE direction = 'outbound' AND id % 3 = 0 AND acknowledgement_requested",
    );
    // One waits to be read since the worker stopped, the other failed to go on after its first step.
    await pool.query(
      `WITH stuck AS (
          INSERT INTO api.messages (environment_id, direction, received_at)
          SELECT id, 'inbound', now() - interval '2 days' FROM api.environments, generate_series(1, 2)
          WHERE key = 'production' RETURNING id
        ) SELECT api.record_transition(max(id::text)::uuid, 'received', 'parsed', 'worker') FROM stuck`,
    );
    // As autovacuum keeps them.
    await pool.query("ANALYZE");
  }, 120_000);
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  it("are the ones that the rules name", async () => {
    const found = new Set<string>();
    for (const environment of ["production", "test"]) {
      for (const days of [9, 50]) {
        for (const [failed, stuck, unacknowledged] of [
          [true, ago(0), ago(0)],
          [true, ago(0.1), ago(1)],
          [false, ago(0), null],
          [false, null, ago(3)],
          [true, null, null],
        ]) {
          const asked = [environment, ago(days), failed, stuck, unacknowledged];
          const { rows } = await pool.query(FUNCTION, asked);
          expect(rows).toEqual((await pool.query(RULES, asked)).rows);
          for (const row of rows) found.add(`${row.state} ${row.acknowledgement_requested}`);
        }
      }
    }
    // Each rule was tried on something.
    expect([...found]).toEqual(
      expect.arrayContaining(["failed null", "delivered true", "delivered null"]),
    );
    expect([...found].some((one) => /^(received|parsed|validated|mapped) /.test(one))).toBe(true);
  });

  it("are the oldest of each kind, with a limit", async () => {
    const asked = ["production", ago(50), true, ago(0), ago(0)];
    const { rows: all } = await pool.query(FUNCTION, asked);
    const { rows: some } = await pool.query(
      `${LIST} FROM api.alert_messages($1, $2, $3, $4, $5, 3) ORDER BY since, id`,
      asked,
    );
    const oldest = (states: string[]) =>
      all
        .filter((row) => states.includes(row.state))
        .sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1))
        .slice(0, 3)
        .map((row) => row.id);
    const expected = [
      ...oldest(["failed"]),
      ...oldest(["delivered"]),
      ...oldest(["received", "parsed", "validated", "mapped"]),
    ];
    expect(some.map((row) => row.id).sort()).toEqual(expected.sort());
  });

  it("are none for what is not asked: an unknown environment, no kind, no period", async () => {
    for (const asked of [
      ["nowhere", ago(50), true, ago(0), ago(0)],
      ["production", ago(50), false, null, null],
      ["production", ago(50), null, null, null],
      ["production", null, true, ago(0), ago(0)],
    ]) {
      expect((await pool.query(FUNCTION, asked)).rows).toEqual([]);
    }
  });

  it("are read without the others", async () => {
    // As on tables of millions of rows, which these settings make of small ones.
    for (const setting of ["enable_seqscan", "enable_hashjoin", "enable_mergejoin"]) {
      await pool.query(`SET ${setting} = off`);
    }
    try {
      const read = async (...asked: unknown[]) => {
        const { rows } = await pool.query(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT * FROM api.worker_alert_messages($1, $2, $3, $4, $5)",
          asked,
        );
        const plan = rows[0]["QUERY PLAN"][0].Plan;
        return {
          found: Number(plan["Actual Rows"]),
          pages: Number(plan["Shared Hit Blocks"]) + Number(plan["Shared Read Blocks"]),
        };
      };
      // The first call also reads the catalogue.
      await read("production", ago(60), true, ago(0), ago(0));
      const all = await read("production", ago(60), true, ago(0), ago(0));
      expect(all.found).toBeGreaterThan(100);
      // By far fewer than the messages of the period, each of which was read, with its last move.
      expect(all.pages).toBeLessThan(all.found * 25);
      const few = await read("production", ago(60), false, ago(0), ago(55));
      expect(few.found).toBeLessThan(40);
      expect(few.pages).toBeLessThan(400);
    } finally {
      await pool.query("RESET ALL");
    }
  });

  const move = (id: string, from: string, to: string, on: pg.Pool) =>
    on.query(
      `SELECT api.record_transition($1, $2, $3, 'worker',
          p_error => CASE WHEN $3 = 'failed' THEN '{"code": "X", "message": "x"}'::jsonb END)`,
      [id, from, to],
    );
  const record = (id: string, position: number, requested: boolean | null, on: pg.Pool) =>
    on.query(
      `INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id,
          recipient_id, control_reference, acknowledgement_requested)
        SELECT id, $2::integer, environment_id, direction, 'A', 'B', right(id::text, 10) || $2::integer, $3
          FROM api.messages WHERE id = $1`,
      [id, position, requested],
    );
  /** An outbound message, delivered with an interchange that asks so (`none`: without one). */
  const sent = async (requested: boolean | null | "none", on: pg.Pool) => {
    const { rows } = await on.query<{ id: string }>(
      `INSERT INTO api.messages (environment_id, direction)
        SELECT id, 'outbound' FROM api.environments WHERE key = 'production' RETURNING id`,
    );
    const id = rows[0]?.id as string;
    if (requested !== "none") await record(id, 1, requested, on);
    await move(id, "received", "parsed", on);
    await move(id, "parsed", "validated", on);
    await move(id, "validated", "mapped", on);
    await move(id, "mapped", "delivered", on);
    return id;
  };
  /** Those of `ids` that alert now as not acknowledged. */
  const waiting = async (...ids: string[]) =>
    (await pool.query(FUNCTION, ["production", ago(1), false, null, ago(-1)])).rows
      .map((row) => row.id)
      .filter((id) => ids.includes(id));
  const awaited = async (id: string, on: pg.Pool) =>
    (
      await on.query(
        `SELECT i.acknowledgement_awaited_since = (SELECT max(t.at) FROM api.transitions t
            WHERE t.message_id = i.message_id) AS since_delivered
          FROM api.interchanges i WHERE i.message_id = $1 ORDER BY i.position`,
        [id],
      )
    ).rows.map((row) => row.since_delivered);

  it("await an acknowledgement that was asked for, or may have been, until it comes", async () => {
    const asked = await sent(true, pool);
    const unknown = await sent(null, pool);
    const no = await sent(false, pool);
    const nothing = await sent("none", pool);
    expect(await awaited(asked, pool)).toEqual([true]);
    expect(await awaited(unknown, pool)).toEqual([true]);
    expect(await awaited(no, pool)).toEqual([null]);
    expect(await waiting(asked, unknown, no, nothing)).toEqual([asked, unknown]);
    await move(asked, "delivered", "acknowledged", pool);
    expect(await awaited(asked, pool)).toEqual([null]);
    expect(await waiting(asked)).toEqual([]);
  });

  it("go by the last interchange of a message, the one its partner has", async () => {
    const [stops, goesOn, late] = [
      await sent(true, pool),
      await sent(true, pool),
      await sent(true, pool),
    ];
    await record(stops, 2, false, pool);
    await record(goesOn, 2, true, pool);
    // Awaited twice, as after a second delivery: it alerts once.
    await pool.query(
      "UPDATE api.interchanges SET acknowledgement_awaited_since = now() WHERE message_id = $1",
      [goesOn],
    );
    // Recorded after the delivery, which did not see it.
    await record(late, 2, true, pool);
    expect(await waiting(stops, goesOn, late)).toEqual([goesOn, late]);
  });

  it("await it anew when a message that failed turns out delivered", async () => {
    const id = await sent(true, pool);
    await move(id, "delivered", "failed", pool);
    expect(await awaited(id, pool)).toEqual([null]);
    expect(await waiting(id)).toEqual([]);
    await move(id, "failed", "delivered", pool);
    // Since the last move, as the incident that the worker tells of.
    expect(await awaited(id, pool)).toEqual([true]);
    expect(await waiting(id)).toEqual([id]);
  });

  it("include those delivered before the migration, of the days that alerts look back", async () => {
    const folder = await mkdtemp(join(tmpdir(), "libredi-migrations-"));
    const older = await freshDatabase();
    const before = new pg.Pool({ connectionString: older.url, max: 1 });
    try {
      await cp(MIGRATIONS, folder, {
        recursive: true,
        filter: (path) =>
          !/\/0*(\d+)_[^/]*\.sql$/.test(path) ||
          Number(/\/0*(\d+)_[^/]*\.sql$/.exec(path)?.[1]) < 51,
      });
      await migrate({ connection: older.url, directory: folder });
      await before.query(
        "INSERT INTO api.environments (key, name, is_production) VALUES ('production', 'Production', true)",
      );
      const [asked, unknown, no, old] = [
        await sent(true, before),
        await sent(null, before),
        await sent(false, before),
        await sent(null, before),
      ];
      await before.query(
        "UPDATE api.messages SET received_at = now() - interval '30 days' WHERE id = $1",
        [old],
      );
      expect(await awaited(unknown, before)).toEqual([null]);
      await migrate({ connection: older.url });
      const since = await Promise.all([asked, unknown, no, old].map((id) => awaited(id, before)));
      expect(since).toEqual([[true], [true], [null], [null]]);
    } finally {
      await before.end();
      await older.drop();
      await rm(folder, { recursive: true, force: true });
    }
  }, 60_000);
});
