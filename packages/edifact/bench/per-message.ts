/*
 * CPU time per message: the distribution (median, 95th and 99th percentile) of what one order costs
 * to parse, to validate and to validate against a registry, each order on its own, as a worker of
 * the translator sees it. The p95 is the figure of the rewrite trigger of ADR 4 ("p95 CPU > ~20 ms
 * per typical message") and of docs/performance.md.
 *
 *   node --expose-gc bench/per-message.ts [--lines=80] [--messages=2000] [--repeat=7] [--json]
 *
 * Each message is timed `repeat` times after a warm-up of the whole set, and the fastest of the
 * repeats is kept: it is the cost of the code without the pauses of the machine and the collector.
 */
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { parseMessages, validate } from "../src/index.ts";
import { corpusRegistries } from "../src/testing/corpus-registry.ts";
import { generateOrders } from "./generate.ts";

const { values } = parseArgs({
  options: {
    lines: { type: "string", default: "80" },
    messages: { type: "string", default: "2000" },
    repeat: { type: "string", default: "7" },
    json: { type: "boolean", default: false },
  },
});
const lines = Number(values.lines);
const count = Number(values.messages);
const repeat = Number(values.repeat);

const file = generateOrders({ messages: count, linesPerMessage: lines, seed: 1 });
// Each order as an interchange of its own: the unit a worker is given.
const unit = file.messages.map(({ start, end }) => {
  const header = file.bytes.subarray(0, file.bytes.indexOf(0x55, 20)); // UNA and UNB
  return new Uint8Array(
    Buffer.concat([header, file.bytes.subarray(start, end), Buffer.from("UNZ+1+IC000001'\n")]),
  );
});

let sink = 0;
const scenarios: [string, (bytes: Uint8Array) => number][] = [
  [
    "parse",
    (bytes) => {
      let segments = 0;
      for (const message of parseMessages(bytes)) {
        segments += message.segmentCount;
      }
      return segments;
    },
  ],
  ["validate", (bytes) => validate(bytes).issueCount],
  [
    "validate with a registry",
    (bytes) => validate(bytes, { registries: corpusRegistries }).issueCount,
  ],
];

const percentile = (sorted: number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))] as number;

const results: Record<string, { p50: number; p95: number; p99: number; max: number }> = {};
for (const [name, work] of scenarios) {
  for (const bytes of unit) {
    sink ^= work(bytes); // warm-up
  }
  const best = unit.map(() => Number.POSITIVE_INFINITY);
  for (let round = 0; round < repeat; round++) {
    for (const [i, bytes] of unit.entries()) {
      const start = performance.now();
      sink ^= work(bytes);
      best[i] = Math.min(best[i] as number, performance.now() - start);
    }
  }
  const sorted = [...best].sort((a, b) => a - b);
  results[name] = {
    p50: percentile(sorted, 50) * 1000,
    p95: percentile(sorted, 95) * 1000,
    p99: percentile(sorted, 99) * 1000,
    max: (sorted.at(-1) as number) * 1000,
  };
}

if (values.json) {
  console.info(
    JSON.stringify({
      lines,
      messages: count,
      bytesPerMessage: Math.round(file.bytes.length / count),
      unit: "microseconds",
      results,
      sink,
    }),
  );
} else {
  console.info(
    `${count} orders of ${lines} lines (${(file.bytes.length / count / 1024).toFixed(1)} KiB each), each on its own; fastest of ${repeat} repeats; microseconds.`,
  );
  console.info("");
  console.info("| What | p50 | p95 | p99 | max |");
  console.info("| --- | ---: | ---: | ---: | ---: |");
  for (const [name, r] of Object.entries(results)) {
    console.info(
      `| ${name} | ${r.p50.toFixed(0)} | ${r.p95.toFixed(0)} | ${r.p99.toFixed(0)} | ${r.max.toFixed(0)} |`,
    );
  }
}
