import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * api.queue_state (#811): how full a queue is, for the producers and the gauges. Skipped without
 * LIBREDI_TEST_DATABASE_URL (scripts/test-database.sh sets it).
 */

const QUEUE = "connectors_deliver";

describe.skipIf(TEST_DATABASE_URL === "")("api.queue_state", () => {
  let database: TestDatabase;
  let owner: pg.Client;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Client(database.url);
    await owner.connect();
    await fill("test/a", 30, 2);
    await fill("test/a", 5, 7, 1); // retries that are due
    await fill("test/b", 3, 1);
    await fill("test/c", 5000, -60); // for later
  }, 30_000);
  afterAll(async () => {
    await owner?.end();
    await database?.drop();
  });

  /** Sends `count` jobs of a group, ready since `minutes`, read `reads` times. */
  const fill = (group: string, count: number, minutes: number, reads = 0) =>
    owner.query(
      `INSERT INTO pgmq.q_${QUEUE} (vt, read_ct, last_read_at, headers, message)
        SELECT now() - make_interval(mins => $3), $4::int, CASE WHEN $4::int > 0 THEN now() END,
          jsonb_build_object('x-pgmq-group', $1::text), '{}'
        FROM generate_series(1, $2::int)`,
      [group, count, minutes, reads],
    );

  /** What a service is told, with its own rights. */
  const state = async (
    role: string,
    queue: string,
    cap: number | null = 10_000,
    group: string | null = null,
  ) => {
    // The connectors have a function of their own schema, without the group: none of api is theirs.
    const own = role === "libredi_connectors";
    const client = new pg.Client({
      connectionString: database.url,
      options: `-c role=${role}`,
    });
    await client.connect();
    try {
      const { rows } = await client.query<{ ready: number; estimated: boolean; oldest: number }>(
        `SELECT ready::int, estimated, round(oldest_seconds / 60)::int AS oldest
          FROM ${own ? "connectors.queue_state($1, $2)" : "api.queue_state($1, $2, $3)"}`,
        own ? [queue, cap] : [queue, cap, group],
      );
      return rows[0];
    } finally {
      await client.end();
    }
  };

  it.each(["libredi_api", "libredi_worker", "libredi_connectors"])(
    "tells %s how many jobs are ready and how long the first has waited, in minutes here",
    async (role) => {
      expect(await state(role, QUEUE)).toEqual({ ready: 38, estimated: false, oldest: 7 });
    },
  );

  it.each([
    ["test/a", { ready: 35, estimated: false, oldest: 7 }],
    ["test/b", { ready: 3, estimated: false, oldest: 1 }],
    ["test/c", { ready: 0, estimated: false, oldest: 0 }],
    ["test/nobody", { ready: 0, estimated: false, oldest: 0 }],
  ])("tells it of the group %s alone", async (group, expected) => {
    expect(await state("libredi_api", QUEUE, 10_000, group)).toEqual(expected);
  });

  it("says nothing waits in an empty queue", async () => {
    expect(await state("libredi_api", "messages")).toEqual({
      ready: 0,
      estimated: false,
      oldest: 0,
    });
  });

  it("stops counting at the cap, and says so", async () => {
    await owner.query(`ANALYZE pgmq.q_${QUEUE}`);
    const whole = await state("libredi_api", QUEUE, 20);
    expect(whole).toMatchObject({ estimated: true, oldest: 7 });
    expect(whole?.ready).toBeGreaterThan(5000); // PostgreSQL's estimate of the table
    // Of one group: what was counted, 20 new jobs and 5 retries; at least that many.
    expect(await state("libredi_api", QUEUE, 20, "test/a")).toEqual({
      ready: 25,
      estimated: true,
      oldest: 7,
    });
  });

  it.each([
    ["a queue that does not exist", "nothing", 1, "42P01"],
    ["a name that is not one", "messages'; SELECT 1", 1, "42P01"],
    ["dead letters, which no consumer takes", "messages_dlq", 1, "42P01"],
    ["no cap", "messages", null, "22023"],
    ["a cap of none", "messages", 0, "22023"],
    ["a cap that bounds nothing", "messages", 2_000_000, "22023"],
  ])("refuses %s", async (_what, queue, cap, code) => {
    await expect(state("libredi_api", queue, cap)).rejects.toMatchObject({ code });
  });

  it("costs as much with 100,000 more jobs that wait, and statistics made before them", async () => {
    // The least of a few: PostgreSQL reads its catalogue again, hundreds of pages, each time the
    // table was written or analyzed meanwhile.
    const pages = async (): Promise<number> => {
      const read: number[] = [];
      for (let i = 0; i < 5; i++) {
        const { rows } = await owner.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT * FROM api.queue_state('${QUEUE}', 100)`,
        );
        read.push(rows[0]["QUERY PLAN"][0].Plan["Shared Hit Blocks"]);
      }
      return Math.min(...read);
    };
    const before = await pages();
    await fill("test/c", 100_000, -60);
    // An index entry or two per group; the table and its index hold thousands of pages more.
    expect(await pages()).toBeLessThan(before + 100);
  }, 20_000);

  it("sees a queue that filled since PostgreSQL last counted it", async () => {
    await owner.query("SELECT pgmq.send('messages', '{}'::jsonb)");
    await owner.query("ANALYZE pgmq.q_messages");
    await owner.query("ALTER TABLE pgmq.q_messages SET (autovacuum_enabled = off)");
    await owner.query(
      `INSERT INTO pgmq.q_messages (vt, message)
        SELECT now(), jsonb_build_object('text', repeat('x', 400)) FROM generate_series(1, 40000)`,
    );
    const full = await state("libredi_api", "messages", 1000);
    expect(full?.estimated).toBe(true);
    // Forty times the cap: not only "1,000 or more". PostgreSQL knows of one job in one page.
    expect(full?.ready).toBeGreaterThan(10_000);
  }, 20_000);
});
