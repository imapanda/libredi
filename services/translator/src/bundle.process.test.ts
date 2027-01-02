import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BundledService, hasProcessList, startBundle } from "./bundled.ts";

/*
 * The service as the Docker image runs it: the bundle that `pnpm build` makes, and its worker files,
 * in a process of its own, with a directory for an archive. A bundled service cannot find the
 * workers of the mapping package by itself; this is what shows it does, that each worker is a
 * process of its own (`dist/worker-process.js`) with the heap limit of TRANSLATOR_MEMORY_MB, that a
 * worker that nothing uses is stopped after TRANSLATOR_IDLE_MS, and that a document that exhausts
 * the memory of its worker does not take the service down.
 */

let service: BundledService;

beforeAll(async () => {
  service = await startBundle({
    TRANSLATOR_POOL_SIZE: "1",
    // The defaults are processes and 30 s: a short idle time to see a worker go, a heap that a
    // document can exhaust quickly, and a time limit that a slow runner does not reach first.
    TRANSLATOR_IDLE_MS: "1500",
    TRANSLATOR_MEMORY_MB: "32",
    TRANSLATOR_TIMEOUT_MS: "25000",
  });
}, 30_000);

afterAll(() => service.clean());

const workers = () => service.workers();
const seen = new Set<number>();

describe("the bundled translator", () => {
  it("runs a mapping in a worker process of its bundle, through the archive", async () => {
    const response = await service.run("$uppercase(order.n)", '{"order":{"n":"a-7"}}');
    expect(response.status).toBe(200);
    const { output } = (await response.json()) as { output: { sha256: string } };
    const stored = await service.archive.get(output.sha256);
    expect(JSON.parse(new TextDecoder().decode(stored))).toEqual({ a: "A-7" });
    expect(readdirSync(join(service.folder, "dist")).sort()).toEqual(
      expect.arrayContaining(["main.js", "worker-process.js", "worker.js"]),
    );
  });

  it("checks a canonical output in the worker process of its bundle, which may not make code (#638)", async () => {
    const canonical = { documentType: "invoice", schemaVersion: 1 };
    const flow = { direction: "inbound", canonical };
    const response = await service.run({ fields: { a: { expression: "1" } }, flow });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "CANONICAL_INVALID" });
  });

  it.skipIf(!hasProcessList)(
    "runs that worker as a process of its own, with the heap limit of the settings",
    () => {
      const started = workers();
      expect(started).toHaveLength(1);
      expect(started[0]?.args).toContain(join(service.folder, "dist/worker-process.js"));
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
      expect((await service.run("1 + 1")).status).toBe(200);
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
    const response = await service.run("$count($keys($merge([1..999999].{$string($): 1})))");
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "OUT_OF_MEMORY" });
    expect((await fetch(`${service.base}/healthz`)).status).toBe(200);
    expect((await service.run("2 * 21")).status).toBe(200);
    if (hasProcessList) {
      for (const { pid } of workers()) seen.add(pid);
    }
  });

  it("stops its workers with it on SIGTERM, and exits with 0", async () => {
    service.child.kill("SIGTERM");
    expect(await service.exit).toEqual({ code: 0, signal: null });
    // Not one of the processes it started is left running.
    for (const pid of seen) {
      expect(() => process.kill(pid, 0), `process ${pid}`).toThrow();
    }
  });
});
