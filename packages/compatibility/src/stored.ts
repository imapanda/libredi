import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "@libredi/db";
import { freshDatabase, type TestDatabase, withClient } from "@libredi/db/testing";
import { baseline } from "./baseline.ts";

/*
 * What the last release stored (generated/data.sql and archive.json, written by capture-data.ts), in
 * a PostgreSQL database and a folder of their own, for the tests of the services that read it. They
 * need LIBREDI_TEST_DATABASE_URL (scripts/test-database.sh sets it).
 */

const MIGRATIONS = fileURLToPath(new URL("../../db/migrations/", import.meta.url));

export interface StoredRelease {
  readonly database: TestDatabase;
  /** A folder of the run, to write in. */
  readonly work: string;
  /** The folder of the archive. */
  readonly archive: string;
  remove(): Promise<void>;
}

/**
 * The database and the archive of the last release, upgraded to this version by its migrations.
 * `before` runs on the data as the release left it.
 */
export async function restoreRelease(
  before: (url: string) => Promise<void> = async () => {},
): Promise<StoredRelease> {
  const work = await mkdtemp(join(tmpdir(), "libredi-stored-"));
  let database: TestDatabase | undefined;
  const remove = async () => {
    await database?.drop();
    await rm(work, { recursive: true, force: true });
  };
  try {
    database = await freshDatabase();
    const connection = database.url;

    // The schema of the release, and its rows instead of those that its migrations wrote.
    const directory = join(work, "migrations");
    await mkdir(directory);
    for (const file of await readdir(MIGRATIONS)) {
      if (Number.parseInt(file, 10) > baseline.lastMigration) continue;
      await copyFile(join(MIGRATIONS, file), join(directory, file));
    }
    await migrate({ connection, directory });
    const rows = await readFile(new URL("generated/data.sql", import.meta.url), "utf8");
    await withClient(connection, async (client) => {
      const { rows: tables } = await client.query<{ name: string }>(
        "SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname IN ('api', 'worker', 'connectors')",
      );
      await client.query("BEGIN");
      // The rows come in any order, and as they were: no foreign key nor trigger looks at them.
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(`TRUNCATE ${tables.map(({ name }) => name).join(", ")}`);
      await client.query(rows);
      await client.query("COMMIT");
    });
    await before(connection);
    await migrate({ connection });

    const archive = join(work, "archive");
    const files = JSON.parse(
      await readFile(new URL("generated/archive.json", import.meta.url), "utf8"),
    ) as Record<string, string>;
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(archive, path)), { recursive: true });
      await writeFile(join(archive, path), Buffer.from(text, "latin1"));
    }
    return { database, work, archive, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}
