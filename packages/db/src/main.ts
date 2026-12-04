#!/usr/bin/env node
/*
 * Applies the migrations to the database of LIBREDI_DATABASE_URL, as a role that may create
 * schemas and roles (the owner of the database):
 *
 *   LIBREDI_DATABASE_URL=postgres://libredi:...@localhost:5432/libredi pnpm --filter @libredi/db migrate
 */
import { MigrationError, migrate } from "./migrate.ts";

const url = process.env["LIBREDI_DATABASE_URL"];
if (url === undefined || url === "") {
  process.stderr.write("libredi-migrate: set LIBREDI_DATABASE_URL to the database to migrate\n");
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
} catch (error) {
  process.stderr.write(
    `libredi-migrate: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = error instanceof MigrationError ? 1 : 3;
}
