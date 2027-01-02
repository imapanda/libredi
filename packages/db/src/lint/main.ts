#!/usr/bin/env node
/*
 * Lints the migrations of this package and, when files are given, those files after them, in the
 * order given, so that a migration can be checked under any name before it has its number:
 *
 *   pnpm --filter @libredi/db lint:migrations
 *   pnpm --filter @libredi/db lint:migrations path/to/add_index.sql
 *
 * Exits with 1 when something is to fix, 2 when a file cannot be read.
 */
import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { MIGRATIONS, type Migration, readMigrations } from "../migrate.ts";
import { lintMigrations } from "./lint.ts";
import { describeFinding } from "./rules.ts";

const migrations: Migration[] = await readMigrations();
for (const argument of process.argv.slice(2).filter((word) => word !== "--")) {
  // pnpm runs this in the folder of the package, and says where it was called from.
  const path = resolve(process.env["INIT_CWD"] ?? "", argument);
  // One of the package is linted with the others, under its own number.
  if (dirname(path) === resolve(MIGRATIONS)) continue;
  try {
    migrations.push({
      version: (migrations.at(-1)?.version ?? 0) + 1,
      name: basename(path, ".sql").replace(/^[0-9]{4}_/, ""),
      sql: await readFile(path, "utf8"),
      checksum: "",
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`lint:migrations [file.sql ...]: ${reason}\n`);
    process.exit(2);
  }
}
const refused = (await lintMigrations(migrations)).filter((f) => f.allowed === undefined);
for (const finding of refused) process.stderr.write(`${describeFinding(finding)}\n`);
process.stdout.write(`${migrations.length} migrations, ${refused.length} to fix\n`);
process.exitCode = refused.length === 0 ? 0 : 1;
