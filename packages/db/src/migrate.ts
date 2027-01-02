import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { closeDatabase } from "./access.ts";
import { SERVICE_LOGINS } from "./logins.ts";
import { describeWait, estimateWait, type Wait } from "./migration-cost.ts";

/*
 * The migration runner. Migrations are plain SQL files, `NNNN_name.sql`, applied in the order of
 * their number and recorded with the SHA-256 of their text.
 *
 * An upgrade is applied whole or not at all: the migrations that are missing run in one
 * transaction, with their records. Whatever stops it (an error in the last of them, a runner
 * killed, PostgreSQL restarted), the database is as it was before, and the version that ran on it
 * can start again.
 *
 * Several replicas may start at once: the runner holds a PostgreSQL advisory lock while it works,
 * so one applies what is missing and the others wait, then find nothing left to do.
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

/** How often an upgrade that met another session is tried again from its start, by default. */
const ATTEMPTS = 5;

/** The errors of a lock that another session holds: waiting for it too long, or a deadlock. */
const LOCKED: ReadonlySet<string> = new Set(["55P03", "40P01"]);

/**
 * How long an upgrade may hold the large tables, in seconds, before the runner asks first: what an
 * operator takes for a restart.
 */
export const MAX_WAIT_SECONDS = 60;

/**
 * The settings of the runner's session, which a migration may change for itself only. PostgreSQL
 * stops the work of a runner that is gone: within 2 seconds when its connection is closed, and
 * after a minute without a statement when nothing says so (a machine that froze).
 */
const SESSION = [
  `lock_timeout=${MIGRATION_LOCK_TIMEOUT_MS}`,
  "client_connection_check_interval=2000",
  "idle_in_transaction_session_timeout=60000",
]
  .map((setting) => `-c ${setting}`)
  .join(" ");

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
  /** How many times to try an upgrade that meets a lock, or a service that runs. Default 5. */
  readonly attempts?: number;
  /** The time the missing migrations may hold large tables, in seconds. Default 60. */
  readonly maxWaitSeconds?: number;
  /** Told of each migration as it starts, in a transaction that may still be undone. */
  readonly onStarted?: (migration: Migration) => void;
  /** Told of each migration once the upgrade is committed. */
  readonly onApplied?: (migration: Migration, durationMs: number) => void;
  /** Told why an upgrade is tried again. */
  readonly onRetry?: (reason: string, waitMs: number) => void;
}

export interface MigrateResult {
  /** The versions applied by this call, in order. */
  readonly applied: readonly number[];
  /** True when other roles could connect to a database that was in use, as a restored one. */
  readonly closed?: true;
}

export interface MigrationPlan {
  /** The last version applied, 0 for an empty database. */
  readonly current: number;
  readonly missing: readonly Migration[];
  /** Versions recorded in the database that this code does not have: a newer release ran. */
  readonly unknown: readonly number[];
  /** What the missing migrations hold while they read or write it whole, and for how long. */
  readonly waits: readonly Wait[];
}

/** A migration that cannot be applied, or a database that does not match the migrations. */
export class MigrationError extends Error {
  override readonly name = "MigrationError";
  /** What failed, in a sentence, without what to do about it. */
  readonly summary: string;
  /** Whether another session was in the way, and nothing changed: it may be tried again. */
  readonly isBusy: boolean;

  constructor(
    message: string,
    options?: ErrorOptions & { readonly summary?: string; readonly isBusy?: boolean },
  ) {
    super(message, options);
    this.summary = options?.summary ?? message;
    this.isBusy = options?.isBusy ?? false;
  }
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
 * Applies the migrations the database does not have yet, all or none. Safe to call from every
 * replica at startup, and from a command: concurrent calls apply each migration once. Refuses to
 * go on when a migration already applied has changed since, when the database has a gap or is the
 * one of a newer release, when a service of the version before still runs, or when large tables
 * would be held longer than allowed.
 */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const migrations = await readMigrations(options.directory);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await connected(options, (session) =>
        locked(session, options, () => upgrade(session, migrations, options)),
      );
    } catch (error) {
      // Nothing was changed: the same upgrade can start again once the other session is done.
      const isBusy = error instanceof MigrationError && error.isBusy;
      if (!isBusy || attempt >= (options.attempts ?? ATTEMPTS)) throw error;
      const waitMs = 1_000 * 2 ** (attempt - 1);
      options.onRetry?.(error.summary, waitMs);
      await sleep(waitMs);
    }
  }
}

