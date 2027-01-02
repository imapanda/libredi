import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { SeedError, type SeedOptions, seedYear, spread } from "./seed.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase, withClient } from "./testing.ts";

/*
 * The seeding tool: what it writes must be what the product could have written, or the plans
 * measured on it say nothing. The databases here are small ones of the same shape.
 */

const UNTIL = new Date("2030-10-15T12:00:00Z");
const YEAR: SeedOptions = { messages: 3_600, days: 60, partners: 20, until: UNTIL, seed: 7 };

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
    expect(messages).toBeGreaterThan(3_000);
    expect(messages).toBeLessThan(3_600);
    // Every file received is in the audit log, the ones retention removed included.
    expect(await count("FROM api.audit_log WHERE action = 'message.receive'")).toBeGreaterThan(
      3_500,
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
    // What the triggers of api.messages would have kept apart, had they run.
    expect(
      await count(`FROM api.messages m FULL JOIN api.messages_in_progress p ON p.message_id = m.id
        WHERE (m.state IN ('received', 'parsed', 'validated', 'mapped')) IS DISTINCT FROM (p.message_id IS NOT NULL)`),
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
    expect(states["failed"]).toBeGreaterThan(30);
    expect(states["duplicate"]).toBeGreaterThan(5);
    expect(states["delivered"]).toBeGreaterThan(states["acknowledged"] as number);
    expect(states["acknowledged"]).toBeGreaterThan(600);
    expect(await count("FROM api.messages WHERE replay_of IS NOT NULL")).toBeGreaterThan(3);
    expect(await count("FROM api.transitions WHERE to_state = 'duplicate'")).toBeGreaterThan(0);
  });

  it("has removed what retention removes, and nothing else", async () => {
    const old = `FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
      WHERE m.received_at < $1::timestamptz - CASE e.key WHEN 'test' THEN interval '15 days' ELSE interval '55 days' END`;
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
      await client.query("SET TIME ZONE 'UTC'");
      const hashes: Record<string, string> = {};
      for (const table of ["messages", "transitions", "documents", "output_files", "audit_log"]) {
        const { rows } = await client.query<{ hash: string }>(
          `SELECT md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))) AS hash FROM api.${table} t`,
        );
        hashes[table] = rows[0]?.hash as string;
      }
      return hashes;
    });

  it("goes on from the last day filled, with the same rows as a run in one go", async () => {
    const other = await freshDatabase();
    const filled = () =>
      withClient(other.url, async (client) =>
        Number(
          (await client.query("SELECT count(filled_at) AS n FROM seed.days")).rows[0]?.n as string,
        ),
      );
    try {
      expect(await seedYear(other.url, { ...YEAR, stopAfterMs: 0 })).toEqual({
        complete: false,
        orphans: [],
      });
      expect(await filled()).toBe(0);
      // Cut in the middle: the day in hand when it stops is the last one kept.
      const cut = seedYear(other.url, {
        ...YEAR,
        onDay: (day) => {
          if (day === 35) throw new Error("cut");
        },
      });
      await expect(cut).rejects.toThrow("cut");
      expect(await filled()).toBe(35);
      for (const change of [
        { messages: 7_000 },
        { seed: 8 },
        { until: new Date(UNTIL.getTime() + 1) },
      ]) {
        await expect(seedYear(other.url, { ...YEAR, ...change })).rejects.toThrow(
          "seeded with other options",
        );
      }
      // `until` is the run's, when it is not given again.
      const { until: _, ...rest } = YEAR;
      expect(await seedYear(other.url, rest)).toEqual({ complete: true, orphans: [] });
      expect(await contents(other.url)).toEqual(await contents(database.url));
      // Complete already: nothing more is written.
      expect(await seedYear(other.url, YEAR)).toEqual({ complete: true, orphans: [] });
      expect(await contents(other.url)).toEqual(await contents(database.url));
    } finally {
      await other.drop();
    }
  }, 120_000);

  it("does not depend on the time zone of the server", async () => {
    const abroad = await freshDatabase();
    try {
      await withClient(abroad.url, (client) =>
        client.query(`ALTER DATABASE ${abroad.name} SET timezone = 'America/New_York'`),
      );
      await seedYear(abroad.url, YEAR);
      expect(await contents(abroad.url)).toEqual(await contents(database.url));
    } finally {
      await abroad.drop();
    }
  }, 120_000);

  it("refuses a database in use, and changes nothing there", async () => {
    const used = await freshDatabase();
    try {
      await migrate({ connection: used.url });
      // An installation on its first day: one token, no partner yet, no environment either.
      await withClient(used.url, async (client) => {
        await client.query(
          "INSERT INTO api.tokens (id, name, role, secret_hash, created_at) VALUES ('first', 'First', 'admin', repeat('0', 64), now())",
        );
      });
      await expect(seedYear(used.url, YEAR)).rejects.toThrow("the database is in use (api.tokens");
      expect(
        await withClient(
          used.url,
          async (client) =>
            (
              await client.query(
                "SELECT to_regnamespace('seed') AS schema, (SELECT count(*)::int FROM api.environments) AS environments",
              )
            ).rows[0],
        ),
      ).toEqual({ schema: null, environments: 0 });
    } finally {
      await used.drop();
    }
  }, 30_000);
});
