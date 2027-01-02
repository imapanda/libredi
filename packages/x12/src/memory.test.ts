import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { DEFAULT_MAX_SEGMENT_BYTES } from "./segments.ts";
import { bytesOf, GS, interchange } from "./testing/helpers.ts";

/*
 * Files made to fill the memory. A process that runs out of it ends, and with it everything else the
 * process was doing, so what matters is that it does not: each file is checked and answered in a thread whose
 * heap is a quarter of what a worker of Libredi has.
 */
const HEAP_MB = 64;

const LONGEST = DEFAULT_MAX_SEGMENT_BYTES - 100;
const filled = (start: string, piece: string): string =>
  start + piece.repeat(Math.floor(LONGEST / piece.length));
const order = (segment: string, count: number): string =>
  interchange([
    GS,
    "ST*Q50*0001",
    "QHD*PO-0001*20301015",
    ...Array<string>(count).fill(segment),
    `SE*${count + 3}*0001`,
    "GE*1*1",
  ]);

const check = (text: string): Promise<{ complete: boolean; errorCount: number }> =>
  new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./testing/memory-worker.ts", import.meta.url), {
      workerData: bytesOf(text),
      resourceLimits: { maxOldGenerationSizeMb: HEAP_MB },
    });
    worker.once("message", resolve);
    worker.once("error", reject);
  });

it.each([
  ["elements", order(filled("QTX", "*"), 20)],
  ["elements with a value", order(filled("QLN", "*A"), 20)],
  ["components", order(filled("QLN*1*1*EACH*", "A:"), 20)],
  ["repetitions", order(filled("QTX*", "A^"), 20)],
  ["repetitions that are all wrong", order(filled("QTX*", "\x07^"), 20)],
  ["one value", order(filled("QTX*", "A"), 20)],
  ["segments", order("QZ", 300_000)],
  ["transaction sets", interchange([GS, filled("ST", "~SE~ST"), "GE*1*1"])],
  ["groups", interchange(filled("GS", "~GE~GS").split("~"))],
  ["interchanges", interchange([], 1).repeat(60_000)],
  [
    "numbered transaction sets",
    interchange([
      GS,
      ...Array.from({ length: 200_000 }, (_none, i) => `ST*Q50*${i}~SE*2*${i}`),
      "GE*200000*1",
    ]),
  ],
  [
    "long values of an envelope",
    interchange([...Array(40).fill(`GS*QQQ*${"A".repeat(250_000)}~GE*0*1`)], 40),
  ],
])(
  "reads as many %s as a file can hold",
  async (_what, text) => {
    const { complete, errorCount } = await check(text);
    expect(complete).toBe(true);
    expect(errorCount).toBeGreaterThan(0);
  },
  60_000,
);
