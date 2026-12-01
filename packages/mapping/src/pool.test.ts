import { afterAll, describe, expect, it, vi } from "vitest";
import type { Mapping } from "./evaluate.ts";
import { createMappingPool } from "./pool.ts";
import { example, exampleNames } from "./testing.ts";

const one = (expression: string): Mapping => ({ fields: { a: { expression } } });

describe.each(["process", "thread"] as const)("createMappingPool, in a %s", (isolation) => {
  const pool = createMappingPool({ size: 2, limits: { timeoutMs: 300 }, memoryMb: 32, isolation });
  afterAll(() => pool.close());

  it("runs the fixtures of the examples", async () => {
    for (const name of exampleNames) {
      const mapping = example(name);
      for (const fixture of mapping.fixtures) {
        expect(await pool.run(mapping, fixture.input), fixture.name).toEqual(fixture.expected);
      }
    }
  });

  it("runs documents side by side, each with its own result", async () => {
    const mapping = one("n * 2");
    const outputs = await Promise.all(
      Array.from({ length: 20 }, (_, n) => pool.run(mapping, { n })),
    );
    expect(outputs).toEqual(Array.from({ length: 20 }, (_, n) => ({ a: n * 2 })));
  });

  it("rejects $eval", async () => {
    await expect(pool.run(one('$eval("1 + 1")'), {})).rejects.toMatchObject({
      name: "MappingError",
      code: "UNAVAILABLE_FUNCTION",
      field: "a",
    });
  });

  it("stops a runaway expression after the time limit", async () => {
    await expect(pool.run(one("($f := function($n){ $f($n) }; $f(1))"), {})).rejects.toMatchObject({
      code: "TIMEOUT",
    });
  });

  it("terminates a worker stuck in one step, and goes on with a new one", async () => {
    // A regular expression that backtracks: JSONata never gets to check the time.
    const stuck = one('$match("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!", /(a+)+$/)');
    const started = Date.now();
    const [result, other] = await Promise.allSettled([pool.run(stuck, {}), pool.run(one("1"), {})]);
    expect(result).toMatchObject({ status: "rejected", reason: { code: "TIMEOUT" } });
    expect(other).toEqual({ status: "fulfilled", value: { a: 1 } });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(await pool.run(one("2"), {})).toEqual({ a: 2 });
  });

  it("stops a recursion that is too deep", async () => {
    const deep = one("($f := function($n){ $n = 0 ? 0 : 1 + $f($n - 1) }; $f(100000))");
    await expect(pool.run(deep, {})).rejects.toMatchObject({ code: "TOO_DEEP" });
  });

  it("refuses to build a huge string in one step, which would abort the process", async () => {
    await expect(pool.run(one('$pad("", 500000000)'), {})).rejects.toMatchObject({
      code: "TOO_LONG",
    });
    const doubling =
      '($f := function($s, $n){ $n = 0 ? $s : $f($s & $s, $n - 1) }; $length($f("aaaa", 26)))';
    await expect(pool.run(one(doubling), {})).rejects.toMatchObject({ code: "TOO_LONG" });
  });

  it("refuses an output too large as JSON instead of aborting the process", async () => {
    const tree = '$reduce([1..22], function($a, $i){ {"l": $a, "r": $a} }, 1)';
    await expect(pool.run(one(tree), {})).rejects.toMatchObject({ code: "TOO_LONG" });
    expect(await pool.run(one("3"), {})).toEqual({ a: 3 });
  });

  // Fills 16 MiB, which a slow runner can take a few seconds over.
  it("stops a document that needs more memory than the limit", { timeout: 15_000 }, async () => {
    // The time limit is long, so that what ends the document is the heap and not the clock: a worker
    // that is close to its limit spends its time collecting garbage, slowly on a busy machine.
    const big = createMappingPool({
      size: 1,
      memoryMb: 16,
      isolation,
      limits: { timeoutMs: 30_000 },
    });
    try {
      await expect(
        big.run(one("$count($keys($merge([1..999999].{$string($): 1})))"), {}),
      ).rejects.toMatchObject({ code: "OUT_OF_MEMORY" });
      expect(await big.run(one("1"), {})).toEqual({ a: 1 });
    } finally {
      await big.close();
    }
  });

  it("reads a mapping when first given", async () => {
    const mapping = { fields: { a: { expression: "1" } } };
    expect(await pool.run(mapping, {})).toEqual({ a: 1 });
    mapping.fields.a.expression = "2";
    expect(await pool.run(mapping, {})).toEqual({ a: 1 });
  });

  it("fails an input that cannot be sent, and the documents after it run", async () => {
    // A thread copies the input by structured clone, which refuses a function; a process sends it as
    // JSON, which refuses what JSON has no value for: a circular object, a BigInt.
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    const unsendable = isolation === "thread" ? { f: () => 1 } : circular;
    await expect(pool.run(one("1"), unsendable)).rejects.toMatchObject({ code: "WORKER_FAILED" });
    if (isolation === "process") {
      await expect(pool.run(one("1"), { big: 10n })).rejects.toMatchObject({
        code: "WORKER_FAILED",
      });
    }
    expect(await pool.run(one("1"), {})).toEqual({ a: 1 });
  });

  it("refuses work once closed", async () => {
    const closing = createMappingPool({ size: 1, isolation });
    const queued = expect(closing.run(one("1"), {})).rejects.toMatchObject({
      code: "WORKER_FAILED",
    });
    await closing.close();
    await queued;
    await expect(closing.run(one("1"), {})).rejects.toMatchObject({ code: "WORKER_FAILED" });
  });
});

