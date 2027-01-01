import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { SeedError, type SeedOptions, seedYear, spread } from "./seed.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase, withClient } from "./testing.ts";

/*
 * The seeding tool: what it writes must be what the product could have written, or the plans
 * measured on it say nothing. The databases here are small ones of the same shape.
 */

const UNTIL = new Date("2030-10-15T12:00:00Z");
const YEAR: SeedOptions = { messages: 6_000, days: 120, partners: 20, until: UNTIL, seed: 7 };

describe("spread", () => {
  it("gives every message a day, in sixes but for the last day", () => {
    const counts = spread(10_001, UNTIL, 365);
    expect(counts).toHaveLength(365);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(10_001);
    expect(counts.slice(0, -1).every((count) => count % 6 === 0 && count >= 0)).toBe(true);
  });

  it("makes a Sunday quieter than the Monday after it", () => {
    const counts = spread(1_000_000, UNTIL, 365);
    const sunday = counts.findIndex(
      (_, day) => new Date(UNTIL.getTime() - (365 - day) * 86_400_000).getUTCDay() === 0,
    );
    expect(counts[sunday] as number).toBeLessThan((counts[sunday + 1] as number) / 5);
  });
});

describe("options", () => {
  it.each([
    { messages: -1 },
    { messages: 1.5 },
    { messages: 10, days: 1 },
    { messages: 10, partners: 1 },
  ])("refuses %o before it touches the database", async (options) => {
    await expect(seedYear("postgres://nowhere.invalid/none", options)).rejects.toThrow(SeedError);
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("a year of invented traffic", () => {
  let database: TestDatabase;
  const count = async (sql: string, values: unknown[] = []) =>
    withClient(database.url, async (client) =>
      Number((await client.query<{ n: string }>(`SELECT count(*) AS n ${sql}`, values)).rows[0]?.n),
    );

  beforeAll(async () => {
    database = await freshDatabase();
    const result = await seedYear(database.url, YEAR);
    expect(result).toEqual({ complete: true, orphans: [] });
  }, 120_000);
  afterAll(async () => database?.drop());

  it("holds the traffic asked for, less what retention removed", async () => {
    const messages = await count("FROM api.messages");
    expect(messages).toBeGreaterThan(5_000);
    expect(messages).toBeLessThan(6_000);
    // Every file received is in the audit log, the ones retention removed included.
    expect(await count("FROM api.audit_log WHERE action = 'message.receive'")).toBeGreaterThan(
      5_850,
    );
    expect(await count("FROM api.messages WHERE received_at >= $1", [UNTIL])).toBe(0);
  });

  it("leaves each message in the state of its last move, along the lifecycle", async () => {
    expect(
      await count(`FROM api.messages m LEFT JOIN LATERAL (
          SELECT t.to_state FROM api.transitions t WHERE t.message_id = m.id ORDER BY t.id DESC LIMIT 1
        ) last ON true
        WHERE m.state <> coalesce(last.to_state, CASE WHEN m.state = 'duplicate' THEN m.state ELSE 'received' END)`),
    ).toBe(0);
    expect(
      await count(`FROM (SELECT from_state, at, lag(to_state, 1, 'received') OVER w AS before,
            lag(at) OVER w AS earlier FROM api.transitions WINDOW w AS (PARTITION BY message_id ORDER BY id)) t
        WHERE from_state <> before OR at < earlier`),
    ).toBe(0);
  });

  it("has failures, replays, copies and acknowledgements", async () => {
    const states = await withClient(database.url, async (client) =>
      Object.fromEntries(
        (
          await client.query<{ state: string; n: number }>(
            "SELECT state, count(*)::int AS n FROM api.messages GROUP BY state",
          )
        ).rows.map((row) => [row.state, row.n]),
      ),
    );
    expect(states["failed"]).toBeGreaterThan(50);
    expect(states["duplicate"]).toBeGreaterThan(10);
    expect(states["delivered"]).toBeGreaterThan(states["acknowledged"] as number);
    expect(states["acknowledged"]).toBeGreaterThan(1_000);
    expect(await count("FROM api.messages WHERE replay_of IS NOT NULL")).toBeGreaterThan(5);
    expect(await count("FROM api.transitions WHERE to_state = 'duplicate'")).toBeGreaterThan(0);
  });

  it("has removed what retention removes, and nothing else", async () => {
    const old = `FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
      WHERE m.received_at < $1::timestamptz - CASE e.key WHEN 'test' THEN interval '30 days' ELSE interval '110 days' END`;
    expect(await count(`${old} AND m.state IN ('acknowledged', 'duplicate')`, [UNTIL])).toBe(0);
    expect(await count(`${old} AND m.state = 'failed'`, [UNTIL])).toBeGreaterThan(0);
  });

  it("gives a few partners most of the traffic", async () => {
    const messages = await count("FROM api.messages");
    const first = await count(`FROM api.messages m JOIN api.partners p ON p.id = m.partner_id
      WHERE p.name IN ('Seeded partner 0001', 'Seeded partner 0002', 'Seeded partner 0003')`);
    expect(first / messages).toBeGreaterThan(0.4);
  });

  /** What a database holds, its ids included, as one hash per table. */
  const contents = (url: string) =>
    withClient(url, async (client) => {
      const hashes: Record<string, string> = {};
      for (const table of ["messages", "transitions", "documents", "output_files", "audit_log"]) {
        const { rows } = await client.query<{ hash: string }>(
          `SELECT md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))) AS hash FROM api.${table} t`,
        );
        hashes[table] = rows[0]?.hash as string;
      }
      return hashes;
    });

  it("gives the same rows when it was stopped, and refuses other options", async () => {
    const other = await freshDatabase();
    try {
      expect(await seedYear(other.url, { ...YEAR, stopAfterMs: 0 })).toEqual({
        complete: false,
        orphans: [],
      });
      expect(await seedYear(other.url, { ...YEAR, stopAfterMs: 200 })).toMatchObject({
        orphans: [],
      });
      await expect(seedYear(other.url, { ...YEAR, messages: 7_000 })).rejects.toThrow(
        "seeded with other options",
      );
      expect(await seedYear(other.url, YEAR)).toEqual({ complete: true, orphans: [] });
      expect(await contents(other.url)).toEqual(await contents(database.url));
      // Complete already: nothing more is written.
      expect(await seedYear(other.url, YEAR)).toEqual({ complete: true, orphans: [] });
      expect(await contents(other.url)).toEqual(await contents(database.url));
    } finally {
      await other.drop();
    }
  }, 120_000);

  it("refuses a database that holds a partner of someone else", async () => {
    const used = await freshDatabase();
    try {
      await migrate({ connection: used.url });
      await withClient(used.url, async (client) => {
        await client.query(
          "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') ON CONFLICT DO NOTHING",
        );
        await client.query(
          "INSERT INTO api.partners (environment_id, name) SELECT id, 'Example' FROM api.environments",
        );
      });
      await expect(seedYear(used.url, YEAR)).rejects.toThrow("a database of its own");
      expect(
        await withClient(
          used.url,
          async (client) =>
            (await client.query("SELECT to_regnamespace('seed') AS schema")).rows[0],
        ),
      ).toEqual({ schema: null });
    } finally {
      await used.drop();
    }
  });
});
