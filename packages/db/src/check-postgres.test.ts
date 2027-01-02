import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * The figures of scripts/check-postgres.sh, from its own queries: what the alerts on PostgreSQL and
 * the queues read (infra/observability). Skipped without LIBREDI_TEST_DATABASE_URL
 * (scripts/test-database.sh sets it).
 */

const script = readFileSync(
  fileURLToPath(new URL("../../../scripts/check-postgres.sh", import.meta.url)),
  "utf8",
);
/** The SQL the script writes into `$work.<name>`. */
function queries(name: string): string {
  const sql = new RegExp(
    `psql_into "\\$work\\.${name}" <<'SQL'; then\\n([\\s\\S]*?)\\nSQL\\n`,
  ).exec(script)?.[1];
  if (sql === undefined) throw new Error(`check-postgres.sh has no queries for ${name}`);
  return sql;
}

describe.skipIf(TEST_DATABASE_URL === "")("the figures of scripts/check-postgres.sh", () => {
  let database: TestDatabase;
  let pool: pg.Pool;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    pool = new pg.Pool({ connectionString: database.url, max: 2 });
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  /** Every line the queries print, by the figure and its labels. */
  async function figures(
    name: string,
    session: pg.Pool | pg.Client = pool,
  ): Promise<Map<string, number>> {
    // The sessions of this test's database only: the other test files share the server.
    const sql = queries(name).replaceAll(
      "FROM pg_stat_activity",
      "FROM (SELECT * FROM pg_stat_activity WHERE datname = current_database()) AS activity",
    );
    // Several statements in one call: one result each.
    const results = (await session.query(sql)) as unknown as pg.QueryResult[];
    const lines = [results]
      .flat()
      .flatMap((result) => result.rows.map((row) => String(Object.values(row as object)[0])));
    // The script keeps only lines of this shape.
    for (const line of lines) {
      expect(line).toMatch(/^[a-z_]+(\{[a-z_]+="[^"\\]*"\})? -?[0-9]+(\.[0-9]+)?$/);
    }
    return new Map(
      lines.map((line) => [
        line.slice(0, line.lastIndexOf(" ")),
        Number(line.slice(line.lastIndexOf(" ") + 1)),
      ]),
    );
  }

  it("age a queue by how long a job that is ready has waited, not by when it was sent", async () => {
    const age = async (queue: string) =>
      (await figures("queues")).get(`queue_oldest_message_age_seconds{queue="${queue}"}`);
    expect(await age("connectors_deliver")).toBe(0);

    // Sent an hour ago to a partner whose server is down, and tried again in four minutes: old,
    // but no consumer is late. LibrediQueueStuck must not page anyone for it.
    await pool.query("SELECT pgmq.send('connectors_deliver', '{}'::jsonb)");
    await pool.query(
      `UPDATE pgmq.q_connectors_deliver
        SET enqueued_at = now() - interval '1 hour', vt = now() + interval '4 minutes', read_ct = 6`,
    );
    expect(await age("connectors_deliver")).toBe(0);
    expect((await figures("queues")).get('queue_length{queue="connectors_deliver"}')).toBe(1);

    // Ready for twenty minutes: nobody takes it.
    await pool.query("UPDATE pgmq.q_connectors_deliver SET vt = now() - interval '20 minutes'");
    expect(await age("connectors_deliver")).toBeGreaterThanOrEqual(1200);
    expect(await age("connectors_deliver")).toBeLessThan(1260);
    expect(await age("messages")).toBe(0);
  });

  it("say nothing of a database that is dropped while they are read", async () => {
    const dropped = await freshDatabase();
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      // What the session sees from here on still has the database.
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await client.query("SELECT count(*) FROM pg_database");
      await dropped.drop();
      const sizes = [...(await figures("server", client)).keys()].filter((figure) =>
        figure.startsWith("database_size_bytes"),
      );
      expect(sizes).toContain(`database_size_bytes{database="${database.name}"}`);
      expect(sizes).not.toContain(`database_size_bytes{database="${dropped.name}"}`);
    } finally {
      await client.end();
    }
  });

  it("time a transaction of a client, and not the dump of the nightly backup", async () => {
    const longest = async () => (await figures("server")).get("longest_transaction_seconds") ?? -1;
    const session = async (applicationName: string) => {
      const client = new pg.Client({
        connectionString: database.url,
        application_name: applicationName,
      });
      await client.connect();
      const sleeping = client.query("SELECT pg_sleep(4)").finally(() => client.end());
      // Running for two seconds, seen from another session.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return sleeping;
    };
    const dump = session("pg_dump");
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    expect(await longest()).toBe(0);
    await dump;
    const report = session("psql");
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    expect(await longest()).toBeGreaterThanOrEqual(1);
    await report;
  }, 30_000);
});
