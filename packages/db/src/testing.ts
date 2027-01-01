import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

/*
 * Helpers of the tests that need PostgreSQL. They run when LIBREDI_TEST_DATABASE_URL names a
 * database whose role may create databases and roles (the owner of the image of infra/postgres
 * is), and are skipped otherwise. Each test works in a database of its own, dropped afterwards;
 * pgmq is copied from the database given, through a template made of it once, by CREATE DATABASE ...
 * TEMPLATE: the database given must have nothing else, and no test connects to it.
 */

export const TEST_DATABASE_URL = process.env["LIBREDI_TEST_DATABASE_URL"] ?? "";

/**
 * The maintenance database of the same server: databases are created and dropped from it, as
 * CREATE DATABASE waits for every session of its template to leave.
 */
function maintenanceUrl(): string {
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = "/postgres";
  return url.toString();
}

export interface TestDatabase {
  readonly url: string;
  readonly name: string;
  drop(): Promise<void>;
}

/** A new, empty database with pgmq, for one test. */
export async function freshDatabase(): Promise<TestDatabase> {
  const admin = new URL(TEST_DATABASE_URL);
  const template = admin.pathname.slice(1);
  const name = `libredi_test_${randomBytes(6).toString("hex")}`;
  const client = new pg.Client(maintenanceUrl());
  await client.connect();
  try {
    // One copy at a time: CREATE DATABASE refuses a template that another copy is reading.
    await client.query("SELECT pg_advisory_lock(7230001)");
    const exists = await client.query(
      "SELECT FROM pg_database WHERE datname = 'libredi_test_template'",
    );
    if (exists.rowCount === 0) {
      await client.query(
        `CREATE DATABASE libredi_test_template TEMPLATE ${pg.escapeIdentifier(template)}`,
      );
    }
    await client.query(`CREATE DATABASE ${name} TEMPLATE libredi_test_template`);
  } finally {
    await client.end();
  }
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    name,
    async drop() {
      const dropper = new pg.Client(maintenanceUrl());
      await dropper.connect();
      try {
        // `pool.end()` resolves once every connection has said goodbye, which the server may not have
        // read yet. FORCE would end that session itself (57P01), on a socket whose errors nobody
        // listens to any more: every test passes, and the run fails. So they get a second to leave.
        for (let tries = 0; tries < 50; tries += 1) {
          const sessions = await dropper.query(
            "SELECT FROM pg_stat_activity WHERE datname = $1 LIMIT 1",
            [name],
          );
          if (sessions.rowCount === 0) break;
          await sleep(20);
        }
        await dropper.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await dropper.end();
      }
    },
  };
}

/** A client connected to `url`, closed by `use` when it returns. */
export async function withClient<T>(
  url: string,
  use: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client(url);
  await client.connect();
  try {
    return await use(client);
  } finally {
    await client.end();
  }
}

/** The SQLSTATE of what `run` throws, or null when it does not throw. */
export async function sqlState(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "no code";
  }
}
