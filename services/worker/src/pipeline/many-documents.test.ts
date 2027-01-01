import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat } from "@libredi/erp-formats";
import { PermanentError } from "@libredi/queue";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MappingFailed, MemoryReferences, type OutboundFlow, type Translator } from "./index.ts";
import {
  countingArchive,
  countingTranslator,
  mapOrder,
  ordersFile,
  ordersFlow,
  runFile,
} from "./testing/orders.ts";

/*
 * A file of many messages goes through the pipeline in a time and a memory that grow with its size
 * and no faster, and no step of it has to fit in the time of one job. Counted, not timed.
 */

let archive: Awaited<ReturnType<typeof countingArchive>>;
beforeEach(async () => {
  archive = await countingArchive();
});
afterEach(() => archive.close());

const DONE = [
  ["parsed", null],
  ["validated", null],
  ["mapped", null],
];

/** The CSV of a file of orders, as the flow of the tests writes it. */
const expectedCsv = (orders: number, lines: number) =>
  Array.from({ length: orders }, (_, order) =>
    Array.from(
      { length: lines },
      (_x, line) => `PO-${order + 1},${line + 1},9520000010010,${(line + 1) * 10}\r\n`,
    ).join(""),
  ).join("");

const csvOf = async (delivered: readonly string[]) =>
  Buffer.from(await archive.get(delivered[0] as string)).toString();

