import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FilesystemArchive } from "@libredi/archive";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/*
 * The service as the Docker image runs it: the bundle that `pnpm build` makes, and its worker files,
 * in a process of its own, with a directory for an archive. A bundled service cannot find the
 * workers of the mapping package by itself; this is what shows it does, that each worker is a
 * process of its own (`dist/worker-process.js`) with the heap limit of TRANSLATOR_MEMORY_MB, that a
 * worker that nothing uses is stopped after TRANSLATOR_IDLE_MS, and that a document that exhausts
 * the memory of its worker does not take the service down.
 */

const service = fileURLToPath(new URL("..", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "libredi-translator-"));
const archiveDir = join(folder, "archive");
let child: ChildProcess;
let port = 0;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port: free } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return free;
}

let stdout = "";
let exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

beforeAll(async () => {
  // The options of the "build" script of package.json.
  await build({
    entryPoints: [
      join(service, "src/main.ts"),
      join(service, "../../packages/mapping/src/worker.ts"),
      join(service, "../../packages/mapping/src/worker-process.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node26",
    entryNames: "[name]",
    outdir: join(folder, "dist"),
    logLevel: "silent",
  });
  port = await freePort();
  child = spawn(process.execPath, [join(folder, "dist/main.js")], {
    env: {
      PATH: process.env["PATH"] ?? "",
      PORT: String(port),
      ARCHIVE_DIR: archiveDir,
      TRANSLATOR_POOL_SIZE: "1",
      // The defaults are processes and 30 s: a short idle time to see a worker go, a heap that a
      // document can exhaust quickly, and a time limit that a slow runner does not reach first.
      TRANSLATOR_IDLE_MS: "1500",
      TRANSLATOR_MEMORY_MB: "32",
      TRANSLATOR_TIMEOUT_MS: "30000",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  exit = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes('"listening"')) resolve();
    });
    void exit.then(() => reject(new Error(`the service exited before it listened: ${stdout}`)));
  });
}, 30_000);

afterAll(() => {
  child.kill("SIGKILL");
  rmSync(folder, { recursive: true, force: true });
});

/** The processes started by the service, with what each was started with. Linux and macOS. */
function workers(): { pid: number; args: string }[] {
  const listed = spawnSync("pgrep", ["-P", String(child.pid)], { encoding: "utf8" });
  return listed.stdout
    .split("\n")
    .filter(Boolean)
    .map((pid) => ({
      pid: Number(pid),
      args: spawnSync("ps", ["-o", "args=", "-p", pid], { encoding: "utf8" }).stdout.trim(),
    }))
    .filter(({ args }) => args !== "");
}

const hasProcessList = spawnSync("pgrep", ["-P", "1"]).status !== null;
const seen = new Set<number>();
const base = () => `http://127.0.0.1:${port}`;

async function run(expression: string, input: Record<string, unknown> = {}, flow?: object) {
  const archive = await FilesystemArchive.open(archiveDir);
  const stored = await archive.put(new TextEncoder().encode(JSON.stringify(input)));
  const response = await fetch(`${base()}/v1/mappings/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mapping: { fields: { a: { expression } }, ...(flow === undefined ? {} : { flow }) },
      input: { sha256: stored.sha256 },
    }),
  });
  return { response, archive };
}

describe("the bundled translator", () => {
  it("runs a mapping in a worker process of its bundle, through the archive", async () => {
    const { response, archive } = await run("$uppercase(order.n)", { order: { n: "a-7" } });
    expect(response.status).toBe(200);
    const { output } = (await response.json()) as { output: { sha256: string } };
    const stored = await archive.get(output.sha256);
    expect(JSON.parse(new TextDecoder().decode(stored))).toEqual({ a: "A-7" });
    expect(readdirSync(join(folder, "dist")).sort()).toEqual(
      expect.arrayContaining(["main.js", "worker-process.js", "worker.js"]),
    );
  });

  it("checks a canonical output with the schemas of its bundle (#638)", async () => {
    const canonical = { documentType: "invoice", schemaVersion: 1 };
    const { response } = await run("1", {}, { direction: "inbound", canonical });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "CANONICAL_INVALID" });
  });

  it.skipIf(!hasProcessList)(
    "runs that worker as a process of its own, with the heap limit of the settings",
    () => {
      const started = workers();
      expect(started).toHaveLength(1);
      expect(started[0]?.args).toContain(join(folder, "dist/worker-process.js"));
      expect(started[0]?.args).toContain("--max-old-space-size=32");
      seen.add(started[0]?.pid ?? 0);
    },
  );

  it.skipIf(!hasProcessList)(
    "stops the worker once it has been idle, and starts another for the next document",
    async () => {
      for (let waited = 0; waited < 10_000 && workers().length > 0; waited += 100) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(workers()).toEqual([]);
      const { response } = await run("1 + 1");
      expect(response.status).toBe(200);
      const started = workers();
      expect(started).toHaveLength(1);
      expect(seen.has(started[0]?.pid ?? 0)).toBe(false);
      seen.add(started[0]?.pid ?? 0);
    },
  );

  // #233: V8 aborts the process that holds a heap that has run out of memory. In a thread that was
  // the service; in a process of its own it is the worker.
  it("survives a document that exhausts the memory of its worker, and answers the next", {
    timeout: 60_000,
  }, async () => {
    // A million keys exhaust any 32 MiB heap at once, whatever jsonata's version; the sort of a
    // million elements no longer does since jsonata 2.3, whose $sort holds far less memory (#409).
    const { response } = await run("$count($keys($merge([1..999999].{$string($): 1})))");
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "OUT_OF_MEMORY" });
    expect((await fetch(`${base()}/healthz`)).status).toBe(200);
    const next = await run("2 * 21");
    expect(next.response.status).toBe(200);
    if (hasProcessList) {
      for (const { pid } of workers()) seen.add(pid);
    }
  });

  it("stops its workers with it on SIGTERM, and exits with 0", async () => {
    child.kill("SIGTERM");
    expect(await exit).toEqual({ code: 0, signal: null });
    // Not one of the processes it started is left running.
    for (const pid of seen) {
      expect(() => process.kill(pid, 0), `process ${pid}`).toThrow();
    }
  });
});
