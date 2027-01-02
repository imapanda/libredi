import type pg from "pg";

/*
 * How the services talk to PostgreSQL when it does not answer as it should (docs/failure-modes.md).
 * Without these settings a server that hangs, or a network that drops packets without a word, holds
 * a connection of the service for ever: node-postgres waits without a limit for a connection, for a
 * free client of a pool and for the answer of a statement.
 *
 * - Opening a connection, and waiting for a free one of a pool, end after `connectMs`.
 * - PostgreSQL cancels a statement after `statementMs` (statement_timeout): the connection stays
 *   usable. When the server itself does not answer, the client gives up CLIENT_MARGIN_MS later; the
 *   connection is then of no more use, and is closed.
 * - TCP keepalive finds a peer that is gone while the client waits for an answer or a
 *   notification (a LISTEN), in about 20 seconds.
 * - PostgreSQL ends a session left idle in a transaction after `idleInTransactionMs`, so that the
 *   locks of a process that froze, or whose network is gone, are given back.
 */

export interface ConnectionLimits {
  /** Longest to open a connection, and to wait for a free one of a pool. Default 10 s. */
  readonly connectMs?: number;
  /** Longest a statement may run. */
  readonly statementMs: number;
  /** Longest a transaction may stay open with no statement running. None by default. */
  readonly idleInTransactionMs?: number;
}

export const CONNECT_TIMEOUT_MS = 10_000;

/**
 * What the client waits for an answer past `statement_timeout`, for PostgreSQL to say itself that it
 * cancelled the statement: only a server that does not answer at all reaches it.
 */
export const CLIENT_MARGIN_MS = 5_000;

/** Silence before the first keepalive probe; then Node.js sends one each second, ten at most. */
const KEEPALIVE_IDLE_MS = 10_000;

/** The settings of a `pg.Client` or a `pg.Pool` that never waits for ever. */
export function connectionConfig(url: string, limits: ConnectionLimits): pg.ClientConfig {
  return {
    connectionString: url,
    connectionTimeoutMillis: limits.connectMs ?? CONNECT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_IDLE_MS,
    statement_timeout: limits.statementMs,
    query_timeout: limits.statementMs + CLIENT_MARGIN_MS,
    ...(limits.idleInTransactionMs === undefined
      ? {}
      : { idle_in_transaction_session_timeout: limits.idleInTransactionMs }),
  };
}

/**
 * Why the database could not do what was asked, when the request is not the cause:
 *
 * - `unreachable`: no connection (refused, no such host, still starting, no free slot, a login it
 *   does not accept), or one to a server that only reads, as the old primary after a failover;
 * - `lost`: the connection ended while it was used (a restart, a failover, a reset);
 * - `timeout`: no answer in time, from the server or from the pool;
 * - `exhausted`: PostgreSQL has no disk or memory left.
 */
export type DatabaseFault = "unreachable" | "lost" | "timeout" | "exhausted";

const NETWORK: Readonly<Record<string, DatabaseFault>> = {
  ECONNREFUSED: "unreachable",
  ENOTFOUND: "unreachable",
  EAI_AGAIN: "unreachable",
  EHOSTUNREACH: "unreachable",
  ENETUNREACH: "unreachable",
  EHOSTDOWN: "unreachable",
  ENETDOWN: "unreachable",
  ECONNABORTED: "lost",
  ECONNRESET: "lost",
  EPIPE: "lost",
  ETIMEDOUT: "timeout",
};

/** SQLSTATEs of a server that cannot serve (https://www.postgresql.org/docs/18/errcodes-appendix.html). */
const SQLSTATES: Readonly<Record<string, DatabaseFault>> = {
  "53300": "unreachable", // too_many_connections
  "57P03": "unreachable", // cannot_connect_now: starting, stopping or in recovery
  "28P01": "unreachable", // invalid_password
  "28000": "unreachable", // invalid_authorization_specification
  "25006": "unreachable", // read_only_sql_transaction
  "57P01": "lost", // admin_shutdown
  "57P02": "lost", // crash_shutdown
  "25P03": "lost", // idle_in_transaction_session_timeout
  "57P05": "lost", // idle_session_timeout
  "57014": "timeout", // query_canceled: statement_timeout
  "53100": "exhausted", // disk_full
  "53200": "exhausted", // out_of_memory
  "58030": "exhausted", // io_error
};

/**
 * The errors of node-postgres itself, which have no code: matched by their text. connection.test.ts
 * provokes each of them, so that a release that words one otherwise fails there.
 */
const DRIVER: readonly (readonly [RegExp, DatabaseFault])[] = [
  [/^Query read timeout$/, "timeout"],
  [/^timeout exceeded when trying to connect$/, "timeout"],
  [/^timeout expired$/, "timeout"],
  [/^Connection terminated due to connection timeout$/, "timeout"],
  [/^Connection terminated( unexpectedly)?$/, "lost"],
  [/^Client has encountered a connection error and is not queryable$/, "lost"],
  [/^Client was closed and is not queryable$/, "lost"],
];

/** The fault of the database an error tells, or undefined when it is about something else. */
export function databaseFault(error: unknown): DatabaseFault | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { code, message, syscall } = error as {
    code?: unknown;
    message?: unknown;
    syscall?: unknown;
  };
  if (typeof code === "string") {
    // A client of the service that leaves in the middle of its request gives the code of a lost
    // connection too, without a call to the system.
    if (NETWORK[code] === "lost" && syscall === undefined) return undefined;
    return NETWORK[code] ?? SQLSTATES[code] ?? (/^08[0-9A-Z]{3}$/.test(code) ? "lost" : undefined);
  }
  return typeof message === "string" ? DRIVER.find(([text]) => text.test(message))?.[1] : undefined;
}

/** What a database that answers says of a login that will never work: a setting to correct. */
const REFUSED_LOGIN = new Set(["28P01", "28000"]);

/**
 * Whether a service that starts can wait for a database that gave this error: one that does not
 * answer yet, or not any more. Not one that refuses the login, which no wait makes right.
 */
export const databaseMayPass = (error: unknown): boolean =>
  databaseFault(error) !== undefined &&
  !REFUSED_LOGIN.has(String((error as { code?: unknown }).code));

/**
 * Whether the connection an error came from can still be used. A statement that PostgreSQL itself
 * refused or cancelled leaves it usable; one the client gave up on does not: the answer may still
 * come, and would be read as the answer of the next statement. Nor does a server that only reads: a
 * new connection finds the primary, where this one would stay on the server that was.
 */
export function connectionStillWorks(error: unknown): boolean {
  const fault = databaseFault(error);
  return (
    fault === undefined || fault === "exhausted" || (error as { code?: unknown }).code === "57014"
  );
}

/**
 * Runs `work` in a transaction on a connection of the pool. What `work` throws is what the caller
 * gets, whatever happens to the ROLLBACK; a connection that is lost, or that does not answer, is
 * closed rather than given back to the pool, and PostgreSQL then rolls the transaction back.
 *
 * When COMMIT itself fails with a {@link databaseFault}, the transaction may have been committed:
 * only the answer was lost. What calls this must be safe to repeat (an idempotency key, a unique
 * index), or say so to its own caller.
 */
export async function inTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    broken = !connectionStillWorks(error);
    if (!broken) {
      await client.query("ROLLBACK").catch(() => {
        broken = true;
      });
    }
    throw error;
  } finally {
    client.release(broken);
  }
}
