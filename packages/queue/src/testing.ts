import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

/*
 * Helpers of the tests: a PostgreSQL in the process (PGlite, PostgreSQL compiled to WebAssembly)
 * with pgmq installed from its SQL file, the one infra/postgres installs: the URL and the checksum
 * are read from its Dockerfile, so that both always agree. The file is downloaded once and kept in
 * node_modules/.cache.
 */

const root = new URL("../../../", import.meta.url);
const cache = fileURLToPath(new URL("node_modules/.cache/libredi-pgmq/", root));

async function pgmqSql(): Promise<string> {
  const dockerfile = await readFile(new URL("infra/postgres/Dockerfile", root), "utf8");
  const pinned = /--checksum=sha256:([0-9a-f]{64})[\s\\]+[\s\S]*?(https:\/\/\S+\/pgmq\.sql)/.exec(
    dockerfile,
  );
  if (pinned === null) throw new Error("infra/postgres/Dockerfile no longer pins pgmq.sql");
  const [, checksum, url] = pinned as unknown as [string, string, string];
  const file = `${cache}${checksum}.sql`;
  const verify = (text: string) => createHash("sha256").update(text).digest("hex") === checksum;
  try {
    const text = await readFile(file, "utf8");
    if (verify(text)) return text;
  } catch {
    // Not downloaded yet.
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`cannot download ${url}: ${response.status}`);
  const text = await response.text();
  if (!verify(text))
    throw new Error(`${url} does not have the checksum infra/postgres/Dockerfile pins`);
  await mkdir(cache, { recursive: true });
  await writeFile(file, text);
  return text;
}

/** A new database in memory, with pgmq. */
export async function databaseWithPgmq(): Promise<PGlite> {
  const database = new PGlite();
  await database.exec(await pgmqSql());
  return database;
}
