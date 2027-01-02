import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

/*
 * The migration runner. Migrations are plain SQL files, `NNNN_name.sql`, applied in the order of
 * their number, each in its own transaction, and recorded with the SHA-256 of their text.
 *
 * Several replicas may start at once: the runner holds a PostgreSQL advisory lock while it works,
 * so one applies what is missing and the others wait, then find nothing left to do. A migration
 * that fails rolls back whole, and the runner stops there.
 */

/** The folder of the migrations of this package. */
export const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));

/** The advisory lock of the runner. Advisory locks are per database: each database has its own. */
export const MIGRATION_LOCK = 4_726_190_352_001n;

/**
 * How long a statement of a migration waits for a lock, in milliseconds, unless the migration sets
 * its own limit. Every query of a table waits behind a migration that waits for its strong lock:
 * it gives up instead, and changes nothing.
 */
export const MIGRATION_LOCK_TIMEOUT_MS = 5_000;

const FILE = /^([0-9]{4})_([a-z0-9_]+)\.sql$/;

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  /** The SHA-256 of the text, in hexadecimal. */
  readonly checksum: string;
}

export interface MigrateOptions {
  /** A connection string, or the settings of node-postgres. */
  readonly connection: string | pg.ClientConfig;
  /** Default: the migrations of this package. */
  readonly directory?: string;
  /** How long to wait for another runner, in milliseconds. Default 5 minutes. */
  readonly lockTimeoutMs?: number;
  /** Told of each migration as it is applied. */
  readonly onApplied?: (migration: Migration, durationMs: number) => void;
}

export interface MigrateResult {
  /** The versions applied by this call, in order. */
  readonly applied: readonly number[];
  /** Versions recorded in the database that this code does not have: a newer release ran. */
  readonly unknown: readonly number[];
}

/** A migration that cannot be applied, or a database that does not match the migrations. */
export class MigrationError extends Error {
  override readonly name = "MigrationError";
}

/** The migrations of a folder, in order. Files that do not follow `NNNN_name.sql` are refused. */
export async function readMigrations(directory = MIGRATIONS): Promise<Migration[]> {
  const migrations: Migration[] = [];
  for (const file of (await readdir(directory)).sort()) {
    if (!file.endsWith(".sql")) continue;
    const match = FILE.exec(file);
    if (match === null) {
      throw new MigrationError(`${file} is not named NNNN_name.sql`);
    }
    const sql = await readFile(`${directory}/${file}`, "utf8");
    const version = Number(match[1]);
    if (migrations.some((m) => m.version === version)) {
      throw new MigrationError(`two migrations have the number ${match[1]}`);
    }
    migrations.push({
      version,
      name: match[2] as string,
      sql,
      checksum: createHash("sha256").update(sql).digest("hex"),
    });
  }
  return migrations;
}

/**
 * Applies the migrations the database does not have yet. Safe to call from every replica at
 * startup, and from a command: concurrent calls apply each migration once. Refuses to go on when
 * a migration already applied has changed since, or when the database has a gap.
 */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const migrations = await readMigrations(options.directory);
  const client = new pg.Client(options.connection);
  await client.connect();
  try {
    // The wait for the lock is bounded; a session lock outlives the transactions below.
    await client.query(`SET lock_timeout = ${Math.trunc(options.lockTimeoutMs ?? 300_000)}`);
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK.toString()]);
    await client.query("RESET lock_timeout");
    try {
      return await applyMissing(client, migrations, options);
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK.toString()]);
    }
  } finally {
    await client.end();
  }
}

async function applyMissing(
  client: pg.Client,
  migrations: readonly Migration[],
  options: MigrateOptions,
): Promise<MigrateResult> {
  await client.query(`
    CREATE SCHEMA IF NOT EXISTS libredi_migrations;
    CREATE TABLE IF NOT EXISTS libredi_migrations.applied (
      version integer PRIMARY KEY,
      name text NOT NULL,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(),
      applied_by text NOT NULL DEFAULT current_user,
      duration_ms integer NOT NULL
    )`);
  const { rows } = await client.query<{ version: number; name: string; checksum: string }>(
    "SELECT version, name, checksum FROM libredi_migrations.applied ORDER BY version",
  );
  const done = new Map(rows.map((row) => [row.version, row]));
  for (const migration of migrations) {
    const recorded = done.get(migration.version);
    if (recorded !== undefined && recorded.checksum !== migration.checksum) {
      throw new MigrationError(
        `migration ${migration.version} (${migration.name}) was applied, then changed: add a new migration instead of editing one`,
      );
    }
  }
  const known = new Set(migrations.map((m) => m.version));
  const unknown = rows.map((row) => row.version).filter((version) => !known.has(version));
  const latest = rows.at(-1)?.version ?? 0;
  const applied: number[] = [];
  for (const migration of migrations) {
    if (done.has(migration.version)) continue;
    if (migration.version < latest) {
      throw new MigrationError(
        `migration ${migration.version} (${migration.name}) is older than ${latest}, already applied: renumber it after it`,
      );
    }
    const started = performance.now();
    await client.query("BEGIN");
    try {
      // The roles that a migration creates are for the runner to act as (SET ROLE libredi_owner). A
      // superuser may always; an owner with CREATEROLE only, as managed servers give, is granted
      // that on the roles it creates when it asks for it.
      await client.query("SET LOCAL createrole_self_grant = 'set, inherit'");
      await client.query(`SET LOCAL lock_timeout = ${MIGRATION_LOCK_TIMEOUT_MS}`);
      await client.query(migration.sql);
      // A migration may act as another role (SET LOCAL ROLE libredi_owner) or change a setting:
      // record it as the runner, and start the next one from the defaults. (A migration must not
      // COMMIT itself: it would end the transaction the runner records it in.)
      await client.query("RESET ROLE");
      await client.query("RESET ALL");
      const durationMs = Math.round(performance.now() - started);
      await client.query(
        "INSERT INTO libredi_migrations.applied (version, name, checksum, duration_ms) VALUES ($1, $2, $3, $4)",
        [migration.version, migration.name, migration.checksum, durationMs],
      );
      await client.query("COMMIT");
      applied.push(migration.version);
      options.onApplied?.(migration, durationMs);
    } catch (error) {
      await client.query("ROLLBACK");
      const reason = error instanceof Error ? error.message : String(error);
      throw new MigrationError(
        `migration ${migration.version} (${migration.name}) failed: ${reason}`,
        {
          cause: error,
        },
      );
    }
  }
  return { applied, unknown };
}
