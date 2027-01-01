import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createMappingPool, type MappingPool, mappingSource, type PoolOptions } from "./pool.ts";
import { residentBytes } from "./resident.ts";
import { example, exampleNames } from "./testing.ts";

/*
 * What the pool guarantees of its workers whatever runs in them: these tests give it workers of
 * their own, which do on purpose what no mapping should get to do.
 */

const refused = vi.hoisted(() => ({ spawns: 0 }));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return {
    ...real,
    // The system refuses a process, as it does when it has no memory left: an exception of `fork`.
    fork: (...given: Parameters<typeof real.fork>) => {
      if (refused.spawns === 0) return real.fork(...given);
      refused.spawns -= 1;
      throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" });
    },
  };
});

const one = (expression: string) => ({ fields: { a: { expression } } });
const source = mappingSource(one("1"));
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (given: Uint8Array) => new TextDecoder().decode(given);
const linux = existsSync("/proc/self/oom_score_adj");

const folder = mkdtempSync(join(tmpdir(), "libredi-worker-"));
const pools: MappingPool[] = [];
afterEach(async () => {
  refused.spawns = 0;
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
  for (const name of readdirSync(folder)) rmSync(join(folder, name));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function pool(options: PoolOptions): MappingPool {
  const created = createMappingPool({ isolation: "process", ...options });
  pools.push(created);
  return created;
}

/**
 * A pool whose workers run `body` for each job, with `given` the number of jobs of this worker so
 * far. Each worker leaves a file named by its pid, for the tests to look at the process.
 */
function poolOf(body: string, options: PoolOptions = {}): MappingPool {
  const script = join(folder, "worker.mjs");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(folder)} + "/" + process.pid, "");
let given = 0;
const held = [];
const allocate = () => { for (;;) held.push(Buffer.alloc(4_000_000, 1)); };
const answer = (job) => process.send({ id: job.id, ok: true, output: { given, pid: process.pid } });
process.on("message", (job) => { given += 1; ${body} });
process.send("ready");
`,
  );
  return pool({ processUrl: pathToFileURL(script), limits: { timeoutMs: 20_000 }, ...options });
}
const pids = () => readdirSync(folder).filter((name) => /^\d+$/.test(name));
const alive = (pid: string) => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
};

describe.each(["thread", "process"] as const)("a document as a file, isolation %s", (isolation) => {
  it("gives the bytes of the output that the value gives", async () => {
    const both = pool({ size: 2, isolation });
    for (const name of exampleNames) {
      const mapping = example(name);
      for (const { input } of mapping.fixtures) {
        const output = await both.runJson(mappingSource(mapping), bytes(JSON.stringify(input)));
        expect(text(output)).toBe(JSON.stringify(await both.run(mapping, input)));
      }
    }
  });

  it("refuses what is not JSON in UTF-8, without quoting it", async () => {
    const some = pool({ size: 1, isolation });
    for (const file of [bytes("UNH+1+ORDERS'"), new Uint8Array([0x7b, 0xff, 0x7d]), bytes("")]) {
      await expect(some.runJson(source, file)).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: "The input is not a JSON document in UTF-8.",
      });
    }
    expect(text(await some.runJson(source, bytes("{}")))).toBe('{"a":1}');
  });

  it("counts the output as it is written, where a control character takes six characters", async () => {
    const small = pool({ size: 1, isolation, limits: { maxOutputSize: 1000 } });
    const copy = mappingSource(one("text"));
    const file = (character: string) => bytes(JSON.stringify({ text: character.repeat(900) }));
    expect(text(await small.runJson(copy, file("x")))).toHaveLength(908);
    await expect(small.runJson(copy, file("\u0001"))).rejects.toMatchObject({ code: "TOO_LONG" });
  });

  it("says that a value cannot be given to a worker as it is, not that the worker failed", async () => {
    const some = pool({ size: 1, isolation });
    const nested = JSON.parse(`${"[".repeat(200_000)}${"]".repeat(200_000)}`) as unknown;
    await expect(some.run(one("1"), nested)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(await some.run(one("1"), {})).toEqual({ a: 1 });
  });
});

describe("the whole memory of a worker process", () => {
  it.runIf(linux)(
    "is limited, heap or not: the process is stopped, and the others go on",
    { timeout: 30_000 },
    async () => {
      const limited = poolOf("if (job.source.includes('hog')) allocate(); else answer(job);", {
        size: 2,
        memoryMb: 32,
        residentMb: 200,
      });
      // Another document is in the second worker all along.
      let peak = 0;
      const watch = setInterval(() => {
        for (const pid of pids()) peak = Math.max(peak, residentBytes(Number(pid)) ?? 0);
      }, 5);
      const hog = limited.run(one("'hog'"), {});
      const others = Promise.all(Array.from({ length: 50 }, () => limited.run(one("1"), {})));
      await expect(hog).rejects.toMatchObject({
        code: "OUT_OF_MEMORY",
        message: expect.stringContaining("200 MiB"),
      });
      clearInterval(watch);
      expect(await others).toHaveLength(50);
      // Stopped soon after the limit: a process that allocates takes gigabytes in a second.
      expect(peak).toBeLessThan(1000 * 1024 * 1024);
      expect(await limited.run(one("1"), {})).toMatchObject({ given: expect.any(Number) });
    },
  );

  it.runIf(linux)("is never blamed on a document that came after others", async () => {
    // The worker holds what its first document left, and grows past the limit with the second.
    const leaking = poolOf("if (given > 1) allocate(); else answer(job);", {
      size: 1,
      memoryMb: 32,
      residentMb: 200,
    });
    const first = (await leaking.run(one("1"), {})) as { pid: number };
    const second = (await leaking.run(one("2"), {})) as { pid: number; given: number };
    expect(second.given).toBe(1);
    expect(second.pid).not.toBe(first.pid);
  });

  it.runIf(linux)("makes it the first process the kernel stops when memory runs out", async () => {
    const some = poolOf("answer(job);", { size: 1 });
    const { pid } = (await some.run(one("1"), {})) as { pid: number };
    expect(readFileSync(`/proc/${pid}/oom_score_adj`, "utf8").trim()).toBe("1000");
  });
});

describe("the places of a pool", () => {
  it("are all free again after documents that had to be stopped, and no process is left", {
    timeout: 30_000,
  }, async () => {
    const stuck = poolOf("if (job.source.includes('stuck')) for (;;); else answer(job);", {
      size: 2,
      limits: { timeoutMs: 100 },
      idleMs: 0,
    });
    const hostile = Array.from({ length: 6 }, () => stuck.run(one("'stuck'"), {}));
    for (const result of await Promise.allSettled(hostile)) {
      expect(result).toMatchObject({ status: "rejected", reason: { code: "TIMEOUT" } });
    }
    const after = await Promise.all(Array.from({ length: 8 }, () => stuck.run(one("1"), {})));
    expect(new Set(after.map((output) => output["pid"])).size).toBe(2);
    expect(pids().filter(alive)).toHaveLength(2);
    await stuck.close();
    expect(pids().filter(alive)).toEqual([]);
  });

  it("are not taken again before the worker that had them has exited", {
    timeout: 30_000,
  }, async () => {
    const stuck = poolOf("for (;;);", { size: 1, limits: { timeoutMs: 50 } });
    let most = 0;
    const watch = setInterval(() => {
      most = Math.max(most, pids().filter(alive).length);
    }, 1);
    await Promise.allSettled(Array.from({ length: 5 }, () => stuck.run(one("1"), {})));
    clearInterval(watch);
    expect(pids()).toHaveLength(5);
    expect(most).toBe(1);
  });

  it("wait, when the pool closes, for a worker it has just stopped", async () => {
    const stuck = poolOf("for (;;);", { size: 1, limits: { timeoutMs: 50 } });
    await expect(stuck.run(one("1"), {})).rejects.toMatchObject({ code: "TIMEOUT" });
    await stuck.close();
    expect(pids()).toHaveLength(1);
    expect(pids().filter(alive)).toEqual([]);
  });

  it("outlive a system that refuses to start a process", async () => {
    const some = poolOf("answer(job);", { size: 1 });
    refused.spawns = 2;
    const results = await Promise.allSettled([1, 2, 3].map((n) => some.run(one(`${n}`), {})));
    expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected", "fulfilled"]);
    expect(results[0]).toMatchObject({ reason: { code: "WORKER_FAILED" } });
  });
});
