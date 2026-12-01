/*
 * The measurements of the performance gate of the CI (docs/performance.md): the few numbers that
 * say whether the engine got slower or hungrier, cheap and steady enough to be compared between two
 * versions of the code on a shared machine. The full tables of the README are `bench/run.ts`.
 *
 *   node --expose-gc bench/gate.ts                       # this checkout
 *   node --expose-gc bench/gate.ts --engine=/other/packages/edifact/src
 *
 * `--engine` measures the engine in another checkout with this file and these inputs, so that two
 * versions are timed by the same code on the same bytes; without it, the engine next to this file.
 * It writes one JSON document (see compare.ts). `--slowdown=<factor>` makes every timed call take
 * that many times as long, by waiting after it: it exists to show that the gate fails on a slowdown
 * (see scripts/bench-gate.sh) and is never used for a measurement.
 */
import { cpus } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { corpusRegistries } from "../src/testing/corpus-registry.ts";
import { generateOrders } from "./generate.ts";

type Engine = typeof import("../src/index.ts");

const options = parseOptions(process.argv.slice(2));
const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) {
  console.error("Run with `node --expose-gc bench/gate.ts`.");
  process.exit(1);
}

const engineFile = resolve(
  options.engine ?? new URL("../src", import.meta.url).pathname,
  "index.ts",
);
const engine = (await import(pathToFileURL(engineFile).href)) as Engine;
/**
 * What the engine has. The harness is the pull request's and measures the base too, so an engine
 * that lacks something the harness uses (an API renamed or added in the pull request) is measured
 * on what it has; the comparison says which metrics only one side has, and does not judge them.
 */
const has = (...names: string[]): boolean =>
  names.every((name) => typeof (engine as unknown as Record<string, unknown>)[name] === "function");
const { Tokenizer, splitMessages, parseMessages, parseInterchanges, validate } = engine;
const { serializeData, interchangeData } = engine;

// One order of 80 lines is about 9 KB, the typical message of docs/research/languages.md.
const MESSAGES = Math.max(1, Math.round((options.sizeMb * 1e6) / 9_200));
const big = generateOrders({ messages: MESSAGES, linesPerMessage: 80, seed: options.seed });
const bytes = big.bytes;

/** Keeps the work observable so that the engine cannot drop it. */
let sink = 0;
/**
 * Time spent in the timed calls themselves and in all, waits of `--slowdown` included, over every
 * call of the process: what shows, inside one process, that a slowdown was applied.
 */
const spent = { workMs: 0, totalMs: 0 };

interface Metric {
  value: number;
  unit: string;
  better: "higher" | "lower";
  /** What the call returned: the same for two engines that did the same work on the same bytes. */
  check?: number;
}
const metrics: Record<string, Metric> = {};

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

/**
 * The median time of one call, in milliseconds, after the warm-up runs the JIT needs, and what the
 * call returned the last time. The collector is not forced between the timed runs: a collection
 * forced while the engine is still being optimised keeps V8 in its slow mode for the rest of the
 * process (a 3 times lower throughput), and the median of the runs is what absorbs a pause.
 */
function time(work: () => number): { ms: number; check: number } {
  let last = 0;
  const once = (): number => {
    const start = performance.now();
    last = work();
    sink ^= last;
    const took = performance.now() - start;
    if (options.slowdown > 1) {
      const until = performance.now() + took * (options.slowdown - 1);
      while (performance.now() < until) {
        // waiting: the slowdown of the test of the gate
      }
    }
    const total = performance.now() - start;
    spent.workMs += took;
    spent.totalMs += total;
    return total;
  };
  for (let i = 0; i < options.warmup; i++) {
    once();
  }
  const samples: number[] = [];
  for (let i = 0; i < options.runs; i++) {
    samples.push(once());
  }
  return { ms: median(samples), check: last };
}

function throughput(
  name: string,
  needs: string[],
  work: () => number,
  withMessages: boolean,
): void {
  if (!has(...needs)) {
    return;
  }
  const { ms, check } = time(work);
  metrics[`${name}.mbps`] = {
    value: bytes.length / 1e6 / (ms / 1000),
    unit: "MB/s",
    better: "higher",
    check,
  };
  if (withMessages) {
    metrics[`${name}.msgps`] = {
      value: big.messages.length / (ms / 1000),
      unit: "messages/s",
      better: "higher",
      check,
    };
  }
}