/** What `migrate` would do. It reads only, and does not wait for another runner. */
export async function planMigrations(options: MigrateOptions): Promise<MigrationPlan> {
  const migrations = await readMigrations(options.directory);
  return connected(options, async ({ client }) => {
    await client.query("SET default_transaction_read_only = on");
    return plan(client, migrations);
  });
}

interface Session {
  readonly client: pg.Client;
  /** What ended the connection, when something did between two statements. */
  lost?: Error;
}

/** Runs `use` on a connection of its own. */
async function connected<T>(
  options: MigrateOptions,
  use: (session: Session) => Promise<T>,
): Promise<T> {
  const { connection } = options;
  const client = new pg.Client({
    options: SESSION,
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
    ...(typeof connection === "string" ? { connectionString: connection } : connection),
  });
  const session: Session = { client };
  // Without a listener, the event of a connection that is lost would end the process.
  client.on("error", (error) => {
    session.lost ??= error;
  });
  try {
    await client.connect();
    return await use(session);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Runs `use` with the lock of the runner, which one session of a database holds at a time. */
async function locked<T>(
  { client }: Session,
  options: MigrateOptions,
  use: () => Promise<T>,
): Promise<T> {
  const timeoutMs = Math.trunc(options.lockTimeoutMs ?? 300_000);
  const lock = [MIGRATION_LOCK.toString()];
  // The wait is bounded; a session lock outlives the transaction of the upgrade.
  await client.query(`SET lock_timeout = ${timeoutMs}`);
  try {
    await client.query("SELECT pg_advisory_lock($1)", lock);
  } catch (error) {
    if (!LOCKED.has(sqlStateOf(error))) throw error;
    throw new MigrationError(
      `another runner has been migrating this database for more than ${timeoutMs / 1000} s: wait until it is done, then run the migrations again`,
    );
  }
  await client.query("RESET lock_timeout");
  try {
    return await use();
  } finally {
    // A connection that is lost has given the lock back already.
    await client.query("SELECT pg_advisory_unlock($1)", lock).catch(() => undefined);
  }
}

/** Compares the migrations with those the database has. */
async function plan(client: pg.Client, migrations: readonly Migration[]): Promise<MigrationPlan> {
  const { rows: ledger } = await client.query<{ there: boolean }>(
    "SELECT to_regclass('libredi_migrations.applied') IS NOT NULL AS there",
  );
  const { rows } =
    ledger[0]?.there === true
      ? await client.query<{ version: number; name: string; checksum: string }>(
          "SELECT version, name, checksum FROM libredi_migrations.applied ORDER BY version",
        )
      : { rows: [] };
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
  const current = rows.at(-1)?.version ?? 0;
  const missing = migrations.filter((migration) => !done.has(migration.version));
  const late = missing.find((migration) => migration.version < current);
  if (late !== undefined) {
    throw new MigrationError(
      `migration ${late.version} (${late.name}) is older than ${current}, already applied: renumber it after it`,
    );
  }
  return {
    current,
    missing,
    unknown: rows.map((row) => row.version).filter((version) => !known.has(version)),
    waits: await estimateWait(client, missing),
  };
}

async function upgrade(
  session: Session,
  migrations: readonly Migration[],
  options: MigrateOptions,
): Promise<MigrateResult> {
  const { client } = session;
  const { current, missing, unknown, waits } = await plan(client, migrations);
  const unchanged =
    current === 0
      ? "Nothing was changed: the database is still empty."
      : `Nothing was changed: the database is still at migration ${current}, and the version that ran on it can start again.`;
  // What this version does not know may have changed what it relies on.
  if (unknown.length > 0) {
    throw new MigrationError(
      `a newer release has migrated this database (to ${current}, and this version knows up to ${migrations.at(-1)?.version ?? 0}): this version cannot run on it. Start that release again, or restore the backup taken before its upgrade`,
    );
  }
  const services = missing.length === 0 || current === 0 ? [] : await connectedServices(client);
  if (services.length > 0) {
    const summary = `services of the version before are still connected (${services.join(", ")})`;
    throw new MigrationError(
      `${summary}, and may fail on the new schema. ${unchanged} Stop every service (docker compose stop api worker connectors), not these only: one that is idle holds no connection. Then run the migrations again`,
      { summary, isBusy: true },
    );
  }
  const allowed = options.maxWaitSeconds ?? MAX_WAIT_SECONDS;
  const seconds = Math.ceil(waits.reduce((sum, wait) => sum + wait.seconds, 0));
  if (seconds > allowed) {
    throw new MigrationError(
      `the missing migrations hold large tables for about ${seconds} s, and ${allowed} s are allowed: ${waits.map(describeWait).join("; ")}. ${unchanged} Plan a stop of that length, then allow it with LIBREDI_MIGRATE_MAX_WAIT_SECONDS=${seconds}`,
    );
  }

  const durations: [Migration, number][] = [];
  await client.query("BEGIN");
  const transaction = await transactionId(client);
  let committing = false;
  let closed = false;
  let running: Migration | undefined;
  let line = "";
  try {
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
    for (const migration of missing) {
      running = migration;
      options.onStarted?.(migration);
      const started = performance.now();
      // The roles that a migration creates are for the runner to act as (SET ROLE libredi_owner). A
      // superuser may always; an owner with CREATEROLE only, as managed servers give, is granted
      // that on the roles it creates when it asks for it. Not in SESSION, which the options of a
      // connection string replace.
      await client.query("SET LOCAL createrole_self_grant = 'set, inherit'");
      try {
        await client.query(migration.sql);
      } catch (error) {
        line = lineOf(error, migration);
        throw error;
      }
      if ((await transactionId(client)) !== transaction)
        throw new Error("it ended the transaction");
      // A migration may act as another role (SET LOCAL ROLE libredi_owner) or change a setting:
      // record it as the runner, and start the next one from the defaults.
      await client.query("RESET ROLE");
      await client.query("RESET ALL");
      const durationMs = Math.round(performance.now() - started);
      await client.query(
        "INSERT INTO libredi_migrations.applied (version, name, checksum, duration_ms, applied_at) VALUES ($1, $2, $3, $4, clock_timestamp())",
        [migration.version, migration.name, migration.checksum, durationMs],
      );
      durations.push([migration, durationMs]);
    }
    running = undefined;
    closed = await closeDatabase(client);
    committing = true;
    await client.query("COMMIT");
  } catch (error) {
    // Asked before anything else: in a transaction that failed, PostgreSQL refuses the question.
    const ended = await transactionId(client).then(
      (id) => id !== transaction,
      () => false,
    );
    // On a connection that is lost, PostgreSQL has rolled back by itself.
    await client.query("ROLLBACK").catch(() => undefined);
    const reason = (session.lost ?? (error instanceof Error ? error : new Error(String(error))))
      .message;
    if (committing && !isAnswer(error)) {
      throw new MigrationError(
        `the connection failed while the upgrade was being committed (${reason}): all of it is applied, or none. Run the migrations again, they go on from there`,
      );
    }
    const what =
      running === undefined ? "the upgrade" : `migration ${running.version} (${running.name})`;
    if (ended && !committing) {
      throw new MigrationError(
        `${what} has a COMMIT or a ROLLBACK, which ended the transaction of the upgrade (${reason}): part of it may be applied, and it is not recorded. Restore the backup taken before the upgrade`,
      );
    }
    const summary = `${what} failed${line}: ${reason}`;
    throw new MigrationError(
      `${summary}. ${unchanged} Fix the cause, then run the migrations again`,
      { cause: error, summary, isBusy: LOCKED.has(sqlStateOf(error)) },
    );
  }
  for (const [migration, durationMs] of durations) options.onApplied?.(migration, durationMs);
  return {
    applied: durations.map(([migration]) => migration.version),
    // An empty database is always open: 0001 has just closed it.
    ...(closed && current > 0 ? { closed } : {}),
  };
}

/** Whether PostgreSQL answered with an error, which undoes a COMMIT, rather than went away. */
const isAnswer = (error: unknown): boolean =>
  /^(?=.*\d)(?!08|57P)[0-9A-Z]{5}$/.test(sqlStateOf(error));

/**
 * The services with a session on this database now, by their login roles. Those it names do run;
 * one that it does not name may run too, without a connection while it has nothing to do.
 */
async function connectedServices(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ role: string }>(
    "SELECT DISTINCT usename::text AS role FROM pg_stat_activity WHERE datname = current_database()",
  );
  const roles = new Set(rows.map((row) => row.role));
  return Object.entries(SERVICE_LOGINS)
    .filter(([, login]) => roles.has(login.role))
    .map(([service]) => service);
}

async function transactionId(client: pg.Client): Promise<string | undefined> {
  const { rows } = await client.query<{ id: string }>("SELECT pg_current_xact_id()::text AS id");
  return rows[0]?.id;
}

const sqlStateOf = (error: unknown): string => (error as { code?: string } | undefined)?.code ?? "";

/** Where in its file a migration failed, when PostgreSQL says it: a position in characters. */
function lineOf(error: unknown, migration: Migration): string {
  const position = Number((error as { position?: string } | undefined)?.position ?? Number.NaN);
  if (!Number.isInteger(position)) return "";
  return ` at line ${[...migration.sql].slice(0, position).join("").split("\n").length}`;
}
