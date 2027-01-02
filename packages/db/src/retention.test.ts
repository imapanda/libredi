import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedYear } from "./seed.ts";
import { freshDatabase, sqlState, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * What a retention sweep reads, and that its jobs go on from one another, on a small year of
 * messages (seed.ts). What it may remove is in services/worker/src/runtime/retention.test.ts.
 */

describe.skipIf(TEST_DATABASE_URL === "")("a retention sweep", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  let production: number;

  beforeAll(async () => {
    database = await freshDatabase();
    // Until now: the sweep's clock is the database's.
    await seedYear(database.url, { messages: 6_000, days: 360, partners: 10, seed: 3 });
    pool = new pg.Pool({ connectionString: database.url, max: 1 });
    production = (await pool.query("SELECT id FROM api.environments WHERE key = 'production'"))
      .rows[0].id;
    await pool.query(
      "INSERT INTO api.retention_floors (environment_id, floor) VALUES ($1, '1 day')",
      [production],
    );
  }, 120_000);
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  it("removes a message that younger ones replay, and keeps them as replays (#683)", async () => {
    // The oldest message with a flow and a file, replayed twice today as the api does it.
    const { rows } = await pool.query<{ id: string; flow_id: string; file: string }>(
      `SELECT id, flow_id, encode(file_sha256, 'hex') AS file FROM api.messages m
        WHERE environment_id = $1 AND state = 'delivered' AND direction = 'inbound'
          AND file_sha256 IS NOT NULL AND NOT replay
          -- One that waits for nothing: no copy of it, nor of its interchange.
          AND NOT EXISTS (SELECT FROM api.messages d WHERE d.duplicate_of = m.id)
          AND NOT EXISTS (SELECT FROM api.interchanges o JOIN api.interchanges d ON d.duplicate_of = o.id
            WHERE o.message_id = m.id)
        ORDER BY received_at, id LIMIT 1`,
      [production],
    );
    const original = rows[0] as { id: string; flow_id: string; file: string };
    expect(original).toBeDefined();
    const replays: string[] = [];
    for (const reason of ["first", "second"]) {
      const replay = await pool.query<{ id: string }>(
        `SELECT api.replay_message($1, 'token', 'test', ARRAY(
            SELECT mapping_version_id FROM api.flow_mappings WHERE flow_id = $2 ORDER BY position
          ), $3) AS id`,
        [original.id, original.flow_id, reason],
      );
      replays.push(replay.rows[0]?.id as string);
    }
    const before = await pool.query(
      "INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id, recipient_id, control_reference) VALUES ($1, 9, $2, 'inbound', 'A', 'B', 'R9') RETURNING id, replay",
      [replays[0], production],
    );
    expect(before.rows[0].replay).toBe(true);
    await pool.query(
      "SELECT * FROM api.worker_retention_sweep('production', 'P320D', '{}', '{}', 1000, false)",
    );
    const left = await pool.query(
      `SELECT id, replay, replay_of, cardinality(replay_mapping_version_ids) AS versions
        FROM api.messages WHERE id = ANY($1) ORDER BY id`,
      [[original.id, ...replays]],
    );
    expect(left.rows).toEqual(
      [...replays].sort().map((id) => ({ id, replay: true, replay_of: null, versions: 1 })),
    );
    // The worker knows them for replays still, which answer the partner nothing.
    const read = await pool.query("SELECT replay_of FROM api.worker_message($1)", [replays[0]]);
    expect(read.rows[0]?.replay_of).toBe(replays[0]);
    // Nothing is left that tells how the original was read: the worker takes it as answered (#606).
    const earlier = await pool.query("SELECT * FROM api.worker_earlier_readings($1)", [replays[0]]);
    expect(earlier.rows).toEqual([]);
    // Their interchanges stay those of a replay when they change.
    const after = await pool.query(
      "UPDATE api.interchanges SET position = 8 WHERE id = $1 RETURNING replay",
      [before.rows[0].id],
    );
    expect(after.rows[0].replay).toBe(true);
    // The same bytes are new again, and then no longer.
    const receive = () =>
      sqlState(() =>
        pool.query(
          `INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256)
            SELECT environment_id, direction, partner_id, file_sha256 FROM api.messages WHERE id = $1`,
          [replays[0]],
        ),
      );
    expect(await receive()).toBeNull();
    expect(await receive()).toBe("23505");
  });

  /** The pages of 8 KB that the search of the messages due reads, and how many it finds. */
  const due = async (limit: number, types: string[] = [], retentions: string[] = []) => {
    const { rows } = await pool.query(
      `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)
        SELECT * FROM api.retention_due($1, 'P30D', $2, $3, now(), false, '-infinity',
          '00000000-0000-0000-0000-000000000000', $4)`,
      [production, types, retentions, limit],
    );
    const plan = rows[0]["QUERY PLAN"][0].Plan;
    return {
      found: Number(plan["Actual Rows"]),
      pages: Number(plan["Shared Hit Blocks"]) + Number(plan["Shared Read Blocks"]),
    };
  };

  /**
   * The same search three times, and the one that read least: a session whose cache of the catalogue was
   * emptied meanwhile reads it again, which is four times the pages of this search and not its own.
   */
  const dueWarm = async (...search: Parameters<typeof due>) => {
    const runs = [await due(...search), await due(...search), await due(...search)];
    return runs.reduce((least, run) => (run.pages < least.pages ? run : least));
  };

  it("reads what it takes, not all that is due", async () => {
    // As on tables of millions of rows, which these settings make of small ones: no table read whole,
    // not even to join it.
    for (const setting of ["enable_seqscan", "enable_hashjoin", "enable_mergejoin"]) {
      await pool.query(`SET ${setting} = off`);
    }
    try {
      const all = await dueWarm(10_000);
      expect(all.found).toBeGreaterThan(4_000);
      const batch = await dueWarm(100);
      expect(batch.found).toBe(100);
      expect(batch.pages).toBeLessThan(all.pages / 20);
      const typed = await dueWarm(100, ["INVOIC"], ["P60D"]);
      expect(typed.found).toBe(100);
      expect(typed.pages).toBeLessThan(all.pages / 20);
    } finally {
      await pool.query("RESET ALL");
    }
  });

  const sweep = async (limit: number, goOn: boolean, types = "{}", retentions = "{}") =>
    (
      await pool.query<{ messages: number; files: number; kept: number; more: boolean }>(
        "SELECT * FROM api.worker_retention_sweep('production', 'P300D', $1, $2, $3, $4)",
        [types, retentions, limit, goOn],
      )
    ).rows[0];
  const oldest = async () =>
    (
      await pool.query<{ id: string }>(
        `SELECT id FROM api.messages WHERE environment_id = $1 AND state = 'delivered'
          ORDER BY received_at, id LIMIT 1`,
        [production],
      )
    ).rows[0]?.id as string;

  it("goes on after the job before, and starts again from the oldest when it is scheduled", async () => {
    // The oldest is on hold while the first job passes it.
    const held = await oldest();
    const there = async () =>
      (await pool.query("SELECT FROM api.messages WHERE id = $1", [held])).rowCount === 1;
    await pool.query("UPDATE api.messages SET legal_hold = true WHERE id = $1", [held]);
    expect(await sweep(20, false)).toMatchObject({ more: true });
    await pool.query("UPDATE api.messages SET legal_hold = false WHERE id = $1", [held]);
    // The next one does not look behind.
    const second = await sweep(20, true);
    expect(second).toMatchObject({ more: true });
    expect((second?.messages ?? 0) + (second?.kept ?? 0)).toBe(20);
    expect(await there()).toBe(true);
    // To the end, from where the jobs that only have files left look for nothing.
    for (let job = 0; job < 100 && (await sweep(200, true))?.more; job += 1);
    expect(await sweep(200, true)).toEqual({ messages: 0, files: 0, kept: 0, more: false });
    expect(await there()).toBe(true);
    // The next hour: that one, and the originals whose copy went after them.
    expect(await sweep(200, false)).toMatchObject({ more: false });
    expect(await there()).toBe(false);
  });

  it("removes as the function of the version before did, which an older worker still calls", async () => {
    const { rows } = await pool.query(
      "SELECT * FROM api.worker_retention_apply('production', 'P200D', '{}', '{}', 50)",
    );
    expect(rows[0].messages + rows[0].kept).toBe(50);
    expect(rows[0].files).toBeGreaterThan(50);
    // No file left without a message that refers to it, and none removed that one refers to.
    const { rows: orphans } = await pool.query("SELECT * FROM seed.orphans()");
    expect(orphans).toEqual([]);
  });
});
