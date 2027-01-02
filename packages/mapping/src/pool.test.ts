import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { confine } from "./confine.ts";
import { compileMapping, type Mapping } from "./evaluate.ts";
import { createMappingPool, type MappingPool } from "./pool.ts";
import { example, exampleNames } from "./testing.ts";

/** The processes this one has started and that have not ended, as Node.js holds them. */
const children = (): string[] =>
  process.getActiveResourcesInfo().filter((name) => name === "ProcessWrap");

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
      code: "INVALID_INPUT",
    });
    expect(await pool.run(one("1"), {})).toEqual({ a: 1 });
  });

  it("refuses an input that is not JSON data, as the browser preview would never see it", async () => {
    const cycle: Record<string, unknown> = { a: 1 };
    cycle["self"] = cycle;
    const holes = new Array<number>(2);
    const cases: [unknown, string][] = [
      [cycle, "the input.self contains itself"],
      [{ when: new Date(0) }, "the input.when is a Date"],
      [{ codes: new Map() }, "the input.codes is a Map"],
      [{ n: 10n }, "the input.n is a bigint"],
      [{ n: Number.NaN }, "the input.n is NaN"],
      [{ list: holes }, "the input.list[1] is missing"],
      [() => 1, "the input is a function"],
    ];
    for (const [input, message] of cases) {
      await expect(pool.run(one("1"), input)).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: `The input is not JSON data: ${message}.`,
      });
    }
    const shared = { x: 1 };
    expect(
      await pool.run(one("$count(list)"), { list: [shared, shared], skipped: undefined }),
    ).toEqual({
      a: 2,
    });
  });

  it("refuses a document at once when too many are waiting", async () => {
    const busy = createMappingPool({ size: 1, maxQueue: 1, limits: { timeoutMs: 300 } });
    try {
      const slow = one("($f := function($n){ $f($n) }; $f(1))");
      const first = busy.run(slow, {});
      const second = busy.run(one("1"), {});
      await expect(busy.run(one("2"), {})).rejects.toMatchObject({ code: "BUSY" });
      await expect(first).rejects.toMatchObject({ code: "TIMEOUT" });
      expect(await second).toEqual({ a: 1 });
    } finally {
      await busy.close();
    }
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

  it("makes every caller of close wait until its workers have exited", async () => {
    const closing = createMappingPool({ size: 1, isolation });
    expect(await closing.run(one("1 + 1"), {})).toEqual({ a: 2 });
    // The translator closes its pool when its server closes, and its shutdown waits for the pool
    // again: the second call must not resolve before the worker the first one stops has exited.
    let stopped = false;
    const first = closing.close().then(() => {
      stopped = true;
    });
    await closing.close();
    expect(stopped).toBe(true);
    await first;
  });
});

describe.each(["thread", "process"] as const)(
  "a document after one that failed, in a %s",
  (isolation) => {
    it("has its whole time: nothing of the one before is left running", async () => {
      // The second member of the object never ends, and the first has failed: the worker used to
      // go on with it for the rest of the time limit, which the next document then lost.
      const pool = createMappingPool({ size: 1, isolation, limits: { timeoutMs: 10_000 } });
      try {
        const endless = "($f := function($n){ $f($n) }; $f(1))";
        await pool.run(one("1"), {});
        await expect(
          pool.run(one(`{"a": $error("no"), "b": ${endless}}`), {}),
        ).rejects.toMatchObject({ code: "EXPRESSION_FAILED" });
        const started = Date.now();
        expect(await pool.run(one("2"), {})).toEqual({ a: 2 });
        expect(Date.now() - started).toBeLessThan(5_000);
      } finally {
        await pool.close();
      }
    }, 30_000);
  },
);

