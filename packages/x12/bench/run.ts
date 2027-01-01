import {
  readInterchanges,
  readSegments,
  readTransactionSets,
  serializeData,
  validate,
} from "../src/index.ts";
import { bytesOf, isa } from "../src/testing/helpers.ts";

/*
 * Throughput and memory of the engine on a generated interchange: fictitious orders of 80 lines in
 * groups of 100. By hand, never part of the tests:
 *
 *   pnpm --filter @libredi/x12 bench [megabytes, default 10] [runs, default 10]
 */

const [megabytes = 10, runs = 10] = process.argv
  .slice(2)
  .filter((a) => a !== "--")
  .map(Number);

function generate(size: number): { bytes: Uint8Array; orders: number } {
  const parts = [`${isa()}~\n`];
  let length = 0;
  let orders = 0;
  let groups = 0;
  while (length < size) {
    groups++;
    const sets: string[] = [];
    for (let s = 0; s < 100 && length < size; s++) {
      const number = String(s + 1).padStart(4, "0");
      const lines = Array.from(
        { length: 80 },
        (_none, l) =>
          `QLN*${l + 1}*${(l * 7) % 96}*EACH*ITEM-${100_000 + l}:BLUE~\nQTX*SAMPLE ARTICLE ${l}*12.50~\n`,
      );
      const body = `QHD*PO-${orders}*20301015~\nQPT*BUYER*SAMPLE RETAIL ONE~\n${lines.join("")}QTL*80~\n`;
      const set = `ST*Q50*${number}~\n${body}SE*165*${number}~\n`;
      sets.push(set);
      length += set.length;
      orders++;
    }
    parts.push(
      `GS*QQQ*FROM*TO*20301015*0830*${groups}*Q*Q1~\n${sets.join("")}GE*${sets.length}*${groups}~\n`,
    );
  }
  parts.push(`IEA*${groups}*000000001~\n`);
  return { bytes: bytesOf(parts.join("")), orders };
}

const { bytes, orders } = generate(megabytes * 1e6);
console.info(
  `${(bytes.length / 1e6).toFixed(1)} MB, ${orders} orders, best of ${runs} runs, Node.js ${process.versions.node}`,
);

function measure(name: string, run: () => unknown): void {
  globalThis.gc?.();
  const before = process.memoryUsage();
  let best = Number.POSITIVE_INFINITY;
  let peak = 0;
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    run();
    best = Math.min(best, performance.now() - start);
    peak = Math.max(peak, process.memoryUsage().heapUsed - before.heapUsed);
  }
  const speed = bytes.length / 1e6 / (best / 1000);
  console.info(
    `${name.padEnd(46)} ${speed.toFixed(0).padStart(6)} MB/s ${((best * 1000) / orders).toFixed(1).padStart(8)} µs/order   heap +${(peak / 1e6).toFixed(0)} MB`,
  );
}

measure("readSegments", () => {
  let count = 0;
  for (const segment of readSegments(bytes)) {
    count += segment.number;
  }
  return count;
});
measure("readSegments, every value as text", () => {
  let length = 0;
  for (const segment of readSegments(bytes)) {
    for (const element of segment.elements) {
      for (const components of element.repetitions) {
        for (const component of components) {
          length += component.text().length;
        }
      }
    }
  }
  return length;
});
measure("readTransactionSets", () => {
  let count = 0;
  for (const set of readTransactionSets(bytes)) {
    count += set.segmentCount;
  }
  return count;
});
measure("validate", () => {
  const report = validate(bytes);
  if (!report.valid) {
    throw new Error(report.issues[0]?.message);
  }
});
if (megabytes <= 20) {
  const options = { maxValues: 100_000_000 };
  measure("readInterchanges", () => readInterchanges(bytes, options));
  const [data] = readInterchanges(bytes, options);
  measure("serializeData", () => serializeData(data as NonNullable<typeof data>));
}
