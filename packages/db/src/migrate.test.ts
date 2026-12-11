import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, MigrationError, migrate, readMigrations } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase, withClient } from "./testing.ts";

describe("readMigrations", () => {
  it("reads the migrations of the package in order, with their checksums", async () => {
    const migrations = await readMigrations();
    expect(migrations.map((m) => m.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 19,
    ]);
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

/** The versions of the package's migrations, and the numbers after the last, for new ones. */
const ALL = (await readMigrations()).map((m) => m.version);
const after = (n: number) => (ALL.at(-1) ?? 0) + n;
const file = (n: number, name: string) => `${String(after(n)).padStart(4, "0")}_${name}.sql`;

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
    expect(first).toEqual({ applied: ALL, unknown: [] });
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
    expect(applied).toEqual(ALL);
    const recorded = await withClient(url, async (client) => {
      const { rows } = await client.query<{ version: number }>(
        "SELECT version FROM libredi_migrations.applied ORDER BY version",
      );
      return rows.map((row) => row.version);
    });
    expect(recorded).toEqual(ALL);
  });

  it("rolls a failing migration back whole, and applies it once it is fixed", async () => {
    database = await freshDatabase();
    const migrations = await copy();
    await writeFile(
      join(migrations, file(1, "broken")),
      "CREATE TABLE worker.half (id int);\nSELECT 1/0;\n",
    );
    await expect(migrate({ connection: database.url, directory: migrations })).rejects.toThrow(
      `migration ${after(1)} (broken) failed: division by zero`,
    );
    const left = await withClient(database.url, (client) =>
      client.query("SELECT FROM information_schema.tables WHERE table_name = 'half'"),
    );
    expect(left.rowCount).toBe(0);
    await writeFile(join(migrations, file(1, "broken")), "CREATE TABLE worker.half (id int);\n");
    expect(await migrate({ connection: database.url, directory: migrations })).toEqual({
      applied: [after(1)],
      unknown: [],
    });
  });

  it("refuses a migration changed after it was applied, or numbered before the last one", async () => {
    database = await freshDatabase();
    const migrations = await copy();
    await writeFile(join(migrations, file(2, "later")), "SELECT 1;\n");
    await migrate({ connection: database.url, directory: migrations });

    await writeFile(join(migrations, file(2, "later")), "SELECT 2;\n");
    const changed = migrate({ connection: database.url, directory: migrations });
    await expect(changed).rejects.toThrow(MigrationError);
    await expect(changed).rejects.toThrow(
      `migration ${after(2)} (later) was applied, then changed`,
    );

    await writeFile(join(migrations, file(2, "later")), "SELECT 1;\n");
    await writeFile(join(migrations, file(1, "forgotten")), "SELECT 1;\n");
    await expect(migrate({ connection: database.url, directory: migrations })).rejects.toThrow(
      `migration ${after(1)} (forgotten) is older than ${after(2)}, already applied`,
    );
  });

  it("tells of versions this code does not have, applied by a newer release", async () => {
    database = await freshDatabase();
    const migrations = await copy();
    await writeFile(join(migrations, file(1, "newer")), "SELECT 1;\n");
    await migrate({ connection: database.url, directory: migrations });
    expect(await migrate({ connection: database.url })).toEqual({
      applied: [],
      unknown: [after(1)],
    });
  });
});
