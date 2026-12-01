import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { Mapping } from "./evaluate.ts";
import { canonicalJson, createMappingPool, type MappingPool } from "./pool.ts";
import { example, exampleNames } from "./testing.ts";

const one = (expression: string): Mapping => ({ fields: { a: { expression } } });

/** A real mapping of the reference flows, as JSON, to parse again for each document. */
const ordersMapping = JSON.stringify(
  parse(
    readFileSync(
      new URL("../../../examples/flows/orders-to-csv/orders.mapping.yaml", import.meta.url),
      "utf8",
    ),
  ),
);

describe.each(["thread", "process"] as const)("createMappingPool, isolation %s", (isolation) => {
  const pool = createMappingPool({ size: 2, limits: { timeoutMs: 300 }, memoryMb: 32, isolation });
  afterAll(() => pool.close());

  it("reports the heap each running worker uses", async () => {
    await pool.run(one("1 + 1"), {});
    const heaps = await pool.heapUsed();
    expect(heaps.length).toBeGreaterThan(0);
    for (const heap of heaps) expect(heap).toBeGreaterThan(1024 * 1024);
  });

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
    // A tree of 2^22 leaves whose halves are shared: small in memory, gigabytes as JSON. The size
    // is counted by walking the tree until the budget is spent, synchronously, so the walk is
    // bounded by maxOutputSize, not by the tree. With the default 10 MB, it visits about a million
    // nodes: some 40 ms here, but more than the 300 ms (+100 ms of grace) of the shared pool on a
    // loaded CI runner, which then killed the worker and reported TIMEOUT. This test is about size,
    // not time: its own pool has a budget of 100 kB, spent in a few thousand nodes (about 1 ms),
    // and a time limit far above it, so that only TOO_LONG can end the document.
    const sized = createMappingPool({
      size: 1,
      limits: { timeoutMs: 10_000, maxOutputSize: 100_000 },
      isolation,
    });
    try {
      const tree = '$reduce([1..22], function($a, $i){ {"l": $a, "r": $a} }, 1)';
      await expect(sized.run(one(tree), {})).rejects.toMatchObject({ code: "TOO_LONG" });
      expect(await sized.run(one("3"), {})).toEqual({ a: 3 });
    } finally {
      await sized.close();
    }
  });

  // Fills 16 MiB, which a slow runner can take a few seconds over.
  it("stops a document that needs more memory than the limit", { timeout: 15_000 }, async () => {
    // A long time limit: this test is about memory, and a slow runner fills 16 MiB slowly.
    const big = createMappingPool({
      size: 1,
      memoryMb: 16,
      isolation,
      limits: { timeoutMs: 10_000 },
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

  it("fails an input that cannot be copied, and the documents after it run", async () => {
    await expect(pool.run(one("1"), { f: () => 1 })).rejects.toMatchObject({
      code: "WORKER_FAILED",
    });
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

describe("a pool of processes", () => {
  // Fills the heap of several processes one after the other, which a slow runner takes seconds over.
  it("survives documents that exhaust their memory, one after the other", {
    timeout: 15_000,
  }, async () => {
    const pool = createMappingPool({
      size: 2,
      memoryMb: 32,
      isolation: "process",
      limits: { timeoutMs: 5000 },
    });
    try {
      const exhausting = [
        "$count($sort([1..1000000], function($a, $b){ $a < $b }))",
        "$count($keys($merge([1..999999].{$string($): 1})))",
      ];
      for (let round = 0; round < 3; round++) {
        const results = await Promise.allSettled(exhausting.map((e) => pool.run(one(e), {})));
        for (const result of results) {
          expect(result).toMatchObject({ status: "rejected", reason: { code: "OUT_OF_MEMORY" } });
        }
      }
      expect(await pool.run(one("1 + 1"), {})).toEqual({ a: 2 });
    } finally {
      await pool.close();
    }
  });
});

describe("the end of a worker process that ran out of memory", () => {
  // V8 prints "heap out of memory" first, then a native stack trace of as many lines as it has frames,
  // each with the path of `node`: a long trace must not hide the first line.
  it("is OUT_OF_MEMORY whatever the length of what V8 prints after the message", async () => {
    const folder = mkdtempSync(join(tmpdir(), "libredi-fake-worker-"));
    const script = join(folder, "worker.mjs");
    writeFileSync(
      script,
      `process.on("message", () => {
  process.stderr.write("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\\n");
  process.stderr.write(" 1: 0x13d6cd2  [/usr/local/bin/node]\\n".repeat(2000));
  process.kill(process.pid, "SIGABRT");
});
process.send("ready");
`,
    );
    const pool = createMappingPool({
      size: 1,
      isolation: "process",
      processUrl: pathToFileURL(script),
    });
    try {
      await expect(pool.run(one("1"), {})).rejects.toMatchObject({ code: "OUT_OF_MEMORY" });
    } finally {
      await pool.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("is WORKER_FAILED when the process was aborted for another reason", async () => {
    const folder = mkdtempSync(join(tmpdir(), "libredi-fake-worker-"));
    const script = join(folder, "worker.mjs");
    writeFileSync(
      script,
      `process.on("message", () => {
  process.stderr.write("something else went wrong\\n");
  process.kill(process.pid, "SIGABRT");
});
process.send("ready");
`,
    );
    const pool = createMappingPool({
      size: 1,
      isolation: "process",
      processUrl: pathToFileURL(script),
    });
    try {
      await expect(pool.run(one("1"), {})).rejects.toMatchObject({ code: "WORKER_FAILED" });
    } finally {
      await pool.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("idle workers", () => {
  /** The workers alive, counted by asking each for its heap. */
  const alive = async (pool: MappingPool) => (await pool.heapUsed()).length;
  const until = async (done: () => Promise<boolean>) => {
    for (let waited = 0; waited < 8000 && !(await done()); waited += 25) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };

  it("starts a process when a document needs one, stops it when it is idle, and starts another for the next", async () => {
    const pool = createMappingPool({ size: 1, isolation: "process", idleMs: 400 });
    try {
      expect(await alive(pool)).toBe(0);
      expect(await pool.run(one("1"), {})).toEqual({ a: 1 });
      expect(await alive(pool)).toBe(1);
      await until(async () => (await alive(pool)) === 0);
      expect(await alive(pool)).toBe(0);
      expect(await pool.run(one("2"), {})).toEqual({ a: 2 });
      expect(await alive(pool)).toBe(1);
    } finally {
      await pool.close();
    }
  });

  it("does not stop a worker that has work, however short the idle time", async () => {
    const pool = createMappingPool({ size: 1, isolation: "process", idleMs: 20 });
    try {
      // The worker is idle for an instant between two documents, then busy for longer than idleMs.
      await pool.run(one("1"), {});
      const slow = one("$count([1..50000].$string($))");
      expect(await pool.run(slow, {})).toEqual({ a: 50000 });
      expect(await pool.run(slow, {})).toEqual({ a: 50000 });
    } finally {
      await pool.close();
    }
  });

  it("does not stop a worker that it is waiting for an answer from", {
    timeout: 10_000,
  }, async () => {
    // A worker that answers the question about its heap slowly, much later than idleMs: if the pool
    // stopped it meanwhile, the answer would never come and the pool would wait for ever.
    const folder = mkdtempSync(join(tmpdir(), "libredi-fake-worker-"));
    const script = join(folder, "worker.mjs");
    writeFileSync(
      script,
      `process.on("message", (message) => {
  if (message === "heap") setTimeout(() => process.send({ heap: 123 }), 300);
  else process.send({ id: message.id, ok: true, output: { a: 1 } });
});
process.send("ready");
`,
    );
    const pool = createMappingPool({
      size: 1,
      isolation: "process",
      idleMs: 50,
      processUrl: pathToFileURL(script),
    });
    try {
      expect(await pool.run(one("1"), {})).toEqual({ a: 1 });
      expect(await pool.heapUsed()).toEqual([123]);
    } finally {
      await pool.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("keeps its workers for ever when idleMs is 0", async () => {
    const pool = createMappingPool({ size: 1, isolation: "process", idleMs: 0 });
    try {
      await pool.run(one("1"), {});
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await alive(pool)).toBe(1);
    } finally {
      await pool.close();
    }
  });

  it("does not keep the process of its caller alive once it is idle, and stops cleanly", async () => {
    const pool = createMappingPool({ size: 2, isolation: "process", idleMs: 30 });
    await Promise.all([pool.run(one("1"), {}), pool.run(one("2"), {})]);
    await until(async () => (await alive(pool)) === 0);
    expect(await alive(pool)).toBe(0);
    await pool.close();
  });
});

describe("workerUrl", () => {
  it("runs the worker script it is given, as a bundled service places it", async () => {
    const pool = createMappingPool({ size: 1, workerUrl: new URL("./worker.ts", import.meta.url) });
    try {
      const mapping: Mapping = { fields: { id: { expression: "number" } } };
      expect(await pool.run(mapping, { number: "42" })).toEqual({ id: "42" });
    } finally {
      await pool.close();
    }
  });
});

describe("the key of a mapping", () => {
  // A worker that answers with the key of each job: the key names the compiled copy it keeps.
  const keyWorker = new URL(
    `data:text/javascript,${encodeURIComponent(`
      import { parentPort } from "node:worker_threads";
      parentPort.on("message", (job) => parentPort.postMessage({ id: job.id, ok: true, output: { key: job.key } }));
      parentPort.postMessage("ready");
    `)}`,
  );

  it("is the SHA-256 of the canonical JSON, the same for a mapping parsed again or with its keys in another order", async () => {
    const pool = createMappingPool({ size: 1, workerUrl: keyWorker });
    try {
      const text = JSON.stringify(one("n * 2"));
      const keys = new Set();
      for (let n = 0; n < 50; n++) {
        keys.add((await pool.run(JSON.parse(text) as Mapping, {}))["key"]);
      }
      const fields = { a: { expression: "n * 2" } };
      keys.add((await pool.run({ formatVersion: 1, fields } as Mapping, {}))["key"]);
      keys.add((await pool.run({ fields, formatVersion: 1 } as Mapping, {}))["key"]);
      expect(keys.size).toBe(2); // one("n * 2"), and the same with formatVersion in any order
      const [key] = keys;
      expect(key).toBe(
        createHash("sha256")
          .update(canonicalJson(one("n * 2")))
          .digest("hex"),
      );
      const other = await pool.run(one("n * 3"), {});
      expect(keys.has(other["key"])).toBe(false);
    } finally {
      await pool.close();
    }
  });

  it("sorts the keys of every object, at every depth, and keeps arrays in order", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[2,{"x":2,"y":1}]},"b":1}',
    );
  });
});

// What a worker keeps compiled is counted, not its heap: the heap depends on when the garbage
// collector runs and on the load of the machine (#339), the count does not. Threads and processes
// keep the same cache (serve.ts), and answer the same request.
describe.each(["thread", "process"] as const)(
  "the cache of a worker, isolation %s",
  (isolation) => {
    it("keeps a worker within its memory over 400 requests of the same mapping, each parsed again", {
      timeout: 60_000,
    }, async () => {
      // Before the key named the content, each copy was compiled and kept, and the 179th ran out of
      // the 128 MiB of the worker: the run below then failed with OUT_OF_MEMORY.
      const pool = createMappingPool({ size: 1, isolation });
      try {
        for (let n = 1; n <= 400; n++) {
          await pool.run(JSON.parse(ordersMapping) as Mapping, {});
          if (n % 50 === 0) expect(await pool.compiledMappings()).toEqual([1]);
        }
      } finally {
        await pool.close();
      }
    });

    it("forgets the compilation of the least recently used mappings beyond a few dozen", {
      timeout: 60_000,
    }, async () => {
      const pool = createMappingPool({ size: 1, isolation });
      try {
        const base = JSON.parse(ordersMapping) as Mapping & { name: string };
        const kept: number[] = [];
        for (let n = 1; n <= 300; n++) {
          // A distinct mapping each time: the name is part of the content.
          await pool.run({ ...base, name: `orders ${n}` } as Mapping, {});
          if (n % 50 === 0) kept.push(...(await pool.compiledMappings()));
        }
        // One worker throughout, which keeps the 32 it used last and no more (serve.ts).
        expect(kept).toEqual([32, 32, 32, 32, 32, 32]);
        // The one used again is kept, the least recently used is compiled again.
        await pool.run({ ...base, name: "orders 300" } as Mapping, {});
        expect(await pool.compiledMappings()).toEqual([32]);
      } finally {
        await pool.close();
      }
    });
  },
);
