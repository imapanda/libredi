import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIRST_RELEASE } from "./lint/tables.ts";
import { MIGRATIONS, migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase, withClient } from "./testing.ts";

const CHECKS = fileURLToPath(new URL("../../../scripts/upgrade-checks/", import.meta.url));

/** Values with the shape of each format: the check reads the format only. */
const LSEC1 = `lsec1.k1.${"A".repeat(80)}.${"B".repeat(40)}`;
const LSEC2 = `lsec2.k1.${"A".repeat(43)}.${"B".repeat(40)}`;
const ACTION =
  "if the connectors use it, give them its value in a file (docs/upgrades.md); then remove the stored one";

describe.skipIf(TEST_DATABASE_URL === "")("the pre-upgrade checks, on 1.0.0-rc.1", () => {
  let database: TestDatabase;
  let rc1: string;
  beforeAll(async () => {
    database = await freshDatabase();
    rc1 = await mkdtemp(join(tmpdir(), "libredi-rc1-"));
    for (const name of await readdir(MIGRATIONS)) {
      if (Number(name.slice(0, 4)) <= FIRST_RELEASE)
        await cp(join(MIGRATIONS, name), join(rc1, name));
    }
    await migrate({ connection: database.url, directory: rc1 });
  }, 60_000);
  afterAll(async () => {
    await database?.drop();
    if (rc1 !== undefined) await rm(rc1, { recursive: true, force: true });
  });

  const run = (sql: string) => withClient(database.url, (client) => client.query(sql));
  const store = (environment: string, field: string, sealed: string) =>
    run(`SELECT api.put_endpoint_secret(ep.id, '${field}', '${sealed}') FROM api.endpoints ep
      JOIN api.environments e ON e.id = ep.environment_id WHERE e.key = '${environment}'`);
  /** What a check answers to scripts/check-upgrade.sh: in a transaction that may not write. */
  const answer = async (name: string) => {
    const sql = await readFile(join(CHECKS, name), "utf8");
    return withClient(database.url, async (client) => {
      await client.query("BEGIN READ ONLY");
      const result = await client.query<Record<string, string>>(sql);
      await client.query("ROLLBACK");
      return { sql, result };
    });
  };
  const check = async () =>
    (await answer("secrets.sql")).result.rows.map((row) =>
      Object.values(row).map((text) => text.replace(/\d+\)$/, "n)")),
    );

  // A check that fails there stops every upgrade from that version, whatever its data. (Before the
  // other test, which adds some.)
  it("all run on its schema, read only, with the title and the columns that the script shows", async () => {
    const names = (await readdir(CHECKS)).filter((name) => name.endsWith(".sql"));
    expect(names).toContain("secrets.sql");
    for (const name of names) {
      const { sql, result } = await answer(name);
      expect(sql, name).toMatch(/^-- Title: \S/m);
      const columns = /^-- Columns: (.+)\.$/m.exec(sql)?.[1]?.split(" | ");
      expect(columns, name).toHaveLength(result.fields.length);
      expect(result.rows, name).toEqual([]);
    }
  });

  it("list its stored secrets, before the upgrade and after it, until they are replaced (#790)", async () => {
    await run(`
      INSERT INTO api.environments (key, name) VALUES ('test', 'Test'), ('production', 'Production');
      INSERT INTO api.endpoints (environment_id, name, kind)
        SELECT id, 'partner-out', 'sftp-remote' FROM api.environments ORDER BY key;`);
    expect(await check()).toEqual([]);
    await store("production", "password", LSEC1);
    await store("production", "privateKey", LSEC1);
    await store("test", "password", LSEC1);
    const listed = [
      ["production", "partner-out (id n)", "password", ACTION],
      ["production", "partner-out (id n)", "privateKey", ACTION],
      ["test", "partner-out (id n)", "password", ACTION],
    ];
    expect(await check()).toEqual(listed);

    await migrate({ connection: database.url });
    expect(await check()).toEqual(listed);
    // Stored again, sealed as the new version does; removed.
    await store("production", "password", LSEC2);
    await run("DELETE FROM api.endpoint_secrets WHERE field = 'privateKey'");
    expect(await check()).toEqual([listed[2]]);
  });
});
