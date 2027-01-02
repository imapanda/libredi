import { mkdtemp, rm } from "node:fs/promises";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveError } from "@libredi/archive";
import { connectionConfig, databaseFault } from "@libredi/db";
import { FakePostgres } from "@libredi/db/testing/faults";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { IntakeService } from "./messages/intake.ts";
import { type IntakeArchive, MemoryIntakeArchive } from "./messages/ports.ts";
import { type ApiServer, createApiServer } from "./server.ts";
import { inTransaction } from "./storage/transaction.ts";
import { retryAfterSeconds, unavailable } from "./unavailable.ts";

/*
 * What a caller of the api gets while the database or the archive fails (docs/failure-modes.md): a
 * 503 that says to send the request again, in time, and the api works again by itself. The database
 * is a server of the test that fails as asked.
 */

const systemError = (code: string) =>
  Object.assign(new Error(`${code}: a failure of the disk`), { code, syscall: "write" });

describe("the api on a database that fails", () => {
  const TOKEN = `libredi_0123456789abcdef_${"s".repeat(43)}`;
  let database: FakePostgres;
  let archiveDir: string;
  let api: ApiServer | undefined;

  beforeEach(async () => {
    database = await FakePostgres.start();
    archiveDir = await mkdtemp(join(tmpdir(), "libredi-api-"));
  });
  afterEach(async () => {
    // First the database: the pool then ends at once, whatever its statements wait for.
    await database.stop();
    await api?.close();
    api = undefined;
    await rm(archiveDir, { recursive: true, force: true });
  });

  const start = async (env: Record<string, string> = {}) => {
    api = await createApiServer(
      {
        LIBREDI_DATABASE_URL: database.url,
        LIBREDI_ARCHIVE_DIR: archiveDir,
        LIBREDI_API_ROUTE_TIMEOUT_MS: "30000",
        ...env,
      },
      false,
    );
    return api;
  };
  const get = async (path: string) => {
    const { server } = api as ApiServer;
    if (!server.listening) {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    }
    const { port } = server.address() as { port: number };
    return fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
  };

  it("is ready when the database runs a statement, and not when it only accepts connections", async () => {
    await start();
    expect((await get("/readyz")).status).toBe(200);
    // Every slot is taken, or the password is wrong: the port answers, and nothing works. Asked a
    // second later: one check serves every caller for that long.
    database.behaviour = () => ({ sqlstate: "53300", fatal: true });
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    const answer = await get("/readyz");
    expect(answer.status).toBe(503);
    expect(await answer.json()).toMatchObject({ checks: { database: "failed" } });
  });

  it("is not ready, in two seconds, when the database hangs", async () => {
    await start();
    database.behaviour = () => "hang";
    const started = performance.now();
    expect((await get("/readyz")).status).toBe(503);
    expect(performance.now() - started).toBeLessThan(4_000);
  });

  it.each([
    ["is stopped", async () => database.stop()],
    [
      "restarts",
      async () => {
        database.behaviour = () => ({ sqlstate: "57P01", fatal: true });
      },
    ],
    [
      "is still starting",
      async () => {
        database.behaviour = () => ({ sqlstate: "57P03" });
      },
    ],
    [
      "resets the connection",
      async () => {
        database.behaviour = () => "reset";
      },
    ],
    [
      "has a full disk",
      async () => {
        database.behaviour = () => ({ sqlstate: "53100" });
      },
    ],
  ])("answers 503 with Retry-After, never 500 or 401, when it %s", async (_what, fail) => {
    await start();
    await fail();
    const answer = await get("/auth/me");
    expect(answer.status).toBe(503);
    expect(answer.headers.get("content-type")).toContain("application/problem+json");
    const wait = Number(answer.headers.get("retry-after"));
    expect(wait).toBeGreaterThanOrEqual(5);
    expect(wait).toBeLessThanOrEqual(15);
    const problem = (await answer.json()) as { detail: string };
    expect(problem.detail).toContain("The database cannot be used now");
    expect(problem.detail).not.toMatch(/127\.0\.0\.1|postgres/);
  });

  it("works again by itself once the database is back", async () => {
    await start();
    database.behaviour = () => "reset";
    expect((await get("/auth/me")).status).toBe(503);
    database.behaviour = () => "answer";
    // It answers that it knows no such token: the database was asked.
    expect((await get("/auth/me")).status).toBe(401);
  });

  it("does not wait for a database that refuses its login: it says so at once", async () => {
    database.behaviour = () => ({ sqlstate: "28P01", fatal: true });
    const error = await start().catch((caught: unknown) => caught);
    expect((error as { code?: unknown }).code).toBe("28P01");
  });

  it("says that the database failed as it started, not that its token is wrong", async () => {
    // It answers the api that waits for it, and is gone at the next statement.
    database.behaviour = (statement) => (/^select 1$/i.test(statement) ? "answer" : "reset");
    const error = await start({ LIBREDI_ADMIN_TOKEN: TOKEN }).catch((caught: unknown) => caught);
    expect(databaseFault(error)).toBe("lost");
    expect((error as Error).message).not.toContain("LIBREDI_ADMIN_TOKEN");
  });
});

describe("a change inside another, on a database that stops answering", () => {
  it("fails once, and its connection is not used again", async () => {
    const database = await FakePostgres.start();
    const pool = new pg.Pool({
      ...connectionConfig(database.url, { statementMs: 1_000 }),
      query_timeout: 300,
      max: 1,
    });
    pool.on("error", () => undefined);
    pool.on("connect", (client) => client.on("error", () => undefined));
    try {
      database.behaviour = (statement) => (statement === "INSERT stuck" ? "hang" : "answer");
      const asked: string[] = [];
      const change = inTransaction(pool, async (client) => {
        const query = client.query.bind(client) as (text: string) => Promise<unknown>;
        client.query = ((text: string) => {
          asked.push(text);
          return query(text);
        }) as typeof client.query;
        await inTransaction(pool, (inner) => inner.query("INSERT stuck"));
      });
      expect(databaseFault(await change.catch((error: unknown) => error))).toBe("timeout");
      // No way back to the savepoint is asked for: it would wait behind the statement, as long again.
      expect(asked).toEqual(["SAVEPOINT nested", "INSERT stuck"]);
      expect(pool.totalCount).toBe(0);
    } finally {
      await database.stop();
      await pool.end();
    }
  });
});

