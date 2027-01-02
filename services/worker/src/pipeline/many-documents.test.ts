import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat } from "@libredi/erp-formats";
import { PermanentError } from "@libredi/queue";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MappingFailed, MemoryReferences, type OutboundFlow, type Translator } from "./index.ts";
import type { Room } from "./room.ts";
import {
  countingArchive,
  countingTranslator,
  mapOrder,
  ordersFile,
  ordersFlow,
  runFile,
  startWorker,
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

  it("is mapped by several jobs, each going on from the one before, and no more than 64", async () => {
    const queuedPerOrder: number[] = [];
    for (const orders of [120, 1200]) {
      const translator = countingTranslator(archive);
      // The time of a job is over at once: each does its share only.
      const run = await runFile(ordersFile(orders, 1), archive, translator, { mappingSliceMs: 0 });
      expect(run.transitions).toEqual(DONE);
      const maps = run.jobs.filter((job) => job.type === "message.map");
      expect(maps.length).toBeGreaterThan(50);
      expect(maps.length).toBeLessThanOrEqual(64);
      expect(translator.calls()).toBe(orders);
      // All of them in the turn of their partner (#811): the files of the others do not wait.
      expect(run.groups).toEqual(["test/1"]);
      expect(await csvOf(run.delivered)).toBe(expectedCsv(orders, 1));
      queuedPerOrder.push(maps.reduce((sum, job) => sum + job.bytes, 0) / orders);
    }
    // What goes through the queue grows as the file does.
    const [few, many] = queuedPerOrder as [number, number];
    expect(many).toBeLessThan(few * 1.2);
  }, 60_000);

  it("keeps what was mapped when the translator fails for a while", async () => {
    let down = 9;
    const translator = countingTranslator(archive, (call) =>
      call > 130 && down-- > 0 ? new Error("the translator answered 503") : undefined,
    );
    const run = await runFile(ordersFile(200, 1), archive, translator);
    expect(run.transitions).toEqual(DONE);
    // A call that fails is made again; then the job commits the 130 it did, for the next one.
    const maps = run.jobs.filter((job) => job.type === "message.map");
    expect(maps.length).toBeGreaterThan(1);
    expect(maps[0]?.failed).toBeUndefined();
    expect(translator.calls()).toBeLessThan(200 + 15);
    expect(await csvOf(run.delivered)).toBe(expectedCsv(200, 1));
  });

  it("makes a call that failed once again, without stopping the others", async () => {
    const translator = countingTranslator(archive, (call) =>
      call % 50 === 0 ? new Error("the translator answered 503") : undefined,
    );
    const run = await runFile(ordersFile(200, 1), archive, translator, {
      // One job, however slow the machine: after 10 s of it, another takes the rest.
      mappingSliceMs: Number.POSITIVE_INFINITY,
    });
    expect(run.transitions).toEqual(DONE);
    expect(run.jobs.map((job) => job.type)).toEqual([
      "message.parse",
      "message.map",
      "message.render",
    ]);
    expect(translator.calls()).toBe(204);
  });

  it("asks a translator that never answers for a limited time, whatever its number of orders", async () => {
    // Three files at once on one replica, whose calls wait for each other's places as well.
    const silent: Translator = {
      runMapping: (_mapping, _input, signal) =>
        new Promise((_resolve, reject) => {
          signal?.throwIfAborted();
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
    };
    const receive = startWorker(archive, silent, { translatingMs: 50 });
    const ended = await Promise.allSettled(
      [3, 120, 130].map((orders, i) => receive(ordersFile(orders, 1, `IC${i}`))),
    );
    for (const end of ended) {
      // Each of its attempts failed, which the queue retries: none went on for ever.
      expect(end).toMatchObject({ status: "rejected", reason: { name: "TimeoutError" } });
    }
  }, 30_000);

  it("is retried whole, or given up, when it fails before enough is done", async () => {
    const atFirst = countingTranslator(archive, (call) =>
      call <= 8 ? new Error("the translator answered 503") : undefined,
    );
    const run = await runFile(ordersFile(200, 1), archive, atFirst);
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
    let before = 0;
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
          if (used.length < 3 || version === 2) return;
          before = used.length;
          version = 2;
        },
      },
    );
    expect(run.transitions).toEqual(DONE);
    expect(before).toBeLessThan(10);
    expect(used.filter((id) => id === "1")).toHaveLength(before);
    expect(used.filter((id) => id === "2")).toHaveLength(110);
    expect(run.versions).toEqual(["2"]);
  });

  it("fails for the mapping that refuses a document it is asked again about", async () => {
    let refuse = false;
    const translator = countingTranslator(archive, (_call, order) =>
      refuse && order === "PO-1" ? new MappingFailed("TIMEOUT", null, "too long") : undefined,
    );
    const first = await archive.put(
      Buffer.from(
        '{"number":"PO-1","lines":[{"line":"1","gtin":"9520000010010","quantity":"10"}]}',
      ),
    );
    const run = await runFile(ordersFile(105, 1), archive, translator, {
      mappingSliceMs: 0,
      between: async (job) => {
        if (job.type !== "message.map" || refuse) return;
        refuse = true;
        await archive.remove(first);
      },
    });
    expect(run.transitions.at(-1)).toEqual(["failed", "TIMEOUT"]);
  });

  it("comes back later when others have the room for large files, and is counted once tried", async () => {
    let asked = 0;
    const room = (found: (ask: number) => boolean): Room => ({
      run: (job) => job(),
      take: async () => found(++asked),
    });
    const run = await runFile(ordersFile(3, 1), archive, countingTranslator(archive), {
      room: room((ask) => ask > 2),
    });
    expect(run.transitions).toEqual(DONE);
    expect(run.jobs.map((job) => [job.type, job.failed])).toEqual([
      ["message.parse", undefined],
      ["message.parse", undefined],
      ["message.parse", undefined],
    ]);
    expect(run.groups).toEqual(["test/1"]);
    // A translator that fails once: the second attempt of the job finds no room, and is an attempt.
    asked = 0;
    const calls: string[] = [];
    await expect(
      runFile(ordersFile(3, 1), archive, countingTranslator(archive), {
        room: room(() => {
          calls.push("asked");
          if (calls.length === 1) throw new Error("the archive failed");
          return false;
        }),
      }),
    ).rejects.toThrow("no room for the file yet");
    expect(calls).toHaveLength(3);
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
        if (job.type === "message.map" && ++maps === 20) await archive.remove(sha256);
      },
    });
    expect(run.transitions).toEqual(DONE);
    expect(translator.calls()).toBe(106);
    expect(await csvOf(run.delivered)).toBe(expectedCsv(105, 1));
  });

  it("is validated once, for its check and for the CONTRL it asks for", async () => {
    /** The file as the archive gives it, counting the parts that are taken of it. */
    let parts = 0;
    class Counted extends Uint8Array {
      static get [Symbol.species]() {
        return Uint8Array;
      }
      override subarray(from?: number, to?: number) {
        parts++;
        return new Uint8Array(this.buffer, this.byteOffset, this.byteLength).subarray(from, to);
      }
    }
    const text = new TextDecoder().decode(ordersFile(120, 20));
    const readOf = async (request: string, mostMessagesPerFile = 10_000) => {
      const file = new TextEncoder().encode(text.replace(/(UNB[^']*)'/, `$1${request}'`));
      const archive = await countingArchive();
      try {
        parts = 0;
        const { transitions, delivered } = await runFile(
          file,
          {
            ...archive,
            get: async (sha256) => {
              const bytes = await archive.get(sha256);
              return bytes.length === file.length ? new Counted(bytes) : bytes;
            },
          },
          countingTranslator(archive),
          {
            flow: () => ({ ...ordersFlow, acknowledgements: { endpoint: "partner" } }),
            references: new MemoryReferences(),
            mostMessagesPerFile,
          },
        );
        return { parts, files: delivered.length, code: transitions.at(-1)?.[1] };
      } finally {
        await archive.close();
      }
    };
    const silent = await readOf("");
    const asks = await readOf("++++1");
    expect([silent, asks]).toMatchObject([
      { files: 1, code: null },
      { files: 2, code: null },
    ]);
    expect(silent.parts).toBeGreaterThan(5000);
    // And for the CONTRL, one or two for each of the 120 messages: a validation takes a thousand.
    expect(asks.parts - silent.parts).toBeLessThan(240);
    // A file of too many messages is read until there are too many, and not validated.
    const refused = await readOf("++++1", 20);
    expect(refused).toMatchObject({ files: 0, code: "TOO_MANY_MESSAGES" });
    expect(refused.parts).toBeLessThan(silent.parts / 5);
  });

  /** The whole pipeline in a process of its own, whose heap is limited, and the memory it took. */
  async function inSmallHeap(orders: number, lines: number, heapMiB: number) {
    const script = `
      import { countingArchive, countingTranslator, ordersFile, runFile } from "./src/pipeline/testing/orders.ts";
      const archive = await countingArchive();
      try {
        let held = 0;
        const sampling = setInterval(() => {
          // Twice: the bytes of what a collection finds dead are freed on another thread, and counted
          // as gone at the next one. On a busy machine, one alone gives up to twice what is held.
          globalThis.gc();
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
    // Besides the heap, the file (twice here, as the test holds it too) and little else: 2.1 times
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
      `UNA:+.? 'UNB+UNOC:3+9520000000035:14+9520000000011:14+301015:0830+IC000001++++++1'` +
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
