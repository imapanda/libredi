import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * An endpoint of kind `as2` could be created before there was a gateway. The migration that brings AS2
 * stops when two in use have the same two identifiers, and scripts/upgrade-checks/as2-endpoints.sql
 * names them before the upgrade: both are tried here on the schema before it.
 */

const CHECK = fileURLToPath(
  new URL("../../../scripts/upgrade-checks/as2-endpoints.sql", import.meta.url),
);

describe.skipIf(TEST_DATABASE_URL === "")("the as2 endpoints from before the gateway", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  let before: string;

  beforeAll(async () => {
    database = await freshDatabase();
    before = await mkdtemp(join(tmpdir(), "libredi-before-as2-"));
    const names = (await readdir(MIGRATIONS)).filter((name) => name.endsWith(".sql")).sort();
    const as2 = names.findIndex((name) => name.endsWith("_as2.sql"));
    expect(as2).toBeGreaterThan(0);
    for (const name of names.slice(0, as2)) await cp(join(MIGRATIONS, name), join(before, name));
    await migrate({ connection: database.url, directory: before });
    pool = new pg.Pool({ connectionString: database.url, max: 2 });
    await pool.query(
      "INSERT INTO api.environments (key, name) VALUES ('test', 'Test'), ('production', 'Production')",
    );
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
    await rm(before, { recursive: true, force: true });
  });

  const endpoint = (environment: string, name: string, settings: object, enabled = true) =>
    pool.query(
      `INSERT INTO api.endpoints (environment_id, name, kind, settings, enabled)
        SELECT e.id, $2, 'as2', $3::jsonb, $4 FROM api.environments e WHERE e.key = $1`,
      [environment, name, JSON.stringify(settings), enabled],
    );
  /** As scripts/check-upgrade.sh runs it: in a transaction that may not write. */
  const check = async () => {
    const sql = await readFile(CHECK, "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const { rows } = await client.query<Record<string, string>>(sql);
      await client.query("ROLLBACK");
      return rows.map((row) => `${row["environment"]}: ${row["problem"]}`);
    } finally {
      client.release();
    }
  };

  it("are named while two have the same pair, either way round, then let the upgrade go on", async () => {
    await endpoint("production", "acme", { as2From: "LIBREDI", as2To: "ACME" });
    await endpoint("test", "acme-off", { as2From: "LIBREDI", as2To: "ACME" }, false);
    await endpoint("test", "beta", { as2From: "LIBREDI-TEST", as2To: "ACME" });
    await endpoint("test", "half", { as2To: "ACME" });
    await endpoint("test", "half-too", { as2To: "ACME" });
    expect(await check()).toEqual([]);

    await endpoint("test", "reversed", { as2From: "ACME", as2To: "LIBREDI" });
    const named = await check();
    expect(named).toHaveLength(2);
    expect(named[0]).toMatch(/^production: .*"acme" .* ACME and LIBREDI/);
    expect(named[1]).toMatch(/^test: .*"reversed" /);
    await expect(migrate({ connection: database.url })).rejects.toThrow(
      /acme \(production, id \d+\), reversed \(test, id \d+\)/,
    );
    const { rows } = await pool.query("SELECT to_regclass('api.as2_certificates') AS made");
    expect(rows[0]?.made).toBeNull(); // nothing of it stays

    await pool.query("UPDATE api.endpoints SET enabled = false WHERE name = 'reversed'");
    expect(await check()).toEqual([]);
    await migrate({ connection: database.url });
    await expect(
      pool.query("UPDATE api.endpoints SET enabled = true WHERE name = 'reversed'"),
    ).rejects.toMatchObject({ constraint: "as2_endpoints_one_pair" });
  });
});
