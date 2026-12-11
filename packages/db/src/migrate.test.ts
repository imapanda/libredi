import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, MigrationError, migrate, readMigrations } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase, withClient } from "./testing.ts";

/**
 * The versions of the package's migrations, in order: written from the folder, so that a pull
 * request that adds a migration does not have to edit this test.
 */
const VERSIONS = (await readMigrations()).map((m) => m.version);
const LAST = VERSIONS.at(-1) ?? 0;
/** The file name of a migration `n` past the last one of the package. */
const after = (n: number, name: string) => `${String(LAST + n).padStart(4, "0")}_${name}.sql`;

describe("readMigrations", () => {
  it("reads the migrations of the package in order, with their checksums", async () => {
    const migrations = await readMigrations();
    // In order from 1, each number once. Numbers are given out ahead to the pull requests that add
    // migrations, so a branch may lack an earlier one for a while.
    const versions = migrations.map((m) => m.version);
    expect(versions[0]).toBe(1);
    expect(versions).toEqual([...new Set(versions)].sort((a, b) => a - b));
    expect(migrations[0]?.name).toBe("roles_and_schemas");
    expect(migrations[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a file that is not named NNNN_name.sql, and two files with one number", async () => {
    const folder = await mkdtemp(join(tmpdir(), "libredi-migrations-"));
    try {
      await writeFile(join(folder, "1_short.sql"), "SELECT 1;");
      await expect(readMigrations(folder)).rejects.toThrow(
        "1_short.sql is not named NNNN_name.sql",
      );
      await rm(join(folder, "1_short.sql"));
      await writeFile(join(folder, "0001_a.sql"), "SELECT 1;");
      await writeFile(join(folder, "0001_b.sql"), "SELECT 1;");
      await expect(readMigrations(folder)).rejects.toThrow("two migrations have the number 0001");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("migrate, on PostgreSQL", () => {
  let database: TestDatabase | undefined;
  let folder: string | undefined;
  afterEach(async () => {
    await database?.drop();
    database = undefined;
    if (folder !== undefined) await rm(folder, { recursive: true, force: true });
    folder = undefined;
  });

  /** A copy of the migrations of the package, to add to or change. */
  const copy = async (): Promise<string> => {
    folder = await mkdtemp(join(tmpdir(), "libredi-migrations-"));
    await cp(MIGRATIONS, folder, { recursive: true });
    return folder;
  };

  it("applies every migration to an empty database, then nothing", async () => {
    database = await freshDatabase();
    const first = await migrate({ connection: database.url });
    expect(first).toEqual({
      applied: VERSIONS,
      unknown: [],
    });
    expect(await migrate({ connection: database.url })).toEqual({ applied: [], unknown: [] });
    const tables = await withClient(database.url, async (client) => {
      const { rows } = await client.query<{ name: string }>(
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'api' ORDER BY 1",
      );
      return rows.map((row) => row.name);
    });
    expect(tables).toEqual([
      "archive_objects",
      "audit_log",
      "deliveries",
      "documents",
      "endpoint_secrets",
      "endpoints",
      "enqueuing_moves",
      "environments",
      "flow_mappings",
      "flows",
      "interchanges",
      "mapping_versions",
      "mappings",
      "message_files",
      "message_states",
      "messages",
      "output_files",
      "outputs",
      "partner_identifiers",
      "partners",
      "reference_counters",
      "state_moves",
      "tokens",
      "transitions",
    ]);
  });

  it("applies each migration once when replicas start at the same moment", {
    timeout: 30_000,
  }, async () => {
    database = await freshDatabase();
    const url = database.url;
    const results = await Promise.all(
      Array.from({ length: 8 }, () => migrate({ connection: url })),
    );
    const applied = results.flatMap((result) => result.applied).sort((a, b) => a - b);
    expect(applied).toEqual(VERSIONS);
    const recorded = await withClient(url, async (client) => {
      const { rows } = await client.query<{ version: number }>(
        "SELECT version FROM libredi_migrations.applied ORDER BY version",
      );
      return rows.map((row) => row.version);
    });
    expect(recorded).toEqual(VERSIONS);
  });

  it("rolls a failing migration back whole, and applies it once it is fixed", async () => {
    database = await freshDatabase();
    const migrations = await copy();
    await writeFile(
      join(migrations, after(1, "broken")),
      "CREATE TABLE worker.half (id int);\nSELECT 1/0;\n",
    );
    await expect(migrate({ connection: database.url, directory: migrations })).rejects.toThrow(
      `migration ${LAST + 1} (broken) failed: division by zero`,
    );
    const left = await withClient(database.url, (client) =>
      client.query("SELECT FROM information_schema.tables WHERE table_name = 'half'"),
    );
    expect(left.rowCount).toBe(0);
    await writeFile(join(migrations, after(1, "broken")), "CREATE TABLE worker.half (id int);\n");
    expect(await migrate({ connection: database.url, directory: migrations })).toEqual({
      applied: [LAST + 1],
      unknown: [],
    });
  });

  it("refuses a migration changed after it was applied, or numbered before the last one", async () => {
    database = await freshDatabase();
    const migrations = await copy();
    await writeFile(join(migrations, after(3, "later")), "SELECT 1;\n");
    await migrate({ connection: database.url, directory: migrations });

    await writeFile(join(migrations, after(3, "later")), "SELECT 2;\n");
    const changed = migrate({ connection: database.url, directory: migrations });
    await expect(changed).rejects.toThrow(MigrationError);
    await expect(changed).rejects.toThrow(
      `migration ${LAST + 3} (later) was applied, then changed`,
    );

    await writeFile(join(migrations, after(3, "later")), "SELECT 1;\n");
    await writeFile(join(migrations, after(2, "forgotten")), "SELECT 1;\n");
    await expect(migrate({ connection: database.url, directory: migrations })).rejects.toThrow(
      `migration ${LAST + 2} (forgotten) is older than ${LAST + 3}, already applied`,
    );
  });

  it("tells of versions this code does not have, applied by a newer release", async () => {
    database = await freshDatabase();
    const migrations = await copy();
    await writeFile(join(migrations, after(4, "newer")), "SELECT 1;\n");
    await migrate({ connection: database.url, directory: migrations });
    expect(await migrate({ connection: database.url })).toEqual({
      applied: [],
      unknown: [LAST + 4],
    });
  });
});
