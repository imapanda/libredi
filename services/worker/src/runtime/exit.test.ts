import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/*
 * A worker whose consumer stopped must not stay up (#610): it would answer its health check and
 * take no job, and nobody would know before the queues' alert. It exits with a failure, and the
 * orchestrator starts another one (`restart` of compose.yaml). Run as a process, as the image does.
 */

const main = fileURLToPath(new URL("../main.ts", import.meta.url));

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

describe.skipIf(TEST_DATABASE_URL === "")("a worker that lost its database", () => {
  let database: TestDatabase;
  let scratch: string;
  let admin: pg.Client;
  let worker: ChildProcess | undefined;
  let output = "";

  beforeEach(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    admin = new pg.Client(database.url);
    await admin.connect();
    scratch = await mkdtemp(join(tmpdir(), "libredi-worker-exit-"));
    await mkdir(join(scratch, "registries"));
  }, 60_000);
  afterEach(async () => {
    worker?.kill("SIGKILL");
    await admin.end();
    await database.drop();
    await rm(scratch, { recursive: true, force: true });
  });

  /** Starts the worker and waits until every consumer runs; resolves to how it exits. */
  const start = async (): Promise<{ exit: Promise<number | string | null> }> => {
    output = "";
    const url = new URL(database.url);
    url.searchParams.set("application_name", "worker");
    const child = spawn(process.execPath, [main], {
      env: {
        PATH: process.env["PATH"] ?? "",
        PORT: String(await freePort()),
        LIBREDI_DATABASE_URL: url.toString(),
        LIBREDI_ARCHIVE_DIR: join(scratch, "archive"),
        LIBREDI_REGISTRIES_DIR: join(scratch, "registries"),
        LIBREDI_ALERTS_FILE: join(scratch, "none.json"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    worker = child;
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        output += chunk;
      });
    }
    const exit = new Promise<number | string | null>((resolve) =>
      child.on("exit", (code, signal) => resolve(code ?? signal)),
    );
    for (let tries = 0; output.split('"consuming"').length < 8; tries++) {
      if (tries > 300 || child.exitCode !== null) throw new Error(`not started: ${output}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { exit };
  };

  it("exits with 1, and says a consumer stopped", async () => {
    const { exit } = await start();
    await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'worker'",
    );
    const status = await Promise.race([
      exit,
      new Promise<string>((resolve) => setTimeout(() => resolve("still up"), 45_000)),
    ]);
    expect(status, output).toBe(1);
    // It says why at error level, in words that may name the database.
    expect(output).toMatch(
      /"level":"error".*"msg":"(a consumer stopped|the database cannot be used)/,
    );
  }, 90_000);

  it("exits with 0 on SIGTERM, its consumers stopped", async () => {
    const { exit } = await start();
    worker?.kill("SIGTERM");
    expect(await exit, output).toBe(0);
    expect(output).not.toContain('"level":"error"');
  }, 90_000);
});
