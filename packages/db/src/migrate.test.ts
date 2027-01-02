import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, MigrationError, migrate, planMigrations, readMigrations } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase, withClient } from "./testing.ts";

/** The versions of the migrations of the package, and numbers after them for the fixtures. */
const VERSIONS = (await readMigrations()).map((m) => m.version);
const LAST = Math.max(...VERSIONS);
const file = (version: number, name: string) => `${String(version).padStart(4, "0")}_${name}.sql`;

describe("readMigrations", () => {
  it("reads the migrations of the package in order, with their checksums", async () => {
    const migrations = await readMigrations();
    const versions = migrations.map((m) => m.version);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    expect(versions.slice(0, 14)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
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
    expect(first).toEqual({ applied: VERSIONS });
    expect(await migrate({ connection: database.url })).toEqual({ applied: [] });
    const tables = await withClient(database.url, async (client) => {
      const { rows } = await client.query<{ name: string }>(
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'api' ORDER BY 1",
      );
      return rows.map((row) => row.name);
    });
    expect(tables).toEqual([
      "acknowledgements",
      "alert_acknowledgements",
      "alert_settings",
      "alert_tests",
      "archive_objects",
      "as2_certificates",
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
      "messages_in_progress",
      "output_files",
      "outputs",
      "partner_days",
      "partner_identifiers",
      "partners",
      "reference_counters",
      "retention_floors",
      "specifications",
      "state_moves",
      "tokens",
      "transitions",
    ]);
  });

  it.each([
    ["in public", "CREATE EXTENSION pg_trgm"],
    [
      "in the schema the migrations use",
      "CREATE SCHEMA extensions; CREATE EXTENSION pg_trgm SCHEMA extensions",
    ],
  ])(
    "takes the extension an administrator had created, %s",
    async (_, sql) => {
      database = await freshDatabase();
      await withClient(database.url, (client) => client.query(sql));
      await migrate({ connection: database.url });
      const { rows } = await withClient(database.url, (client) =>
        client.query("SELECT pg_get_indexdef('api.messages_file_name'::regclass) AS definition"),
      );
      expect(rows[0]?.definition).toContain("gin_trgm_ops");
    },
    30_000,
  );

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
    await migrate({ connection: database.url, directory: migrations });
    await writeFile(
      join(migrations, file(LAST + 1, "broken")),
      "CREATE TABLE worker.half (id int);\nSELECT 1/0;\n",
    );
    await expect(migrate({ connection: database.url, directory: migrations })).rejects.toThrow(
      `migration ${LAST + 1} (broken) failed: division by zero`,
    );
    const left = await withClient(database.url, (client) =>
      client.query("SELECT FROM information_schema.tables WHERE table_name = 'half'"),
    );
    expect(left.rowCount).toBe(0);
    await writeFile(
      join(migrations, file(LAST + 1, "broken")),
      "CREATE TABLE worker.half (id int);\n",
    );
    expect(await migrate({ connection: database.url, directory: migrations })).toEqual({
      applied: [LAST + 1],
    });
  });

  it("gives up on a lock after 5 seconds, or the migration's own limit, and changes nothing", async () => {
    database = await freshDatabase();
    const migrations = await copy();
    await writeFile(
      join(migrations, file(LAST + 1, "limits")),
      "CREATE TABLE worker.limits AS SELECT current_setting('lock_timeout') AS lock_timeout;\n",
    );
    await migrate({ connection: database.url, directory: migrations });
    await writeFile(
      join(migrations, file(LAST + 2, "waits")),
      `SET LOCAL lock_timeout = '100ms';
        CREATE TABLE worker.before_the_wait (id int);
        ALTER TABLE api.messages ADD COLUMN late int;\n`,
    );
    await withClient(database.url, async (reader) => {
      expect((await reader.query("SELECT lock_timeout FROM worker.limits")).rows).toEqual([
        { lock_timeout: "5s" },
      ]);
      await reader.query("BEGIN; SELECT FROM api.messages");
      await expect(
        migrate({ connection: database?.url ?? "", directory: migrations, attempts: 1 }),
      ).rejects.toThrow(`migration ${LAST + 2} (waits) failed: canceling statement due to lock`);
      await reader.query("COMMIT");
      const left = await reader.query("SELECT to_regclass('worker.before_the_wait') AS made");
      expect(left.rows).toEqual([{ made: null }]);
    });
    expect(await migrate({ connection: database.url, directory: migrations })).toEqual({
      applied: [LAST + 2],
    });
  });

  it("refuses a migration changed after it was applied, or numbered before the last one", async () => {
    database = await freshDatabase();
    const migrations = await copy();
    await writeFile(join(migrations, file(LAST + 3, "later")), "SELECT 1;\n");
    await migrate({ connection: database.url, directory: migrations });

    await writeFile(join(migrations, file(LAST + 3, "later")), "SELECT 2;\n");
    const changed = migrate({ connection: database.url, directory: migrations });
    await expect(changed).rejects.toThrow(MigrationError);
    await expect(changed).rejects.toThrow(
      `migration ${LAST + 3} (later) was applied, then changed`,
    );

    await writeFile(join(migrations, file(LAST + 3, "later")), "SELECT 1;\n");
    await writeFile(join(migrations, file(LAST + 2, "forgotten")), "SELECT 1;\n");
    await expect(migrate({ connection: database.url, directory: migrations })).rejects.toThrow(
      `migration ${LAST + 2} (forgotten) is older than ${LAST + 3}, already applied`,
    );
  });

  it("refuses the database of a newer release, and leaves it as it is", async () => {
    database = await freshDatabase();
    const migrations = await copy();
    await writeFile(join(migrations, file(LAST + 4, "newer")), "SELECT 1;\n");
    await migrate({ connection: database.url, directory: migrations });
    await expect(migrate({ connection: database.url })).rejects.toThrow(
      `a newer release has migrated this database (to ${LAST + 4}, and this version knows up to ${LAST})`,
    );
    expect((await planMigrations({ connection: database.url })).unknown).toEqual([LAST + 4]);
    expect(await migrate({ connection: database.url, directory: migrations })).toEqual({
      applied: [],
    });
  });
});
