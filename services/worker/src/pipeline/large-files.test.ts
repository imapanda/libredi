import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import type { Job, SqlClient } from "@libredi/queue";
import { describe, expect, it } from "vitest";
import {
  createPipeline,
  type InboundFlow,
  MemoryArchive,
  MemoryFlows,
  MemoryMessageStore,
  MemoryReferences,
} from "./index.ts";

/*
 * Inbound files of many messages: the worker reads a file message by message, and processes at
 * most a number of messages per file (MOST_MESSAGES_PER_FILE). Fictitious orders of the reference
 * flow's partner.
 */

const HEADER = "UNA:+.? 'UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+IC000112++++1'";
const order = (n: number | string) =>
  `UNH+${n}+ORDERS:D:01B:UN'BGM+220+PO-${n}+9'DTM+137:20301015:102'` +
  `NAD+BY+9520000000011::9'NAD+SU+9520000000035::9'LIN+1++9520000010010:EN'` +
  `QTY+21:10:PCE'UNS+S'CNT+2:1'UNT+10+${n}'`;
/** An interchange without a message, `#` for its reference. */
const EMPTY = "UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+R#++++1'UNZ+0+R#'";
const interchange = (count: number) =>
  new TextEncoder().encode(
    `${HEADER}${Array.from({ length: count }, (_x, i) => order(i + 1)).join("")}UNZ+${count}+IC000112'`,
  );

/** A client for the steps that fail before they chain another: any query answers one row. */
const client = {
  query: async () => ({ rows: [{ id: "1" }], rowCount: 1 }),
} as unknown as SqlClient;

const flow: InboundFlow = {
  direction: "inbound",
  id: "distributor-orders",
  message: { type: "ORDERS", version: "D", release: "01B", agency: "UN" },
  registries: corpusRegistries,
  mappings: [],
  format: {} as InboundFlow["format"],
  outputName: "orders.csv",
  endpoint: "erp-orders",
  acknowledgements: { endpoint: "distributor-sftp" },
};

async function parse(bytes: Uint8Array, sender = "9520000000011") {
  const archive = new MemoryArchive();
  const store = new MemoryMessageStore();
  store.identifiers.set("1", [{ qualifier: "14", value: sender }]);
  const fileSha256 = await archive.put(bytes);
  const id = randomUUID();
  store.add({
    id,
    environment: "test",
    flowId: flow.id,
    state: "received",
    fileSha256,
    partner: "1",
  });
  const handler = createPipeline({
    store,
    archive,
    translator: {
      runMapping: async () => {
        throw new Error("no mapping runs in these tests");
      },
    },
    flows: new MemoryFlows([flow]),
    references: new MemoryReferences({ prefix: "CT", first: 1 }),
    chainSteps: false,
    mostMessagesPerFile: 3,
  });
  const job: Job = {
    type: "message.parse",
    version: 1,
    messageId: id,
    environment: "test",
    enqueuedAt: new Date().toISOString(),
    payload: { fileSha256 },
  };
  await handler(job, client, { msgId: "1", attempt: 1, signal: new AbortController().signal });
  return store.transitions.get(id)?.map((t) => [t.to, t.error?.code ?? null]);
}

