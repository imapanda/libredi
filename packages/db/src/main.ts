#!/usr/bin/env node
/*
 * Applies the migrations to the database of LIBREDI_DATABASE_URL, as a role that may create
 * schemas and roles (the owner of the database), creates the environments `test` and
 * `production` when they are missing (src/environments.ts), then gives each service whose
 * password is set its login role (src/logins.ts): LIBREDI_API_DB_PASSWORD,
 * LIBREDI_WORKER_DB_PASSWORD, LIBREDI_CONNECTORS_DB_PASSWORD. An autoscaler gets one too when
 * LIBREDI_AUTOSCALER_DB_PASSWORD is set (src/autoscaler.ts).
 *
 *   LIBREDI_DATABASE_URL=postgres://libredi:...@localhost:5432/libredi pnpm --filter @libredi/db migrate
 *
 * compose.yaml runs it as its `migrate` service, from the image of the api, before the services.
 */
import { AUTOSCALER_ROLE, autoscalerPasswordFromEnv, ensureAutoscaler } from "./autoscaler.ts";
import { ensureEnvironments } from "./environments.ts";
import { ensureLogins, LoginError, loginsFromEnv } from "./logins.ts";
import { MigrationError, migrate } from "./migrate.ts";

const url = process.env["LIBREDI_DATABASE_URL"];
if (url === undefined || url === "") {
  process.stderr.write("libredi-migrate: set LIBREDI_DATABASE_URL to the database to migrate\n");
  process.exit(2);
}
let logins: ReturnType<typeof loginsFromEnv>;
let autoscaler: string | undefined;
try {
  logins = loginsFromEnv(process.env);
  autoscaler = autoscalerPasswordFromEnv(process.env);
} catch (error) {
  process.stderr.write(
    `libredi-migrate: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(2);
}
try {
  const result = await migrate({
    connection: url,
    onApplied: (migration, ms) =>
      process.stdout.write(`applied ${migration.version} ${migration.name} (${ms} ms)\n`),
  });
  if (result.applied.length === 0) process.stdout.write("nothing to apply\n");
  if (result.unknown.length > 0) {
    process.stdout.write(
      `the database also has ${result.unknown.join(", ")}, from a newer release\n`,
    );
  }
  const environments = await ensureEnvironments(url);
  for (const key of environments.created) process.stdout.write(`environment ${key} created\n`);
  for (const key of environments.markedProduction) {
    process.stdout.write(`environment ${key} marked as production, as the api treats it\n`);
  }
  await ensureLogins(url, logins);
  for (const login of logins) process.stdout.write(`login role ${login.role} ready\n`);
  if (autoscaler !== undefined) {
    await ensureAutoscaler(url, autoscaler);
    process.stdout.write(`login role ${AUTOSCALER_ROLE} ready\n`);
  }
} catch (error) {
  process.stderr.write(
    `libredi-migrate: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = error instanceof MigrationError || error instanceof LoginError ? 1 : 3;
}