describe("a file of many orders", () => {
  it("costs one mapping an order, a few files and calls at a time, whatever their number", async () => {
    for (const orders of [110, 1100]) {
      const translator = countingTranslator(archive);
      const run = await runFile(ordersFile(orders, 2), archive, translator);
      expect(run.transitions).toEqual(DONE);
      expect(await csvOf(run.delivered)).toBe(expectedCsv(orders, 2));
      expect(translator.calls()).toBe(orders);
      // A few at a time, and not one after the other.
      expect(translator.most()).toBe(4);
      expect(archive.most.writes).toBeGreaterThan(1);
      expect(archive.most.writes).toBeLessThanOrEqual(8);
      expect(archive.most.reads).toBeLessThanOrEqual(8);
      // Each step in a transaction of its own.
      const steps = run.jobs.map((job) => job.type);
      expect(steps.filter((type, i) => type !== steps[i - 1])).toEqual([
        "message.parse",
        "message.map",
        "message.render",
      ]);
    }
  }, 60_000);

  it("goes through in one job when its orders are few", async () => {
    const run = await runFile(ordersFile(100, 1), archive, countingTranslator(archive));
    expect(run.transitions).toEqual(DONE);
    expect(run.jobs.map((job) => job.type)).toEqual(["message.parse"]);
  });

  it("is mapped by as many jobs as it takes, each going on from the one before", async () => {
    const translator = countingTranslator(archive);
    const states: string[] = [];
    // A job does one document: the first is always done.
    const run = await runFile(ordersFile(120, 1), archive, translator, {
      mappingSliceMs: 0,
      between: (job) => void states.push(job.type),
    });
    expect(run.transitions).toEqual(DONE);
    expect(run.jobs.filter((job) => job.type === "message.map")).toHaveLength(120);
    expect(translator.calls()).toBe(120);
    expect(await csvOf(run.delivered)).toBe(expectedCsv(120, 1));
  });

  it("keeps what was mapped when the translator fails for a while", async () => {
    let down = 3;
    const translator = countingTranslator(archive, (call) =>
      call > 130 && down-- > 0 ? new Error("the translator answered 503") : undefined,
    );
    const run = await runFile(ordersFile(200, 1), archive, translator);
    expect(run.transitions).toEqual(DONE);
    // The job that did 130 of them committed them; the next one starts after them.
    const maps = run.jobs.filter((job) => job.type === "message.map");
    expect(maps.length).toBeGreaterThan(1);
    expect(maps[0]?.failed).toBeUndefined();
    expect(translator.calls()).toBeLessThan(200 + 12);
    expect(await csvOf(run.delivered)).toBe(expectedCsv(200, 1));
  });

  it("is retried whole, or given up, when it fails before enough is done", async () => {
    let first = true;
    const once = countingTranslator(archive, (call) => {
      if (call !== 50 || !first) return undefined;
      first = false;
      return new Error("the translator answered 503");
    });
    const run = await runFile(ordersFile(200, 1), archive, once);
    expect(run.transitions).toEqual(DONE);
    expect(run.jobs.find((job) => job.failed !== undefined)?.type).toBe("message.map");

    const refuses = countingTranslator(archive, (call) =>
      call === 150 ? new PermanentError("the translator answered 400") : undefined,
    );
    await expect(runFile(ordersFile(200, 1), archive, refuses)).rejects.toThrow("answered 400");
  });

  it("fails for the first order that its mapping refuses, whichever answers first", async () => {
    const translator = countingTranslator(archive, (_call, order) =>
      ["PO-122", "PO-123", "PO-140"].includes(order)
        ? new MappingFailed("EXPRESSION_FAILED", `lines of ${order}`, "no quantity")
        : undefined,
    );
    const run = await runFile(ordersFile(150, 1), archive, translator);
    expect(run.transitions.at(-1)).toEqual(["failed", "EXPRESSION_FAILED"]);
    expect(run.errors.at(-1)).toContain("lines of PO-122");
    expect(translator.calls()).toBeLessThan(130);
  });

  it("is mapped by one set of versions: again from the start when the flow changes meanwhile", async () => {
    const used: (string | undefined)[] = [];
    const inner = countingTranslator(archive);
    let version = 1;
    const run = await runFile(
      ordersFile(110, 1),
      archive,
      {
        runMapping: (mapping, input) => {
          used.push((mapping as { versionId?: string }).versionId);
          return inner.runMapping(mapping, input);
        },
      },
      {
        flow: () => ({
          ...ordersFlow,
          mappings: [{ name: "orders", version, versionId: String(version), fields: {} }],
        }),
        // A version promoted while the first documents are mapped, then a flow left alone.
        mappingSliceMs: 0,
        between: () => {
          if (used.length === 3) version = 2;
        },
      },
    );
    expect(run.transitions).toEqual(DONE);
    expect(used.filter((id) => id === "1")).toHaveLength(3);
    expect(used.filter((id) => id === "2")).toHaveLength(110);
    expect(run.versions).toEqual(["2"]);
  });

  it("maps again a document whose output left the archive since", async () => {
    const translator = countingTranslator(archive);
    const first = mapOrder({
      BGM: { e2: { c1: "PO-1" } },
      SG28: [{ LIN: { e1: "1", e3: { c1: "9520000010010" } }, QTY: [{ e1: { c2: "10" } }] }],
    });
    const sha256 = await archive.put(Buffer.from(JSON.stringify(first)));
    let maps = 0;
    const run = await runFile(ordersFile(105, 1), archive, translator, {
      mappingSliceMs: 0,
      between: async (job) => {
        if (job.type === "message.map" && ++maps === 50) await archive.remove(sha256);
      },
    });
    expect(run.transitions).toEqual(DONE);
    expect(translator.calls()).toBe(106);
    expect(await csvOf(run.delivered)).toBe(expectedCsv(105, 1));
  });

  /** The whole pipeline in a process of its own, whose heap is limited, and the memory it took. */
  async function inSmallHeap(orders: number, lines: number, heapMiB: number) {
    const script = `
      import { countingArchive, countingTranslator, ordersFile, runFile } from "./src/pipeline/testing/orders.ts";
      const archive = await countingArchive();
      try {
        let held = 0;
        const sampling = setInterval(() => {
          globalThis.gc();
          held = Math.max(held, process.memoryUsage().arrayBuffers);
        }, 250);
        const file = ordersFile(${orders}, ${lines});
        const { transitions } = await runFile(file, archive, countingTranslator(archive));
        clearInterval(sampling);
        console.log(JSON.stringify({ bytes: file.length, held, transitions }));
      } finally {
        await archive.close();
      }
    `;
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--expose-gc", `--max-old-space-size=${heapMiB}`, "--input-type=module", "-e", script],
        {
          cwd: new URL("../../", import.meta.url),
          maxBuffer: 1024 * 1024,
          timeout: 170_000,
          killSignal: "SIGKILL",
        },
      );
      return JSON.parse(stdout) as { bytes: number; held: number; transitions: unknown };
    } catch (error) {
      const { stderr } = error as { stderr?: string };
      throw new Error(`the pipeline failed in a heap of ${heapMiB} MiB: ${stderr?.slice(-2000)}`);
    }
  }

  it("of the most messages a file may have goes through a heap of 128 MiB", async () => {
    // Its interchange and 9,999 orders: 10,000.
    const { bytes, held, transitions } = await inSmallHeap(9_999, 15, 128);
    expect(transitions).toEqual(DONE);
    expect(bytes).toBeGreaterThan(7_000_000);
    // Besides the heap, the file (twice here, as the test holds it too) and little else: 2.3 times
    // its size at most, where the bytes of its documents would make it 5.
    expect(held).toBeLessThan(3.5 * bytes);
  }, 180_000);
});