// --- Time ------------------------------------------------------------------------------

throughput(
  "tokenizer",
  ["Tokenizer"],
  () => {
    let tokens = 0;
    for (const batch of new Tokenizer(bytes)) {
      tokens += batch.length;
    }
    return tokens;
  },
  false,
);
throughput(
  "split",
  ["splitMessages"],
  () => {
    let segments = 0;
    for (const slice of splitMessages(bytes)) {
      segments += slice.segmentCount;
    }
    return segments;
  },
  true,
);
throughput(
  "parse",
  ["parseMessages"],
  () => {
    let segments = 0;
    for (const message of parseMessages(bytes)) {
      segments += message.segmentCount;
    }
    return segments;
  },
  true,
);
throughput("validate", ["validate"], () => validate(bytes).issueCount + 1, true);
throughput(
  "validateRegistry",
  ["validate"],
  () => validate(bytes, { registries: corpusRegistries }).issueCount + 1,
  true,
);

// Some orders as data, written again: the path of an edit. `values: "text"` is the default.
const SOME = 256;
const data = has("serializeData", "interchangeData", "parseInterchanges")
  ? big.messages.slice(0, SOME).map(({ start, end }) => {
      const [interchange] = parseInterchanges(bytes.subarray(start, end)).interchanges;
      return interchangeData(interchange as NonNullable<typeof interchange>);
    })
  : [];
throughput(
  "serializeData",
  ["serializeData", "interchangeData", "parseInterchanges"],
  () => {
    let written = 0;
    for (let i = 0; i < big.messages.length; i++) {
      written += serializeData(data[i % data.length] as (typeof data)[number]).length;
    }
    return written;
  },
  true,
);

// --- Memory ----------------------------------------------------------------------------
// Exact or settled after a collection, so that two runs of the same code give the same number.

const heap = (): number => {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
};
if (has("parseMessages")) {
  const stream = parseMessages(bytes);
  for (const _message of stream) {
    sink ^= 1;
  }
  // The bound of the parser is a property of the stream that an older engine may not have.
  if (typeof stream.peakWorkingBytes === "number") {
    metrics["parse.workingBytes"] = {
      value: stream.peakWorkingBytes,
      unit: "bytes",
      better: "lower",
    };
  }
}
if (has("parseInterchanges")) {
  gc?.();
  gc?.();
  const before = heap();
  const result = parseInterchanges(bytes, { maxTreeBytes: 2 ** 31 });
  gc?.();
  gc?.();
  metrics["parseInterchanges.retainedBytes"] = {
    value: heap() - before,
    unit: "bytes",
    better: "lower",
  };
  sink ^= result.interchanges.length;
}

console.info(
  JSON.stringify({
    schema: 1,
    engine: engineFile,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpu: cpus()[0]?.model ?? "unknown",
    input: { bytes: bytes.length, messages: big.messages.length, segments: big.segments },
    settings: { runs: options.runs, warmup: options.warmup, slowdown: options.slowdown },
    spent,
    metrics,
    sink,
  }),
);

function parseOptions(argv: string[]): {
  engine: string | undefined;
  sizeMb: number;
  runs: number;
  warmup: number;
  seed: number;
  slowdown: number;
} {
  const result = {
    engine: undefined as string | undefined,
    sizeMb: 10,
    runs: 11,
    warmup: 12,
    seed: 1,
    slowdown: 1,
  };
  for (const arg of argv) {
    const at = arg.indexOf("=");
    const name = at === -1 ? arg : arg.slice(0, at);
    const value = at === -1 ? "" : arg.slice(at + 1);
    const number = Number(value);
    switch (name) {
      case "--engine":
        result.engine = value;
        break;
      case "--size-mb":
        result.sizeMb = number;
        break;
      case "--runs":
        result.runs = number;
        break;
      case "--warmup":
        result.warmup = number;
        break;
      case "--seed":
        result.seed = number;
        break;
      case "--slowdown":
        result.slowdown = number;
        break;
      default:
        throw new Error(
          `Unknown option ${arg}. Known: --engine --size-mb --runs --warmup --seed --slowdown`,
        );
    }
    if (name !== "--engine" && !Number.isFinite(number)) {
      throw new Error(`${name} expects a number, not "${value}"`);
    }
  }
  return result;
}
