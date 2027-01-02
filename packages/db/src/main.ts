#!/usr/bin/env node
/*
 * Applies the migrations to the database of LIBREDI_DATABASE_URL, all or none, as a role that may
 * create schemas and roles (the owner of the database), creates the environments `test` and
 * `production` when they are missing (src/environments.ts), then gives each service whose
 * password is set its login role (src/logins.ts): LIBREDI_API_DB_PASSWORD,
 * LIBREDI_WORKER_DB_PASSWORD, LIBREDI_CONNECTORS_DB_PASSWORD. An autoscaler gets one too when
 * LIBREDI_AUTOSCALER_DB_PASSWORD is set (src/autoscaler.ts).
 *
 *   LIBREDI_DATABASE_URL=postgres://libredi:...@localhost:5432/libredi pnpm --filter @libredi/db migrate
 *
 * With --plan, it changes nothing: it says what it would apply, and how long that would hold the
 * large tables. Over LIBREDI_MIGRATE_MAX_WAIT_SECONDS (60 by default), it refuses to start.
 *
 * compose.yaml runs it as its `migrate` service, from the image of the api, before the services.
 * Exits with 1 when it cannot go on, 2 when its settings are wrong, 3 when the database failed.
 */
import { AUTOSCALER_ROLE, autoscalerPasswordFromEnv, ensureAutoscaler } from "./autoscaler.ts";
import { ensureEnvironments } from "./environments.ts";
import { ensureLogins, LoginError, loginsFromEnv } from "./logins.ts";
import { MAX_WAIT_SECONDS, MigrationError, migrate, planMigrations } from "./migrate.ts";
import { describeWait } from "./migration-cost.ts";

const say = (line: string) => process.stdout.write(`${line}\n`);
/** What went wrong: a host with several addresses gives one error for each, and none of its own. */
const reasonOf = (error: unknown): string =>
  error instanceof AggregateError
    ? error.errors.map(reasonOf).join("; ")
    : error instanceof Error
      ? error.message
      : String(error);

const url = process.env["LIBREDI_DATABASE_URL"];
if (url === undefined || url === "") {
  process.stderr.write("libredi-migrate: set LIBREDI_DATABASE_URL to the database to migrate\n");
  process.exit(2);
}

/** A whole number of seconds; empty, as Compose passes what is not set, is the default. */
function maxWaitFromEnv(): number {
  const text = process.env["LIBREDI_MIGRATE_MAX_WAIT_SECONDS"] ?? "";
  if (text === "") return MAX_WAIT_SECONDS;
  if (/^[0-9]{1,6}$/.test(text)) return Number(text);
  throw new Error(`LIBREDI_MIGRATE_MAX_WAIT_SECONDS takes a number of seconds, not "${text}"`);
}

/** What the migrations would do, one line each. */
async function printPlan(connection: string, maxWaitSeconds: number): Promise<void> {
  const { current, missing, unknown, waits } = await planMigrations({ connection });
  say(`the database is at migration ${current}, ${missing.length} to apply`);
  for (const migration of missing) say(`to apply: ${migration.version} ${migration.name}`);
  if (unknown.length > 0) say(`the database also has ${unknown.join(", ")}, from a newer release`);
  for (const wait of waits) say(`holds a large table: ${describeWait(wait)}`);
  const seconds = Math.ceil(waits.reduce((sum, wait) => sum + wait.seconds, 0));
  if (seconds > maxWaitSeconds) {
    throw new MigrationError(
      `large tables would be held for about ${seconds} s, and ${maxWaitSeconds} s are allowed: set LIBREDI_MIGRATE_MAX_WAIT_SECONDS=${seconds} to accept it`,
    );
  }
}

let logins: ReturnType<typeof loginsFromEnv>;
let autoscaler: string | undefined;
let maxWaitSeconds: number;
const isPlan = process.argv.includes("--plan");
/** Said after an error that came once the upgrade was committed. */
let isMigrated = false;
try {
  logins = loginsFromEnv(process.env);
  autoscaler = autoscalerPasswordFromEnv(process.env);
  maxWaitSeconds = maxWaitFromEnv();
} catch (error) {
  process.stderr.write(`libredi-migrate: ${reasonOf(error)}\n`);
  process.exit(2);
}
try {
  if (isPlan) {
    await printPlan(url, maxWaitSeconds);
  } else {
    const result = await migrate({
      connection: url,
      maxWaitSeconds,
      onStarted: (migration) => say(`applying ${migration.version} ${migration.name}`),
      onApplied: (migration, ms) =>
        say(`applied ${migration.version} ${migration.name} (${ms} ms)`),
      onRetry: (reason, waitMs) => say(`${reason}. Trying again in ${waitMs / 1000} s`),
    });
    isMigrated = true;
    if (result.applied.length === 0) say("nothing to apply");
    if (result.closed === true) say("the database was open to every role of its server: closed");
    const environments = await ensureEnvironments(url);
    for (const key of environments.created) say(`environment ${key} created`);
    for (const key of environments.markedProduction) {
      say(`environment ${key} marked as production, as the api treats it`);
    }
    const { connections, unlimited } = await ensureLogins(url, logins);
    for (const login of logins) say(`login role ${login.role} ready`);
    for (const [role, most] of Object.entries(connections)) {
      say(`role ${role} may open ${most} connections`);
    }
    if (unlimited !== undefined) {
      say(
        `role ${unlimited} left as it is: this role may not change it. Give it a limit by hand (docs/operations.md#connections)`,
      );
    }
    if (autoscaler !== undefined) {
      await ensureAutoscaler(url, autoscaler);
      say(`login role ${AUTOSCALER_ROLE} ready`);
    }
  }
} catch (error) {
  const after = isMigrated ? " (the migrations are applied: run this again for the rest)" : "";
  process.stderr.write(`libredi-migrate: ${reasonOf(error)}${after}\n`);
  process.exitCode = error instanceof MigrationError || error instanceof LoginError ? 1 : 3;
}