describe("what a worker process can reach", () => {
  /** A worker that answers a job with what trying each way out of it gave. */
  const probe = `
    const tried = {};
    const attempt = async (name, reach) => {
      try { await reach(); tried[name] = "reached"; } catch (error) { tried[name] = error.code ?? error.name; }
    };
    process.on("message", async (job) => {
      const fs = await import("node:fs");
      await attempt("read", () => fs.readFileSync("/etc/hostname"));
      await attempt("list", () => fs.readdirSync("/"));
      await attempt("write", () => fs.writeFileSync(job.input.file, "x"));
      await attempt("spawn", async () => (await import("node:child_process")).execFileSync("/bin/true"));
      await attempt("thread", async () => new (await import("node:worker_threads")).Worker("1", { eval: true }));
      await attempt("code", () => new Function("return 1")());
      await attempt("connect", async () => {
        const socket = (await import("node:net")).connect(job.input.port, "127.0.0.1");
        await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
      });
      tried.environment = Object.keys(process.env);
      process.send({ id: job.id, ok: true, output: tried });
    });
    process.send("ready");
  `;

  it("is its own code: no file, process, thread, code from text, network or environment", async () => {
    const folder = mkdtempSync(join(tmpdir(), "libredi-confined-"));
    const script = join(folder, "probe.mjs");
    writeFileSync(script, probe);
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const pool = createMappingPool({
      size: 1,
      isolation: "process",
      processUrl: pathToFileURL(script),
      limits: { timeoutMs: 10_000 },
    });
    process.env["LIBREDI_TEST_SECRET"] = "fictitious";
    try {
      const output = await pool.run(one("1"), { file: join(folder, "out"), port });
      const denied = "ERR_ACCESS_DENIED";
      expect(output).toMatchObject({
        read: denied,
        list: denied,
        write: denied,
        spawn: denied,
        thread: denied,
        code: "EvalError",
        environment: ["LIBREDI_MAPPING_LIMITS"],
      });
      // The permission model covers the network from Node.js 25: the repository runs 26.
      if (Number(process.versions.node.split(".")[0]) >= 25) {
        expect(output["connect"]).toBe(denied);
      }
    } finally {
      delete process.env["LIBREDI_TEST_SECRET"];
      await pool.close();
      server.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("takes from the process what would act on another one, and it still answers", async () => {
    const target = { kill: () => true, _debugProcess: () => {}, report: {}, send: () => true };
    confine(target);
    expect(target.kill).toBeUndefined();
    expect(target._debugProcess).toBeUndefined();
    expect(target.report).toBeUndefined();
    expect(target.send).toBeDefined();
    expect(() => Object.defineProperty(target, "kill", { value: () => true })).toThrow(TypeError);
  });

  it("gives a thread no environment either", async () => {
    const script = `
      import { parentPort } from "node:worker_threads";
      parentPort.on("message", (job) =>
        parentPort.postMessage({ id: job.id, ok: true, output: { environment: Object.keys(process.env) } }));
      parentPort.postMessage("ready");
    `;
    const workerUrl = new URL(`data:text/javascript,${encodeURIComponent(script)}`);
    const pool = createMappingPool({ size: 1, workerUrl });
    try {
      expect(await pool.run(one("1"), {})).toEqual({ environment: [] });
    } finally {
      await pool.close();
    }
  });
});

describe("close", () => {
  it("waits for the workers it was already stopping, not only for those at work", async () => {
    const folder = mkdtempSync(join(tmpdir(), "libredi-ending-"));
    const script = join(folder, "stuck.mjs");
    // Never answers: the pool ends it once the time is over.
    writeFileSync(script, `process.on("message", () => { for (;;); }); process.send("ready");`);
    const pool = createMappingPool({
      size: 1,
      isolation: "process",
      processUrl: pathToFileURL(script),
      limits: { timeoutMs: 50 },
      graceMs: 50,
    });
    try {
      const before = children();
      const run = pool.run(one("1"), {});
      await expect(run).rejects.toMatchObject({ code: "TIMEOUT" });
      await pool.close();
      // Node.js lets go of a process that has exited in the next turns of its event loop.
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
      expect(children()).toEqual(before);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("a worker that does not start", () => {
  const folder = mkdtempSync(join(tmpdir(), "libredi-start-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it("is given up after a while, and its document fails", async () => {
    const script = join(folder, "never-ready.mjs");
    writeFileSync(script, "setInterval(() => {}, 1000);");
    const pool = createMappingPool({
      size: 1,
      isolation: "process",
      processUrl: pathToFileURL(script),
      startMs: 300,
    });
    try {
      await expect(pool.run(one("1"), {})).rejects.toMatchObject({
        code: "WORKER_FAILED",
        message: "The worker did not start within 300 ms.",
      });
    } finally {
      await pool.close();
    }
  });

  it("because its script is missing fails the document, not the caller", async () => {
    const pool = createMappingPool({
      size: 1,
      isolation: "process",
      processUrl: pathToFileURL(join(folder, "missing.mjs")),
    });
    try {
      await expect(pool.run(one("1"), {})).rejects.toMatchObject({ code: "WORKER_FAILED" });
    } finally {
      await pool.close();
    }
  });
});

describe("a pool of processes", () => {
  // Fills the heap of several processes one after the other. Near its heap limit, V8 collects
  // garbage again and again before it gives up, and a loaded CI runner took more than 5 s over
  // one document: the time limit stays far above that, so the document fails for its memory.
  it("survives documents that exhaust their memory, one after the other", {
    timeout: 200_000,
  }, async () => {
    const pool = createMappingPool({
      size: 2,
      memoryMb: 32,
      isolation: "process",
      limits: { timeoutMs: 60_000 },
    });
    try {
      // Each exhausts a 32 MiB heap in about a second, on jsonata 2.2 as on 2.3; the sort of a
      // million elements no longer does since 2.3, whose $sort holds far less memory (#409).
      const exhausting = [
        '$count([1..999999].{"n": $string($)})',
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
      // Two orders are two mappings: the order of the fields is the order of the output (#533).
      expect(keys.size).toBe(3);
      const [key] = keys;
      expect(key).toBe(
        createHash("sha256")
          .update(JSON.stringify(one("n * 2")))
          .digest("hex"),
      );
      const other = await pool.run(one("n * 3"), {});
      expect(keys.has(other["key"])).toBe(false);
    } finally {
      await pool.close();
    }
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
          if (n % 50 === 0) expect(await pool.kept()).toMatchObject([{ mappings: 1 }]);
        }
      } finally {
        await pool.close();
      }
    });

    it("compiles the expressions of several hundred mappings once, and keeps them all", {
      timeout: 60_000,
    }, async () => {
      const pool = createMappingPool({ size: 1, isolation });
      try {
        const base = JSON.parse(ordersMapping) as Mapping & { name: string };
        await pool.run(base, {});
        const [alone] = await pool.kept();
        expect(alone?.expressions).toBeGreaterThan(20);
        // A partner each: the same mapping but for a field. As many as the two million characters that a
        // worker keeps, whatever the length of the example.
        const partners = Math.floor(2_000_000 / (ordersMapping.length + 100)) - 1;
        expect(partners).toBeGreaterThan(100);
        for (let n = 1; n <= partners; n++) {
          const own = { partner: { expression: `"partner ${n}"` } };
          const output = await pool.run({ ...base, fields: { ...base.fields, ...own } }, {});
          expect(output["partner"]).toBe(`partner ${n}`);
        }
        expect(await pool.kept()).toEqual([
          { mappings: partners + 1, expressions: (alone?.expressions ?? 0) + partners },
        ]);
      } finally {
        await pool.close();
      }
    });
  },
);

describe("expressions shared by the mappings of a worker", () => {
  const pool = createMappingPool({ size: 1 });
  afterAll(() => pool.close());

  it("read the lookup tables and the input of the mapping that runs them", async () => {
    const price = (currency: string): Mapping => ({
      lookups: { currency: { code: currency } },
      fields: { total: { expression: "amount & ' ' & $lookups.currency.code" } },
    });
    for (let round = 0; round < 3; round++) {
      expect(await pool.run(price("EUR"), { amount: 1 })).toEqual({ total: "1 EUR" });
      expect(await pool.run(price("USD"), { amount: 2 })).toEqual({ total: "2 USD" });
    }
    expect((await pool.kept()).map(({ expressions }) => expressions)).toEqual([1]);
  });

  it("are not marked by a document that failed half-way", async () => {
    // Its members are evaluated side by side: one fails while the other still has work.
    const both: Mapping = {
      fields: { a: { expression: '{"n": $number(v), "sum": $sum([1..20000].($ * 2))}' } },
    };
    for (let round = 0; round < 3; round++) {
      await expect(pool.run(both, { v: "x" })).rejects.toMatchObject({ code: "EXPRESSION_FAILED" });
      expect(await pool.run(both, { v: "1" })).toEqual({ a: { n: 1, sum: 400_020_000 } });
    }
  });

  it("name the field they fail in when a mapping has them twice", async () => {
    const twice = {
      fields: {
        first: { forEach: "first", fields: { n: { expression: "$number(v)" } } },
        second: { forEach: "second", fields: { n: { expression: "$number(v)" } } },
      },
    };
    const good = [{ v: "1" }];
    const bad = [{ v: "1" }, { v: "x" }];
    await expect(pool.run(twice, { first: good, second: bad })).rejects.toMatchObject({
      field: "second[1].n",
    });
    await expect(pool.run(twice, { first: bad, second: good })).rejects.toMatchObject({
      field: "first[1].n",
    });
  });

  it("fail with the name of the field they are in, each time", async () => {
    const at = (name: string, expression: string): Mapping => ({
      fields: { [name]: { expression } },
    });
    for (const name of ["first", "second", "first"]) {
      // One that fails on the document, and one that does not parse.
      for (const [expression, code] of [
        ["$number(code)", "EXPRESSION_FAILED"],
        ["1 +", "INVALID_EXPRESSION"],
      ] as const) {
        await expect(pool.run(at(name, expression), { code: "x" })).rejects.toMatchObject({
          code,
          field: name,
        });
      }
    }
  });
});

describe("the cache of a worker, for mappings of many fields", () => {
  /** As many sums that differ, each followed by a text that changes nothing. */
  const wide = (n: number, count: number, rest = ""): Mapping => ({
    fields: Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`f${i}`, { expression: `${n} + ${i}${rest}` }]),
    ),
  });

  it("is bounded by what its expressions weigh, so that they do not fill its heap", async () => {
    const pool = createMappingPool({ size: 1, limits: { timeoutMs: 20_000 } });
    const expressions = async () => (await pool.kept())[0]?.expressions ?? 0;
    try {
      // All of them kept, they filled the 128 MiB of the worker after a few.
      for (let n = 1; n <= 12; n++) expect((await pool.run(wide(n, 900), {}))["f1"]).toBe(n + 1);
      expect(await pool.kept()).toMatchObject([{ mappings: 12 }]);
      // About 2,500 short ones.
      expect(await expressions()).toBeGreaterThan(2000);
      expect(await expressions()).toBeLessThan(3000);
      // The first one's are long gone: compiled again, and right.
      expect((await pool.run(wide(1, 900), {}))["f899"]).toBe(900);
      // And fewer of the longest: 90 KB each.
      for (let n = 1; n <= 5; n++) await pool.run(wide(n, 300, " ".repeat(990)), {});
      expect(await expressions()).toBeGreaterThan(400);
      expect(await expressions()).toBeLessThan(700);
    } finally {
      await pool.close();
    }
  });

  it("leaves room for the largest mapping there can be, in a heap of the default size", {
    timeout: 60_000,
  }, async () => {
    const pool = createMappingPool({
      size: 1,
      isolation: "process",
      limits: { timeoutMs: 20_000 },
    });
    try {
      // All that a worker keeps is taken, by others.
      for (let n = 1; n <= 3; n++) await pool.run(wide(n, 900), {});
      // 2,000 fields, and 500,000 characters of the heaviest expressions, but for a few.
      const largest = wide(7, 2000, "+0".repeat(120));
      for (let round = 0; round < 3; round++) {
        expect((await pool.run(largest, {}))["f1999"]).toBe(2006);
      }
      // In the same worker, which did not run out of memory and start again.
      expect((await pool.kept())[0]?.mappings).toBe(4);
    } finally {
      await pool.close();
    }
  });

  it("is bounded by the size of the mappings too, lookup tables included", async () => {
    const table = (n: number): Mapping => ({
      lookups: {
        codes: Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`${i}`, `${n} ${i}`])),
      },
      fields: { a: { expression: "$lookups.codes.`7`" } },
    });
    const pool = createMappingPool({ size: 1, limits: { timeoutMs: 20_000 } });
    try {
      for (let n = 1; n <= 12; n++) expect(await pool.run(table(n), {})).toEqual({ a: `${n} 7` });
      // About 350,000 characters each, for 2,000,000 in all.
      const [kept] = await pool.kept();
      expect(kept?.expressions).toBe(1);
      expect(kept?.mappings).toBeGreaterThan(2);
      expect(kept?.mappings).toBeLessThan(8);
    } finally {
      await pool.close();
    }
  });
});

describe("a worker process that runs out of heap", () => {
  // V8 writes its message, then a native trace that can be longer than any window kept of the
  // end of the output (it holds the path of node). The message must still be found.
  it("is reported as OUT_OF_MEMORY however long the trace after the message", {
    timeout: 15_000,
  }, async () => {
    const folder = mkdtempSync(join(tmpdir(), "libredi-oom-"));
    const script = join(folder, "oom-worker.mjs");
    writeFileSync(
      script,
      `process.on("message", () => {
        const trace = "    at native frame /a/very/long/path/to/node/" + "x".repeat(200) + "\\n";
        process.stderr.write(
          "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\\n" +
            trace.repeat(100),
          () => process.exit(134),
        );
      });
      process.send("ready");`,
    );
    const pool = createMappingPool({
      size: 1,
      isolation: "process",
      processUrl: pathToFileURL(script),
    });
    try {
      for (let n = 0; n < 3; n++) {
        await expect(pool.run(one("1"), {})).rejects.toMatchObject({ code: "OUT_OF_MEMORY" });
      }
    } finally {
      await pool.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

// The order of the output is the order the fields are written in, in the pool as in the preview:
// an XML or JSON file of the ERP follows it (#533). diffJson ignores order, so compare the text.
describe.each(["thread", "process"] as const)("the order of the output, in a %s", (isolation) => {
  it("is the order the fields are written in, at every depth, as compileMapping gives it", async () => {
    const mapping = {
      fields: {
        orderNumber: { expression: "number" },
        date: { expression: "date" },
        lines: {
          forEach: "lines",
          fields: { sku: { expression: "sku" }, quantity: { expression: "qty" } },
        },
      },
    } as unknown as Mapping;
    const input = { number: "PO-1", date: "2030-10-15", lines: [{ sku: "A", qty: "2" }] };
    const written =
      '{"orderNumber":"PO-1","date":"2030-10-15","lines":[{"sku":"A","quantity":"2"}]}';
    expect(JSON.stringify(await compileMapping(mapping).run(input))).toBe(written);
    const pool = createMappingPool({ size: 1, isolation });
    try {
      expect(JSON.stringify(await pool.run(mapping, input))).toBe(written);
      // The same fields in another order give that order.
      const reversed = {
        fields: { date: { expression: "date" }, orderNumber: { expression: "number" } },
      } as unknown as Mapping;
      expect(JSON.stringify(await pool.run(reversed, input))).toBe(
        '{"date":"2030-10-15","orderNumber":"PO-1"}',
      );
    } finally {
      await pool.close();
    }
  });
});

describe("the lookup tables of a mapping kept by a worker (#539)", () => {
  it("stay the same for the documents that follow one that tries to change them", async () => {
    const mapping = {
      lookups: { units: { PCE: "PCE" } },
      fields: {
        a: {
          expression:
            'poke ? ($clone := function($o){ $o }; $x := $lookups ~> | units | {"PCE": "XXX"} |; "poked")',
        },
        unit: { expression: '$lookup($lookups.units, "PCE")' },
      },
    } as unknown as Mapping;
    const pool = createMappingPool({ size: 1 });
    try {
      expect(await pool.run(mapping, {})).toEqual({ unit: "PCE" });
      // Refused (a frozen table), or written to a copy (jsonata 2.3): never to the table.
      const poked = await pool.run(mapping, { poke: true }).catch((error: unknown) => error);
      expect(poked).toSatisfy(
        (value) =>
          (value as { code?: string }).code === "EXPRESSION_FAILED" ||
          (value as { unit?: string }).unit === "PCE",
      );
      expect(await pool.run(mapping, {})).toEqual({ unit: "PCE" });
    } finally {
      await pool.close();
    }
  });
});
