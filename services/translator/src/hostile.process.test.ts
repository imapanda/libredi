import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { type BundledService, hasProcessList, startBundle } from "./bundled.ts";

/*
 * What one document can do to the others (docs/translator.md, "What a document cannot do"): mappings
 * and files that loop, recurse, allocate or nest without end, given to the service as the image runs
 * it, with its default limits, while ordinary documents go through it. Whatever the document, its
 * caller is told which limit it reached, the service holds no more memory, every other document is
 * answered, and the pool has all its places afterwards.
 */

const POOL = 2;
const examples = new URL("../../../contracts/mapping/examples/", import.meta.url);
/** What the process of a worker may take, in MiB, with the default limits (`residentMb`). */
const WORKER_MB = 288;
const MIB = 1024 * 1024;
const linux = existsSync("/proc/self/status");
let service: BundledService;

beforeAll(async () => {
  service = await startBundle({ TRANSLATOR_POOL_SIZE: String(POOL) });
}, 30_000);
afterAll(() => service.clean());

/** The most memory a process has held, in MiB; 0 once it is gone. */
function peak(pid: number | string | undefined): number {
  try {
    return (
      Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1024
    );
  } catch {
    return 0;
  }
}
/** The worker processes, read from the kernel: often enough to see those that do not last. */
function workers(): string[] {
  const { pid } = service.child;
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").split(" ").filter(Boolean);
  } catch {
    return [];
  }
}

const nested = (levels: number) => `${"[".repeat(levels)}${"]".repeat(levels)}`;
const list = (item: string, size: number) =>
  `{"a":[${`${item},`.repeat(Math.floor(size / (item.length + 1)))}0]}`;

interface Case {
  readonly mapping: unknown;
  readonly file?: string;
  readonly answer: object;
}
const failed = (code: string, limit?: string) => ({
  type: "urn:libredi:problem:mapping-failed",
  status: 422,
  code,
  ...(limit === undefined ? {} : { limit }),
});

const cases: Record<string, Case> = {
  "a mapping that loops": {
    mapping: "($f := function($n){ $f($n) }; $f(1))",
    answer: failed("TIMEOUT", "timeoutMs"),
  },
  "a mapping that loops in one step, where nothing can look at the time": {
    mapping: `$match("${"a".repeat(40)}!", /(a+)+$/)`,
    answer: failed("TIMEOUT", "timeoutMs"),
  },
  "a mapping that recurses": {
    mapping: "($f := function($n){ 1 + $f($n) }; $f(1))",
    answer: failed("TOO_DEEP", "maxDepth"),
  },
  "a mapping that fills the heap": {
    mapping: '$count([1..999999].{"n": $string($), "m": [$, $, $]})',
    answer: { status: 422 },
  },
  "a mapping that fills memory outside the heap": {
    mapping:
      '($s := $pad("", 99999, "x"); $t := $join([1..9].($s)); $count($map([1..3000].($t), $base64encode)))',
    answer: { status: 422 },
  },
  "a mapping that fails with something else than an error": {
    mapping: '$error($string({"toString": 1, "message": null}))',
    answer: failed("EXPRESSION_FAILED"),
  },
  // Its worker may have just enough memory for it: what matters is that no one else pays for it.
  "a file of eight megabytes that is a gigabyte of lists": {
    mapping: "1",
    file: list("[]", 8 * MIB - 100),
    answer: {},
  },
  "a file that nests without end": {
    mapping: "1",
    file: nested(4 * MIB),
    answer: { status: 422 },
  },
  "a file that nests more than a value may": {
    mapping: "$string($)",
    file: nested(100_000),
    answer: { status: 422 },
  },
};

describe("a document that goes past a limit", () => {
  it.each(Object.entries(cases))("%s is refused alone", { timeout: 60_000 }, async (_, given) => {
    const before = linux ? peak(service.child.pid) : 0;
    let highest = 0;
    const watch = setInterval(() => {
      if (linux) highest = Math.max(highest, ...workers().map(peak));
    }, 10);
    let done = false;
    const ordinary = (async () => {
      const statuses: number[] = [];
      while (!done) statuses.push((await service.run("1 + 1")).status);
      return statuses;
    })();
    const answers = await Promise.all(
      Array.from({ length: POOL }, () => service.run(given.mapping, given.file)),
    );
    done = true;
    clearInterval(watch);
    for (const answer of answers) {
      // Never a 5xx, which the caller would send again: the document is what is wrong.
      expect(answer.status).toBeLessThan(500);
      expect(await answer.json()).toMatchObject(given.answer);
    }
    expect(new Set(await ordinary)).toEqual(new Set([200]));
    // The bytes of the two documents, a few times each, and nothing of what they say.
    if (linux) expect(peak(service.child.pid) - before).toBeLessThan(150);
    // A worker goes past its limit for the 25 ms between two looks at it, longer on a machine that
    // is busy: far from the gigabytes it takes in the second it has.
    if (linux) expect(highest).toBeLessThan(WORKER_MB * 3);
  });

  it("is not one that is only long: it has the time that its size asks for", {
    timeout: 60_000,
  }, async () => {
    // An order of 20,000 lines, 2.6 MiB: about a second of a worker, and it has 2.6.
    const mapping = parse(readFileSync(new URL("order-to-csv.mapping.yaml", examples), "utf8")) as {
      fixtures: { input: { lines: object[] } }[];
    };
    const order = mapping.fixtures[0]?.input ?? { lines: [] };
    const lines = Array.from({ length: 20_000 }, (_, i) => order.lines[i % order.lines.length]);
    const response = await service.run(mapping, JSON.stringify({ ...order, lines }));
    expect([response.status, await response.json()]).toMatchObject([200, { output: {} }]);
  });

  it("does not take a place of the pool with it", async () => {
    const statuses = await Promise.all(
      Array.from({ length: POOL * 4 }, async () => (await service.run("2 * 21")).status),
    );
    expect(new Set(statuses)).toEqual(new Set([200]));
    if (hasProcessList) expect(service.workers().length).toBeLessThanOrEqual(POOL);
  });
});
