#!/usr/bin/env node
/*
 * Lints the migrations of this package and, when files are given, each of them as the next
 * migration, so that one can be checked under any name before it has its number:
 *
 *   pnpm --filter @libredi/db lint:migrations
 *   pnpm --filter @libredi/db lint:migrations "$PWD/add_index.sql"
 */
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { type Migration, readMigrations } from "../migrate.ts";
import { describeFinding, lintMigrations } from "./rules.ts";

const migrations: Migration[] = await readMigrations();
for (const path of process.argv.slice(2).filter((argument) => argument !== "--")) {
  migrations.push({
    version: (migrations.at(-1)?.version ?? 0) + 1,
    name: basename(path, ".sql").replace(/^[0-9]{4}_/, ""),
    sql: await readFile(path, "utf8"),
    checksum: "",
  });
}
const refused = (await lintMigrations(migrations)).filter((f) => f.allowed === undefined);
for (const finding of refused) process.stderr.write(`${describeFinding(finding)}\n`);
process.stdout.write(`${migrations.length} migrations, ${refused.length} to fix\n`);
process.exitCode = refused.length === 0 ? 0 : 1;
