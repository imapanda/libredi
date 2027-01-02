import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectionConfig, databaseFault, databaseMayPass, inTransaction } from "./connection.ts";
import { FakePostgres, FaultyLink } from "./testing-faults.ts";

/*
 * What a service sees of a PostgreSQL that refuses, hangs, answers slowly, resets, answers garbage or
 * restarts (docs/failure-modes.md), on a fake server in the process of the test.
 */

/**
 * The client's own limits: long where the server answers, however loaded the machine of the tests is;
 * short where the limit is what ends the wait.
 */
const PATIENT_MS = 10_000;
const HURRIED_MS = 400;
/** Less than the limits a service would have here: 1 s for the statement, and the margin of 5 s. */
const SOON_MS = 4_000;
const settings = (url: string, limitMs: number) => ({
  ...connectionConfig(url, { connectMs: limitMs, statementMs: 1_000 }),
  query_timeout: limitMs,
});

/** What `run` throws, and how long it took. */
async function failure(run: () => Promise<unknown>): Promise<{ error: unknown; ms: number }> {
  const started = performance.now();
  try {
    await run();
  } catch (error) {
    return { error, ms: performance.now() - started };
  }
  throw new Error("it did not fail");
}

let server: FakePostgres;
let pool: pg.Pool;

function open(url: string, limitMs: number): pg.Pool {
  const opened = new pg.Pool({ ...settings(url, limitMs), max: 1 });
  opened.on("error", () => undefined);
  opened.on("connect", (client) => client.on("error", () => undefined));
  return opened;
}

/** For the tests where the client's limit is what ends the wait. */
async function hurry(): Promise<void> {
  await pool.end();
  pool = open(server.url, HURRIED_MS);
}

beforeEach(async () => {
  server = await FakePostgres.start();
  pool = open(server.url, PATIENT_MS);
});
afterEach(async () => {
  await server.stop();
  await pool.end();
});

