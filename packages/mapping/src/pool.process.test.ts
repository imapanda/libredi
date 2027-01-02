import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  createMappingPool,
  type MappingPool,
  mappingSource,
  type PoolOptions,
  timeFor,
} from "./pool.ts";
import { residentBytes } from "./resident.ts";
import { example, exampleNames } from "./testing.ts";

/** How long a test waits for what should come at once: a runner may be very busy. */
const SOON = { timeout: 10_000 };

/*
 * What the pool guarantees of its workers whatever runs in them: these tests give it workers of
 * their own, which do on purpose what no mapping should get to do.
 */

const refused = vi.hoisted(() => ({ spawns: 0 }));
/** How long a process takes to end once it is killed: it may have gigabytes to give back. */
const dying = vi.hoisted(() => ({ ms: 0 }));
/** The processes the pools started, by pid. */
const started = vi.hoisted(() => [] as number[]);
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return {
    ...real,
    // The system refuses a process, as it does when it has no memory left: an exception of `fork`.
    fork: (...given: Parameters<typeof real.fork>) => {
      if (refused.spawns === 0) {
        const child = real.fork(...given);
        started.push(child.pid ?? 0);
        const kill = child.kill.bind(child);
        child.kill = (signal) => {
          if (dying.ms === 0) return kill(signal);
          setTimeout(() => kill(signal), dying.ms);
          return true;
        };
        return child;
      }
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
  dying.ms = 0;
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
  started.length = 0;
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function pool(options: PoolOptions): MappingPool {
  const created = createMappingPool({ isolation: "process", ...options });
  pools.push(created);
  return created;
}

/**
 * A pool whose workers run `body` for each job, with `given` the number of jobs of this worker so
 * far.
 */
function poolOf(body: string, options: PoolOptions = {}): MappingPool {
  const script = join(folder, "worker.mjs");
  writeFileSync(
    script,
    `let given = 0;
const held = [];
const allocate = () => { for (;;) held.push(Buffer.alloc(4_000_000, 1)); };
const answer = (job) => process.send({ id: job.id, ok: true, output: { given, pid: process.pid } });
process.on("message", (job) => { given += 1; ${body} });
process.send("ready");
`,
  );
  return pool({ processUrl: pathToFileURL(script), limits: { timeoutMs: 20_000 }, ...options });
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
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
        for (const pid of started) peak = Math.max(peak, residentBytes(pid) ?? 0);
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

  it("does not end a document whose worker was killed from outside: it runs again, once", async () => {
    const killed = poolOf(
      "if (job.source.includes('crash')) process.abort(); else if (given === 1 && job.source.includes('hold')) setTimeout(() => answer(job), 300); else answer(job);",
      { size: 1 },
    );
    const held = killed.run(one("'hold'"), {});
    await vi.waitFor(() => expect(started).toHaveLength(1), SOON);
    await new Promise((resolve) => setTimeout(resolve, 150));
    process.kill(started[0] as number, "SIGKILL");
    expect(await held).toMatchObject({ given: 1, pid: started[1] });
    // A document that ends every worker it is given to ends two, and is given up.
    await expect(killed.run(one("'crash'"), {})).rejects.toMatchObject({ code: "WORKER_FAILED" });
    expect(started.length).toBeLessThanOrEqual(4);
    expect(await killed.run(one("1"), {})).toMatchObject({ given: 1 });
  });

  it.runIf(linux)("makes it the first process the kernel stops when memory runs out", async () => {
    const some = poolOf("answer(job);", { size: 1 });
    const { pid } = (await some.run(one("1"), {})) as { pid: number };
    expect(readFileSync(`/proc/${pid}/oom_score_adj`, "utf8").trim()).toBe("1000");
  });
});

describe("what a pool says of its workers", () => {
  it("counts them by what they do, and tells why each one ended", async () => {
    const ended: string[] = [];
    const errors: string[] = [];
    let answers = 0;
    const told = poolOf(
      "if (job.source.includes('stuck')) for (;;); else if (job.source.includes('crash')) process.abort(); else if (job.source.includes('hog')) allocate(); else answer(job);",
      {
        size: 1,
        memoryMb: 32,
        residentMb: 200,
        limits: { timeoutMs: 1000 },
        idleMs: 100,
        onWorkerEnd: (reason, error) => {
          ended.push(reason);
          if (reason === "failed") errors.push(error?.message ?? "");
        },
        onAnswer: () => {
          answers += 1;
        },
      },
    );
    expect(told.workers()).toEqual({ busy: 0, idle: 0, stopping: 0 });
    const first = told.run(one("1"), {});
    expect(told.workers()).toEqual({ busy: 1, idle: 0, stopping: 0 });
    await first;
    expect(told.workers()).toEqual({ busy: 0, idle: 1, stopping: 0 });
    await vi.waitFor(() => expect(ended).toEqual(["idle"]), SOON);
    await expect(told.run(one("'stuck'"), {})).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(told.workers()).toEqual({ busy: 0, idle: 0, stopping: 1 });
    await expect(told.run(one("'crash'"), {})).rejects.toMatchObject({ code: "WORKER_FAILED" });
    if (linux)
      await expect(told.run(one("'hog'"), {})).rejects.toMatchObject({ limit: "residentMb" });
    // Twice for the crash: the document ran again in a new worker.
    expect(ended).toEqual(["idle", "time", "failed", "failed", ...(linux ? ["memory"] : [])]);
    expect(errors).toEqual(Array(2).fill("The worker process exited with SIGABRT."));
    expect(answers).toBe(1);
  });
});

describe("the time of a document", () => {
  it("is its own when its caller gives it one, for the worker and for the pool", async () => {
    // The worker answers by itself, if it is given the time to; then a single step, which only the pool
    // can stop.
    const patient = pool({ size: 1, limits: { timeoutMs: 20_000 }, graceMs: 20_000 });
    const some = pool({ size: 1, limits: { timeoutMs: 20_000 } });
    const looping = mappingSource(one("($f := function($n){ $f($n) }; $f(1))"));
    const stuck = mappingSource(one(`$match("${"a".repeat(40)}!", /(a+)+$/)`));
    for (const [from, endless, field] of [
      [patient, looping, "a"],
      [some, stuck, null],
    ] as const) {
      await expect(from.runJson(endless, bytes("{}"), { timeoutMs: 100 })).rejects.toMatchObject({
        code: "TIMEOUT",
        field,
        message: expect.stringContaining("longer than 100 ms"),
      });
    }
    await expect(some.runJson(looping, bytes("{}"), { timeoutMs: 0 })).rejects.toThrow(RangeError);
    const short = pool({ size: 1, limits: { timeoutMs: 20 } });
    const long = mappingSource(one("$count([1..300000].$string($))"));
    await expect(short.runJson(long, bytes("{}"))).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(text(await short.runJson(long, bytes("{}"), { timeoutMs: 20_000 }))).toBe(
      '{"a":300000}',
    );
  });

  it.runIf(linux)(
    "is what the processor gives it: a machine that stops for a while costs it nothing",
    {
      timeout: 20_000,
    },
    async () => {
      const slow = pool({ size: 1, limits: { timeoutMs: 200 } });
      await slow.run(one("1"), {});
      const [pid] = started as [number];
      // The worker is not run for three times its limit, as on a machine with too much to do.
      process.kill(pid, "SIGSTOP");
      const document = slow.run(one("$count([1..1000].$string($))"), {});
      await new Promise((resolve) => setTimeout(resolve, 900));
      process.kill(pid, "SIGCONT");
      expect(await document).toEqual({ a: 1000 });
      expect(started).toHaveLength(1);
    },
  );

  // Of a thread, the pool knows only what the clock says.
  it.each(["thread", "process"] as const)(
    "ends when its caller stops waiting for it, whatever time it has left, isolation %s",
    async (isolation) => {
      const some = pool({ size: 1, isolation, limits: { timeoutMs: 20_000 } });
      const looping = mappingSource(one("($f := function($n){ $f($n) }; $f(1))"));
      await some.runJson(source, bytes("{}"));
      const until = performance.now() + 200;
      // Its time is not over: it may be sent again, which a TIMEOUT would forbid.
      await expect(some.runJson(looping, bytes("{}"), { until })).rejects.toMatchObject({
        code: "WORKER_FAILED",
      });
      expect(performance.now()).toBeGreaterThanOrEqual(until - 1);
      expect(text(await some.runJson(source, bytes("{}")))).toBe('{"a":1}');
    },
  );

  it("is not begun for a caller that has stopped waiting", async () => {
    const slow = poolOf("setTimeout(() => answer(job), 300);", { size: 1 });
    const first = slow.runJson(source, bytes("{}"));
    const until = performance.now() + 50;
    await expect(slow.runJson(source, bytes("{}"), { until })).rejects.toMatchObject({
      code: "WORKER_FAILED",
      message: "No worker was free before the document was given up.",
    });
    await first;
    // The worker was not stopped for it.
    expect(started).toHaveLength(1);
    expect(slow.workers()).toMatchObject({ idle: 1, stopping: 0 });
  });

  it("is in proportion to its size, and whole for a small one", () => {
    const mib = 1024 * 1024;
    expect([0, 1000, mib].map((size) => timeFor(size, 1000))).toEqual([1000, 1000, 1000]);
    expect(timeFor(2.5 * mib, 1000)).toBe(2500);
    expect(timeFor(8 * mib)).toBe(8000);
  });

  it.runIf(linux)(
    "is not over because the machine stopped for a second, however short it is",
    async () => {
      const short = pool({ size: 1, limits: { timeoutMs: 20 } });
      await short.run(one("1"), {});
      process.kill(started[0] as number, "SIGSTOP");
      const document = short.run(one("2"), {});
      await new Promise((resolve) => setTimeout(resolve, 1000));
      process.kill(started[0] as number, "SIGCONT");
      expect(await document).toEqual({ a: 2 });
    },
  );

  it.runIf(linux)("does not last for ever by the clock: the document is given back", async () => {
    const stopped = pool({ size: 1, limits: { timeoutMs: 50 }, longestMs: 300 });
    await stopped.run(one("1"), {});
    process.kill(started[0] as number, "SIGSTOP");
    const document = stopped.run(one("2"), {});
    await expect(document).rejects.toMatchObject({
      code: "WORKER_FAILED",
      message: "The machine did not give the document its time within 300 ms.",
    });
    expect(await stopped.run(one("2"), {})).toEqual({ a: 2 });
  });
});

describe("the places of a pool", () => {
  it("tell the caller of a document when a worker starts on it, not when it is given", async () => {
    const slow = poolOf("setTimeout(() => answer(job), 100);", { size: 1 });
    const starts: string[] = [];
    const first = slow.runJson(source, bytes("{}"), { onStart: () => starts.push("first") });
    const second = slow.runJson(source, bytes("{}"), { onStart: () => starts.push("second") });
    await vi.waitFor(() => expect(starts).toEqual(["first"]), { interval: 5, ...SOON });
    await first;
    await second;
    expect(starts).toEqual(["first", "second"]);
  });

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
    expect(started.filter(alive)).toHaveLength(2);
    await stuck.close();
    expect(started.filter(alive)).toEqual([]);
  });

  it("are not taken again before the worker that had them has exited", {
    timeout: 30_000,
  }, async () => {
    dying.ms = 100;
    const stuck = poolOf("for (;;);", { size: 1, limits: { timeoutMs: 50 } });
    let most = 0;
    const watch = setInterval(() => {
      most = Math.max(most, started.filter(alive).length);
    }, 1);
    // Each comes as the worker of the one before is being stopped.
    for (let i = 0; i < 5; i++) {
      await expect(stuck.run(one("1"), {})).rejects.toMatchObject({ code: "TIMEOUT" });
    }
    clearInterval(watch);
    expect(started).toHaveLength(5);
    expect(most).toBe(1);
  });

  it("wait, when the pool closes, for a worker it has just stopped", async () => {
    dying.ms = 100;
    const stuck = poolOf("for (;;);", { size: 1, limits: { timeoutMs: 50 } });
    await expect(stuck.run(one("1"), {})).rejects.toMatchObject({ code: "TIMEOUT" });
    await stuck.close();
    expect(started).toHaveLength(1);
    expect(started.filter(alive)).toEqual([]);
  });

  it("outlive a system that refuses to start a process", async () => {
    const some = poolOf("answer(job);", { size: 1 });
    refused.spawns = 2;
    const results = await Promise.allSettled([1, 2, 3].map((n) => some.run(one(`${n}`), {})));
    expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected", "fulfilled"]);
    expect(results[0]).toMatchObject({ reason: { code: "WORKER_FAILED" } });
  });
});