describe("an ERP file of many documents", () => {
  const answers: OutboundFlow = {
    direction: "outbound",
    id: "orders",
    message: { type: "ORDRSP", version: "D", release: "96A", agency: "UN" },
    registries: corpusRegistries,
    mappings: [{ name: "answers", version: 1, versionId: "1", fields: {} }],
    format: loadCsvFormat({
      formatVersion: 1,
      format: "csv",
      files: [
        { name: "a.csv", records: [{ name: "a", columns: [{ name: "N", field: "number" }] }] },
      ],
    }) as OutboundFlow["format"],
    envelope: {
      syntax: { identifier: "UNOC", version: 3 },
      sender: { id: "9520000000035", qualifier: "14" },
      recipient: { id: "9520000000011", qualifier: "14" },
    },
    endpoint: "distributor-sftp",
  };
  /** An answer to each order, whose number is the document. */
  const translator: Translator = {
    async runMapping(_mapping, input) {
      const { number } = JSON.parse(Buffer.from(await archive.get(input)).toString());
      const document = { BGM: { e1: { c1: "231" }, e2: number }, UNS: { e1: "S" } };
      return archive.put(Buffer.from(JSON.stringify(document)));
    },
  };
  const erpFile = (count: number) =>
    Buffer.from(Array.from({ length: count }, (_, i) => `A${i + 1}\r\n`).join(""));
  const run = (count: number) =>
    runFile(erpFile(count), archive, translator, {
      flow: () => answers,
      references: new MemoryReferences(),
      mostMessagesPerFile: 250,
      now: () => new Date("2030-10-15T08:30:00Z"),
    });

  it("becomes one interchange, a few files at a time", async () => {
    const { transitions, delivered } = await run(250);
    expect(transitions).toEqual(DONE);
    const messages = Array.from(
      { length: 250 },
      (_, i) => `UNH+${i + 1}+ORDRSP:D:96A:UN'BGM+231+A${i + 1}'UNS+S'UNT+4+${i + 1}'`,
    );
    expect(Buffer.from(await archive.get(delivered[0] as string)).toString()).toBe(
      `UNA:+.? 'UNB+UNOC:3+9520000000035:14+9520000000011:14+301015:0830+IC000001'` +
        `${messages.join("")}UNZ+250+IC000001'`,
    );
    expect(archive.most.writes).toBeLessThanOrEqual(8);
    expect(archive.most.reads).toBeLessThanOrEqual(8);
  });

  it("is refused past the most documents the worker processes in one file", async () => {
    const { transitions, errors, jobs } = await run(251);
    expect(transitions).toEqual([
      ["parsed", null],
      ["failed", "TOO_MANY_DOCUMENTS"],
    ]);
    expect(errors.at(-1)).toContain("holds 251 documents, and the worker processes at most 250");
    expect(jobs).toHaveLength(1);
  });
});