describe("the intake on an archive that fails", () => {
  const FILE = new TextEncoder().encode("UNB+UNOC:3+A:14+B:14+261201:0100+REF1'UNZ+0+REF1'");

  const send = async (fail: (archive: IntakeArchive) => void) => {
    const archive: IntakeArchive = new MemoryIntakeArchive();
    fail(archive);
    const tokens = new TokenService(new InMemoryTokenRepository());
    const { secret } = await tokens.create({
      name: "erp",
      role: "operator",
      environments: ["test"],
    });
    const intake = new IntakeService({
      archive,
      endpoints: { endpoint: async () => undefined, partner: async () => ({ active: true }) },
    });
    const lines: string[] = [];
    const app = buildApp({
      tokens,
      intake,
      logger: { level: "info", stream: { write: (line: string) => lines.push(line) } },
    });
    const answer = await app.inject({
      method: "POST",
      url: "/messages?environment=test&partnerId=1",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/octet-stream",
        "idempotency-key": "file-1",
      },
      payload: Buffer.from(FILE),
    });
    const recorded = (await intake.list({ environment: "test", limit: 10 })).items;
    await app.close();
    return { answer, recorded, lines: lines.map((line) => JSON.parse(line) as object) };
  };

  it.each(["ENOSPC", "EROFS", "EIO"])(
    "answers 503 on %s, records nothing, and logs the code for the operator",
    async (code) => {
      const { answer, recorded, lines } = await send((archive) => {
        archive.put = async () => {
          throw systemError(code);
        };
      });
      expect(answer.statusCode).toBe(503);
      expect(answer.headers["retry-after"]).toBeDefined();
      expect(answer.json<{ detail: string }>().detail).toContain("The archive cannot keep or give");
      expect(recorded).toEqual([]);
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 50,
          msg: "request refused: a dependency is unavailable",
          dependency: "archive",
          fault: code,
        }),
      );
    },
  );
});

describe("a request whose client has left", () => {
  /** What the api logs of a request, sent as `lines` and `body`, whose connection is then reset. */
  const logged = async (lines: readonly string[], fails?: Error, body = "") => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const { secret } = await tokens.create({
      name: "erp",
      role: "operator",
      environments: ["test"],
    });
    const log: string[] = [];
    let failed: () => void = () => undefined;
    const handled = new Promise<void>((resolve) => {
      failed = resolve;
    });
    const app = buildApp({
      tokens,
      logger: { level: "info", stream: { write: (line: string) => log.push(line) } },
      v1Routes: (scope) => {
        // Fails once its client has left.
        scope.get("/test/late", { config: { access: "viewer" } }, async (request) => {
          while (!request.socket.destroyed) await new Promise((r) => setTimeout(r, 5));
          throw fails;
        });
      },
    });
    app.addHook("onError", (_request, _reply, _error, done) => {
      done();
      setImmediate(failed);
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const socket = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
      socket.on("error", () => undefined);
      socket.write([...lines, `authorization: Bearer ${secret}`, "", body].join("\r\n"));
      while (!log.join("").includes("incoming request")) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await new Promise((resolve) => setTimeout(resolve, 50)); // its handler, or its body, waits
      socket.resetAndDestroy();
      await handled;
    } finally {
      await app.close();
    }
    return log.join("");
  };
  const UNAVAILABLE = "a dependency is unavailable";
  const late = ["GET /test/late HTTP/1.1", "host: localhost"];

  it("says nothing of a dependency when its body stops in the middle", async () => {
    const upload = [
      "POST /messages?environment=test&partnerId=1 HTTP/1.1",
      "host: localhost",
      "content-type: application/octet-stream",
      "content-length: 1000",
    ];
    expect(await logged(upload, undefined, "UNB+UNOC:3")).not.toContain(UNAVAILABLE);
  });

  it("says nothing of a dependency when the answer cannot be written to it", async () => {
    const gone = Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" });
    expect(await logged(late, gone)).not.toContain(UNAVAILABLE);
  });

  it("still tells of a database that hangs, which it did not wait for", async () => {
    const log = await logged(late, new Error("Query read timeout"));
    expect(log).toContain(UNAVAILABLE);
    expect(log).toContain('"fault":"timeout"');
  });
});

describe("unavailable", () => {
  it("is not about a file that is missing, a bug or a refusal", () => {
    for (const error of [
      new ArchiveError("NOT_FOUND", "no object"),
      new TypeError("undefined is not a function"),
      Object.assign(new Error("duplicate key"), { code: "23505" }),
      undefined,
    ]) {
      expect(unavailable(error)).toBeUndefined();
    }
  });

  it("is the database, not the archive, when a connection is lost to silence", () => {
    // What TCP keepalive gives, in the middle of a COMMIT for example: the change may be recorded.
    const lost = Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "read" });
    expect(unavailable(lost)).toMatchObject({
      dependency: "database",
      fault: "timeout",
      detail: expect.stringContaining("may or may not have been recorded"),
    });
  });

  it("asks the callers refused together to come back at different times", () => {
    expect(retryAfterSeconds(() => 0)).toBe(5);
    expect(retryAfterSeconds(() => 0.999)).toBe(15);
  });
});
