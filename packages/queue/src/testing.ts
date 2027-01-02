import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { Claims } from "./claims.ts";
import type { SqlClient } from "./queue.ts";

/*
 * Helpers of the tests: a PostgreSQL in the process (PGlite, PostgreSQL compiled to WebAssembly)
 * with pgmq installed from its SQL file, the one infra/postgres installs. The URL and the checksum
 * are the ones its Dockerfile pins: `testing.test.ts` checks that they agree. The file is
 * downloaded once per test process, checked, and kept in memory.
 */

/** The pgmq SQL file that infra/postgres/Dockerfile installs. */
export const PGMQ_SQL_URL =
  "https://raw.githubusercontent.com/pgmq/pgmq/v1.13.1/pgmq-extension/sql/pgmq.sql";
/** Its SHA-256, as the Dockerfile pins it. */
export const PGMQ_SQL_SHA256 = "e861fcbd8c602df70a00eb9d230b1a2f591860a2230b9a6084172e3eff463642";

let download: Promise<string> | undefined;

async function fetchPgmqSql(): Promise<string> {
  const response = await fetch(PGMQ_SQL_URL);
  if (!response.ok) throw new Error(`cannot download ${PGMQ_SQL_URL}: ${response.status}`);
  const text = await response.text();
  if (createHash("sha256").update(text).digest("hex") !== PGMQ_SQL_SHA256) {
    throw new Error(`${PGMQ_SQL_URL} does not have the checksum infra/postgres/Dockerfile pins`);
  }
  return text;
}

/** The SQL of pgmq, downloaded once per process; a failed download is tried again next time. */
function pgmqSql(): Promise<string> {
  download ??= fetchPgmqSql().catch((error: unknown) => {
    download = undefined;
    throw error;
  });
  return download;
}

/** A new database in memory, with pgmq. */
export async function databaseWithPgmq(): Promise<PGlite> {
  const database = new PGlite();
  await database.exec(await pgmqSql());
  return database;
}

interface PlanNode {
  readonly "Shared Hit Blocks": number;
  readonly "Shared Read Blocks": number;
}

/**
 * The pages PostgreSQL goes through for the next claim of a queue, which is undone: what a claim
 * costs, counted, whatever else the machine does.
 */
export async function buffersOfClaim(
  client: SqlClient,
  queue: string,
  claims: Claims = new Claims(),
  limit = 1,
): Promise<number> {
  let buffers = Number.NaN;
  const explaining: SqlClient = {
    query: async (text, values) => {
      if (!text.includes("UPDATE")) return client.query(text, values) as never;
      await client.query("BEGIN");
      const { rows } = await client.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
        values,
      );
      await client.query("ROLLBACK");
      const plan = rows[0]?.["QUERY PLAN"][0].Plan;
      buffers = (plan?.["Shared Hit Blocks"] ?? 0) + (plan?.["Shared Read Blocks"] ?? 0);
      return { rows: [] };
    },
  };
  await claims.take(explaining, queue, 60, limit);
  return buffers;
}
