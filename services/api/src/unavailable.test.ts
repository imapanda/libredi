import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveError } from "@libredi/archive";
import { databaseFault } from "@libredi/db";
import { FakePostgres } from "@libredi/db/testing/faults";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { IntakeService } from "./messages/intake.ts";
import { type IntakeArchive, MemoryIntakeArchive } from "./messages/ports.ts";
import { type ApiServer, createApiServer } from "./server.ts";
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
    // Every slot is taken, or the password is wrong: the port answers, and nothing works.
    database.behaviour = () => ({ sqlstate: "53300", fatal: true });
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

  it("says that the database is down when it cannot start, not that its token is wrong", async () => {
    await database.stop();
    const error = await start({ LIBREDI_ADMIN_TOKEN: TOKEN }).catch((caught: unknown) => caught);
    expect(databaseFault(error)).toBe("unreachable");
    expect((error as Error).message).not.toContain("LIBREDI_ADMIN_TOKEN");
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
      endpoints: { endpoint: async () => undefined, partner: async () => true },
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

describe("unavailable", () => {
  it("reads the archive's own word for a storage that does not answer", () => {
    const error = new ArchiveError("UNAVAILABLE" as "NOT_FOUND", "the archive could not write");
    expect(unavailable(error)).toMatchObject({ dependency: "archive", fault: "UNAVAILABLE" });
    expect(unavailable(Object.assign(error, { cause: systemError("ENOSPC") }))).toMatchObject({
      fault: "ENOSPC",
    });
  });

  it("is not about a file that is missing, a bug or a refusal", () => {
    for (const error of [
      new ArchiveError("NOT_FOUND", "no object"),
      new TypeError("undefined is not a function"),
      Object.assign(new Error("no such file"), { code: "ENOENT", syscall: "open" }),
      // A code of that name from something else than the system.
      Object.assign(new Error("x"), { code: "EIO" }),
      Object.assign(new Error("duplicate key"), { code: "23505" }),
      undefined,
    ]) {
      expect(unavailable(error)).toBeUndefined();
    }
  });

  it("asks the callers refused together to come back at different times", () => {
    expect(retryAfterSeconds(() => 0)).toBe(5);
    expect(retryAfterSeconds(() => 0.999)).toBe(15);
  });
});