describe("an inbound file of many messages", () => {
  it("is processed up to the most parts of a file, and fails past it, read no further", async () => {
    // Its interchange and its messages count together: 1 and 2 are 3, the most here.
    expect(await parse(interchange(2))).toEqual([
      ["parsed", null],
      ["validated", null],
    ]);
    expect(await parse(interchange(3))).toEqual([["failed", "TOO_MANY_MESSAGES"]]);
  });

  it("is refused for its sender first, when it is not the partner's", async () => {
    expect(await parse(interchange(4), "9520000000059")).toEqual([
      ["failed", "SENDER_NOT_PARTNER"],
    ]);
  });

  /**
   * The parse step on a file of `count` small orders, in a process of its own whose heap is
   * limited to 128 MiB: a step that kept a record or a tree of every message would run out of
   * memory and end it. The file itself is outside the heap.
   */
  async function inSmallHeap(count: number, empty = false) {
    const script = `
      import { randomUUID } from "node:crypto";
      import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
      import {
        createPipeline, MemoryArchive, MemoryFlows, MemoryMessageStore, MemoryReferences,
      } from "./src/pipeline/index.ts";
      const count = ${count};
      const encoder = new TextEncoder();
      const bytes = new Uint8Array(count * 200);
      let at = 0;
      if (${empty}) {
        // As many interchanges, each without a message.
        at += encoder.encodeInto("UNA:+.? '", bytes).written;
        for (let n = 1; n <= count; n++) {
          const text = ${JSON.stringify(EMPTY)}.replaceAll("#", String(n));
          at += encoder.encodeInto(text, bytes.subarray(at)).written;
        }
      } else {
        at += encoder.encodeInto(${JSON.stringify(HEADER)}, bytes).written;
        for (let n = 1; n <= count; n++) {
          const text = ${JSON.stringify(order("#"))}.replaceAll("#", String(n));
          at += encoder.encodeInto(text, bytes.subarray(at)).written;
        }
        at += encoder.encodeInto("UNZ+" + count + "+IC000112'", bytes.subarray(at)).written;
      }
      const archive = new MemoryArchive();
      const store = new MemoryMessageStore();
      store.identifiers.set("1", [{ qualifier: "14", value: "9520000000011" }]);
      const fileSha256 = await archive.put(bytes.subarray(0, at));
      const id = randomUUID();
      store.add({ id, environment: "test", flowId: "f", state: "received", fileSha256, partner: "1" });
      const flow = {
        direction: "inbound", id: "f", registries: corpusRegistries, mappings: [], format: {},
        message: { type: "ORDERS", version: "D", release: "01B", agency: "UN" },
        outputName: "orders.csv", endpoint: "erp-orders", acknowledgements: { endpoint: "sftp" },
      };
      const handler = createPipeline({
        store, archive, flows: new MemoryFlows([flow]), chainSteps: false,
        references: new MemoryReferences({ prefix: "CT", first: 1 }),
        translator: { runMapping: async () => { throw new Error("unused"); } },
      });
      const client = { query: async () => ({ rows: [{ id: "1" }], rowCount: 1 }) };
      await handler(
        { type: "message.parse", version: 1, messageId: id, environment: "test",
          enqueuedAt: new Date().toISOString(), payload: { fileSha256 } },
        client, { msgId: "1", attempt: 1, signal: new AbortController().signal },
      );
      console.log(JSON.stringify({
        bytes: at,
        transitions: store.transitions.get(id).map((t) => [t.to, t.error?.code ?? null]),
      }));
    `;
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--max-old-space-size=128", "--input-type=module", "-e", script],
        {
          cwd: new URL("../../", import.meta.url),
          maxBuffer: 1024 * 1024,
          timeout: 50_000,
          killSignal: "SIGKILL",
        },
      );
      return JSON.parse(stdout) as { bytes: number; transitions: unknown };
    } catch (error) {
      // Out of memory, or too slow: what the process said.
      const { stderr } = error as { stderr?: string };
      throw new Error(`the parse step failed in a heap of 128 MiB: ${stderr?.slice(-2000)}`);
    }
  }

  it("of 250,000 small orders (42 MB) fails within a heap of 128 MiB", async () => {
    const result = await inSmallHeap(250_000);
    expect(result.bytes).toBeGreaterThan(40_000_000);
    expect(result.transitions).toEqual([["failed", "TOO_MANY_MESSAGES"]]);
  }, 60_000);

  it("of 600,000 interchanges without a message (45 MB) fails within a heap of 128 MiB", async () => {
    const result = await inSmallHeap(600_000, true);
    expect(result.bytes).toBeGreaterThan(40_000_000);
    expect(result.transitions).toEqual([["failed", "TOO_MANY_MESSAGES"]]);
  }, 60_000);

  it("of exactly the most parts is processed within a heap of 128 MiB", async () => {
    // Its interchange and 9,999 orders: 10,000.
    const result = await inSmallHeap(9_999);
    expect(result.transitions).toEqual([
      ["parsed", null],
      ["validated", null],
    ]);
  }, 60_000);
});