describe("a connection to PostgreSQL", () => {
  it("asks PostgreSQL to cancel a statement before the client gives up on the server", () => {
    const config = connectionConfig("postgres://db/x", { statementMs: 30_000 });
    expect(config.statement_timeout).toBe(30_000);
    expect(config.query_timeout).toBeGreaterThan(30_000);
    expect(config.connectionTimeoutMillis).toBe(10_000);
    expect(config.keepAlive).toBe(true);
    expect(config).not.toHaveProperty("idle_in_transaction_session_timeout");
  });

  it("fails as unreachable when nothing listens", async () => {
    await server.stop();
    const { error } = await failure(() => pool.query("SELECT 1"));
    expect(databaseFault(error)).toBe("unreachable");
  });

  it("is worth waiting for as a service starts, unless it refuses the login", async () => {
    const refusals: [string, boolean][] = [
      ["57P03", true], // it starts
      ["53300", true], // no connection is free
      ["28P01", false], // the password
      ["28000", false], // the user, or where it comes from
      ["3D000", false], // no such database
    ];
    for (const [sqlstate, mayPass] of refusals) {
      server.behaviour = () => ({ sqlstate, fatal: true });
      const { error } = await failure(() => pool.query("SELECT 1"));
      expect(databaseMayPass(error), sqlstate).toBe(mayPass);
    }
    await server.stop();
    const { error } = await failure(() => pool.query("SELECT 1"));
    expect(databaseMayPass(error)).toBe(true);
  });

  it("gives up on a server that accepts the connection and says nothing", async () => {
    await hurry();
    server.greets = false;
    const pooled = await failure(() => pool.query("SELECT 1"));
    expect(databaseFault(pooled.error)).toBe("timeout");
    expect(pooled.ms).toBeLessThan(SOON_MS);
    const client = new pg.Client(settings(server.url, HURRIED_MS));
    client.on("error", () => undefined);
    const single = await failure(() => client.connect());
    expect(databaseFault(single.error)).toBe("timeout");
    expect(single.ms).toBeLessThan(SOON_MS);
  });

  it("gives up on a statement that is never answered, and does not use its connection again", async () => {
    await hurry();
    server.behaviour = (statement) => (statement === "SELECT stuck" ? "hang" : "answer");
    const { error, ms } = await failure(() => pool.query("SELECT stuck"));
    expect(databaseFault(error)).toBe("timeout");
    expect(ms).toBeLessThan(SOON_MS);
    // The pool has one connection: the next statement would wait behind the stuck one on it.
    await pool.query("SELECT next");
    expect(server.statements).toEqual(["SELECT stuck", "SELECT next"]);
    expect(pool.totalCount).toBe(1);
  });

  it("waits a limited time for a free connection of the pool", async () => {
    await hurry();
    const held = await pool.connect();
    try {
      const { error, ms } = await failure(() => pool.query("SELECT 1"));
      expect(databaseFault(error)).toBe("timeout");
      expect(ms).toBeLessThan(SOON_MS);
      expect(pool.waitingCount).toBe(0);
    } finally {
      held.release();
    }
  });

  it.each([
    ["resets the connection", "reset" as const],
    ["closes it with half an answer sent", "cut" as const],
  ])("says the connection is lost when the server %s", async (_what, behaviour) => {
    server.behaviour = (statement) => (statement === "SELECT 1" ? behaviour : "answer");
    const { error } = await failure(() => pool.query("SELECT 1"));
    expect(databaseFault(error)).toBe("lost");
    await expect(pool.query("SELECT 2")).resolves.toBeDefined();
  });

  it("does not wait for ever for a server that answers garbage", async () => {
    await hurry();
    server.behaviour = (statement) => (statement === "SELECT 1" ? "garbage" : "answer");
    const { error, ms } = await failure(() => pool.query("SELECT 1"));
    expect(databaseFault(error)).toBeDefined();
    expect(ms).toBeLessThan(SOON_MS);
    await expect(pool.query("SELECT 2")).resolves.toBeDefined();
  });

  it("works again after a restart of PostgreSQL, which ends its idle connections", async () => {
    await pool.query("SELECT 1");
    server.endAll();
    while (pool.totalCount > 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(pool.query("SELECT 2")).resolves.toBeDefined();
  });

  it.each([
    ["53300", "unreachable"],
    ["57P03", "unreachable"],
    ["57P01", "lost"],
    ["08006", "lost"],
    ["25P03", "lost"],
    ["57014", "timeout"],
    ["53100", "exhausted"],
    ["25006", "unreachable"],
    ["28P01", "unreachable"],
  ])("reads SQLSTATE %s as %s", async (sqlstate, fault) => {
    server.behaviour = () => ({ sqlstate });
    const { error } = await failure(() => pool.query("SELECT 1"));
    expect(databaseFault(error)).toBe(fault);
  });

  it.each([
    "23505", // unique_violation
    "42501", // insufficient_privilege
    "22P02", // invalid_text_representation
    "40001", // serialization_failure: repeat the transaction, the server is well
  ])("does not take SQLSTATE %s for a fault of the server", async (sqlstate) => {
    server.behaviour = () => ({ sqlstate });
    const { error } = await failure(() => pool.query("SELECT 1"));
    expect(databaseFault(error)).toBeUndefined();
  });

  it("does not take the errors of something else for the database's", () => {
    expect(databaseFault(new Error("the mapping failed"))).toBeUndefined();
    expect(databaseFault(Object.assign(new Error("x"), { code: "ENOSPC" }))).toBeUndefined();
    expect(databaseFault(undefined)).toBeUndefined();
    // What Node.js throws when a client leaves in the middle of its request.
    expect(
      databaseFault(Object.assign(new Error("aborted"), { code: "ECONNRESET" })),
    ).toBeUndefined();
    expect(databaseFault("Query read timeout")).toBeUndefined();
  });
});

describe("a transaction", () => {
  it("commits what it did, and gives its connection back", async () => {
    await expect(
      inTransaction(pool, async (client) => {
        await client.query("INSERT 1");
        return "done";
      }),
    ).resolves.toBe("done");
    expect(server.statements).toEqual(["BEGIN", "INSERT 1", "COMMIT"]);
    expect(pool.idleCount).toBe(1);
  });

  it("rolls back what fails, throws that error, and gives its connection back", async () => {
    const refused = new Error("refused by a rule");
    const { error } = await failure(() =>
      inTransaction(pool, async (client) => {
        await client.query("INSERT 1");
        throw refused;
      }),
    );
    expect(error).toBe(refused);
    expect(server.statements).toEqual(["BEGIN", "INSERT 1", "ROLLBACK"]);
    expect(pool.idleCount).toBe(1);
  });

  it("keeps the connection of a statement PostgreSQL cancelled", async () => {
    server.behaviour = (statement) =>
      statement === "SELECT slow" ? { sqlstate: "57014" } : "answer";
    await failure(() => inTransaction(pool, (client) => client.query("SELECT slow")));
    expect(server.statements).toEqual(["BEGIN", "SELECT slow", "ROLLBACK"]);
    expect(pool.idleCount).toBe(1);
  });

  it("closes the connection to a server that only reads: the next one finds the primary", async () => {
    server.behaviour = (statement) => (statement === "INSERT 1" ? { sqlstate: "25006" } : "answer");
    await failure(() => inTransaction(pool, (client) => client.query("INSERT 1")));
    expect(server.statements).toEqual(["BEGIN", "INSERT 1"]);
    expect(pool.totalCount).toBe(0);
  });

  it("closes the connection of a statement that is never answered, without waiting for a ROLLBACK", async () => {
    await hurry();
    server.behaviour = (statement) => (statement === "INSERT stuck" ? "hang" : "answer");
    const asked: unknown[] = [];
    const { error } = await failure(() =>
      inTransaction(pool, (client) => {
        const query = client.query.bind(client) as (text: string) => Promise<unknown>;
        client.query = ((text: string) => {
          asked.push(text);
          return query(text);
        }) as typeof client.query;
        return client.query("INSERT stuck");
      }),
    );
    expect(databaseFault(error)).toBe("timeout");
    // No ROLLBACK: it would wait behind the stuck statement, as long again.
    expect(asked).toEqual(["INSERT stuck"]);
    await pool.query("SELECT 1");
    expect(pool.totalCount).toBe(1);
  });

  it("throws the first error when the connection is lost, not the ROLLBACK's", async () => {
    server.behaviour = (statement) =>
      statement === "INSERT 1" ? { sqlstate: "57P01", fatal: true } : "answer";
    const { error } = await failure(() =>
      inTransaction(pool, (client) => client.query("INSERT 1")),
    );
    expect((error as { code?: string }).code).toBe("57P01");
    await expect(pool.query("SELECT 1")).resolves.toBeDefined();
  });

  it("closes a connection whose ROLLBACK fails", async () => {
    server.behaviour = (statement) => (statement === "ROLLBACK" ? "reset" : "answer");
    const refused = new Error("refused by a rule");
    const { error } = await failure(() =>
      inTransaction(pool, async () => {
        throw refused;
      }),
    );
    expect(error).toBe(refused);
    server.behaviour = () => "answer";
    await expect(pool.query("SELECT 1")).resolves.toBeDefined();
  });

  it("fails when the answer of COMMIT is lost: the caller must be able to repeat it", async () => {
    server.behaviour = (statement) => (statement === "COMMIT" ? "reset" : "answer");
    const { error } = await failure(() =>
      inTransaction(pool, (client) => client.query("INSERT 1")),
    );
    expect(databaseFault(error)).toBe("lost");
  });
});

describe("a link that fails (testing/faults)", () => {
  it("freezes what goes through, then works again", async () => {
    const { link, url } = await FaultyLink.to(server.url);
    const through = open(url, HURRIED_MS);
    try {
      await through.query("SELECT 1");
      link.freeze();
      const { error } = await failure(() => through.query("SELECT 2"));
      expect(databaseFault(error)).toBe("timeout");
      link.heal();
      await expect(through.query("SELECT 3")).resolves.toBeDefined();
      expect(server.statements).toEqual(["SELECT 1", "SELECT 3"]);
    } finally {
      await through.end();
      await link.close();
    }
  });
});
