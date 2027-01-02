import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakePostgres } from "@libredi/db/testing/faults";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readConfig } from "./config.ts";
import { startWorker } from "./start.ts";
import { startFailure } from "./start-failure.ts";

/*
 * The worker on a database that fails (docs/failure-modes.md), without a container: a server of the
 * test that refuses, hangs or ends its connections. It never waits for ever: it says why it cannot
 * start, or stops, and is started again.
 */

let folder: string;
let database: FakePostgres;
const logs: Record<string, unknown>[] = [];

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "libredi-worker-start-"));
  database = await FakePostgres.start();
  logs.length = 0;
});
afterEach(async () => {
  await database.stop();
  await rm(folder, { recursive: true, force: true });
});

const start = (
  env: Record<string, string> = {},
  failed: () => void = () => undefined,
  statementMs = 1_000,
  signal?: AbortSignal,
) =>
  startWorker(
    readConfig({
      LIBREDI_DATABASE_URL: database.url,
      LIBREDI_TRANSLATOR_URL: "http://127.0.0.1:9",
      LIBREDI_ARCHIVE_DIR: join(folder, "archive"),
      LIBREDI_ALERTS_FILE: join(folder, "alerts.json"),
      LIBREDI_RETENTION_FILE: join(folder, "retention.json"),
      ...env,
    }),
    (entry) => logs.push(entry),
    {
      failed,
      statementMs: { message: statementMs, sweep: statementMs, shared: statementMs },
      ...(signal === undefined ? {} : { signal }),
    },
  );

/** Waits until `met`, or fails after five seconds. */
async function until(met: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !met(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(met()).toBe(true);
}

describe("a worker that cannot start", () => {
  it.each([
    ["alerts.json", "{", /alerts\.json is not JSON/],
    ["alerts.json", '{"environments": 3}', /alerts\.json: /],
    ["retention.json", "{", /retention\.json is not JSON/],
    ["retention.json", "[]", /retention policy is not valid/],
  ])("says what is wrong in %s (%s)", async (file, content, text) => {
    await writeFile(join(folder, file), content);
    const error = await start().catch((caught: unknown) => caught);
    expect(startFailure(error)).toMatch(text);
  });

  it("says nothing of its own of an error it does not know", () => {
    expect(startFailure(new TypeError("price 12.50 is not a number"))).toBeUndefined();
  });
});

describe("a worker on a database that fails", () => {
  it("waits for a database that refuses it as it starts, until it is told to stop", async () => {
    await database.stop();
    let stopped = 0;
    const stop = new AbortController();
    const starting = start({}, () => stopped++, undefined, stop.signal);
    const outcome = starting.catch((error: unknown) => error);
    const waiting = () =>
      logs.filter(
        (line) => line["level"] === "warn" && line["msg"] === "waiting for the database to start",
      );
    await until(() => waiting().length > 0);
    expect(waiting()).toMatchObject([
      { level: "warn", dependency: "database", errorCode: "ECONNREFUSED" },
    ]);
    const reason = new Error("the worker is stopping");
    stop.abort(reason);
    expect(await outcome).toBe(reason);
    // It never began: nothing failed, and nothing was read.
    expect(stopped).toBe(0);
    expect(logs).not.toContainEqual(expect.objectContaining({ msg: "consuming" }));
  });

  it("stops when the database accepts its connections and then answers nothing", async () => {
    database.behaviour = (text) => (text.includes("SKIP LOCKED") ? "hang" : "answer");
    let stopped = 0;
    const started = performance.now();
    await start({ LIBREDI_WORKER_NOTIFY: "off" }, () => stopped++, 50);
    while (stopped === 0 && performance.now() - started < 12_000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // The limit of a statement, and the 5 s PostgreSQL has to say that it cancelled it.
    expect(stopped).toBe(1);
    expect(logs).toContainEqual(
      expect.objectContaining({ level: "error", dependency: "database", fault: "timeout" }),
    );
  }, 15_000);

  it("stops when its connections end while it waits for jobs, without another statement", async () => {
    // Every read says that the queue is empty: the consumers wait for the next poll.
    let stopped = 0;
    const worker = await start({ LIBREDI_WORKER_NOTIFY: "off" }, () => stopped++);
    await until(() => database.statements.some((text) => text.includes("SKIP LOCKED")));
    expect(stopped).toBe(0);
    database.endAll();
    await until(() => stopped > 0);
    expect(logs).toContainEqual(
      expect.objectContaining({ level: "error", dependency: "database", fault: "lost" }),
    );
    worker.stop();
  });
});