/** Whether a process is still there. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("a pool of processes", () => {
  it("is what a pool is by default, and says so", async () => {
    const pool = createMappingPool({ size: 1 });
    try {
      expect(pool.isolation).toBe("process");
      await pool.run(one("1"), {});
      expect(pool.pids).toHaveLength(1);
      expect(pool.pids[0]).not.toBe(process.pid);
    } finally {
      await pool.close();
    }
    expect(createMappingPool({ size: 1, isolation: "thread" }).isolation).toBe("thread");
  });

  it("stops its processes when it is closed, and one that runs away when its time is up", async () => {
    const pool = createMappingPool({ size: 1, limits: { timeoutMs: 100 }, isolation: "process" });
    await pool.run(one("1"), {});
    const [first] = pool.pids;
    if (first === undefined) throw new Error("no worker");
    // A step that never ends: JSONata cannot stop it, the pool kills the process that runs it.
    await expect(
      pool.run(one('$match("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!", /(a+)+$/)'), {}),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    await vi.waitFor(() => expect(alive(first)).toBe(false), { timeout: 3000 });
    expect(await pool.run(one("2"), {})).toEqual({ a: 2 });
    const [second] = pool.pids;
    if (second === undefined) throw new Error("no worker");
    expect(second).not.toBe(first);
    await pool.close();
    expect(pool.pids).toEqual([]);
    await vi.waitFor(() => expect(alive(second)).toBe(false), { timeout: 3000 });
  });

  it("sees the input as JSON, which is what the browser preview sees", async () => {
    const pool = createMappingPool({ size: 1, isolation: "process" });
    try {
      // What JSON has no value for is not there (a function), a Date is its ISO text.
      const output = await pool.run(
        {
          fields: {
            n: { expression: "n" },
            f: { expression: "$exists(f)" },
            d: { expression: "d" },
          },
        },
        { n: 2, f: () => 1, d: new Date(Date.UTC(2020, 0, 1)) },
      );
      expect(output).toEqual({ n: 2, f: false, d: "2020-01-01T00:00:00.000Z" });
    } finally {
      await pool.close();
    }
  });

  // Each of these starts a process, fills its heap until V8 aborts it, and starts the next.
  it("outlives 20 documents in a row that exhaust the memory of their worker (issue #233)", {
    timeout: 60_000,
  }, async () => {
    // A long time limit: what ends each document is the heap, not the clock (see above).
    const pool = createMappingPool({
      size: 1,
      memoryMb: 16,
      isolation: "process",
      limits: { timeoutMs: 30_000 },
    });
    try {
      const outcomes: string[] = [];
      for (let i = 0; i < 20; i += 1) {
        // The first is the expression of the issue, which aborted a pool of threads, and with it the
        // process that held it, in two runs out of six.
        const expression =
          i === 0
            ? "$count($sort([1..1000000], function($a, $b) { $a < $b }))"
            : "$count($keys($merge([1..999999].{$string($): 1})))";
        await pool.run(one(expression), {}).then(
          () => outcomes.push("answered"),
          (error: { code?: string }) => outcomes.push(error.code ?? "?"),
        );
      }
      // The parent is here, and every document said that it needed too much memory.
      expect(outcomes).toEqual(Array(20).fill("OUT_OF_MEMORY"));
      expect(await pool.run(one("1 + 1"), {})).toEqual({ a: 2 });
    } finally {
      await pool.close();
    }
  });

  it("starts its processes when a document needs one, and retires them when they are idle", async () => {
    const pool = createMappingPool({ size: 2, isolation: "process", idleMs: 40 });
    try {
      expect(pool.workers).toBe(0);
      await Promise.all([pool.run(one("1"), {}), pool.run(one("2"), {})]);
      expect(pool.workers).toBe(2);
      await vi.waitFor(() => expect(pool.workers).toBe(0), { timeout: 3000 });
      expect(await pool.run(one("3"), {})).toEqual({ a: 3 });
      expect(pool.workers).toBe(1);
    } finally {
      await pool.close();
    }
    expect(pool.workers).toBe(0);
  });

  it("keeps a worker that has work, however long its idle period", async () => {
    const pool = createMappingPool({ size: 1, isolation: "process", idleMs: 30 });
    try {
      for (let i = 0; i < 5; i += 1) {
        expect(await pool.run(one(String(i)), {})).toEqual({ a: i });
      }
    } finally {
      await pool.close();
    }
  });
});
