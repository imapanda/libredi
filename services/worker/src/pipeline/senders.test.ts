import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat } from "@libredi/erp-formats";
import type { Job, SqlClient } from "@libredi/queue";
import { beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { MOST_SENDERS_PER_FILE } from "./handlers.ts";
import {
  createPipeline,
  type InboundFlow,
  MemoryArchive,
  MemoryFlows,
  MemoryMessageStore,
  MemoryReferences,
  type PartnerIdentifier,
} from "./index.ts";

/*
 * The senders of a file (UNB), checked at a cost that does not grow with its interchanges: one
 * query whatever the file holds, and a file of more senders than a partner has, or of a sender no
 * interchange can have, fails at once. Fictitious data only.
 */

const repo = new URL("../../../../", import.meta.url);
const GLN = "9520000000011";

/** The store, counting what the check asks it. */
class CountingStore extends MemoryMessageStore {
  readonly asked: (readonly PartnerIdentifier[])[] = [];
  override async senderPartners(
    client: unknown,
    environment: string,
    senders: readonly PartnerIdentifier[],
  ): Promise<number[]> {
    this.asked.push(senders);
    return super.senderPartners(client, environment, senders);
  }
}

let store: CountingStore;
let archive: MemoryArchive;
beforeEach(() => {
  store = new CountingStore();
  archive = new MemoryArchive();
  // An identifier recorded without a qualifier takes a sender of any.
  store.identifiers.set("1", [{ value: GLN, qualifier: "" }]);
});

const client: SqlClient = { query: async () => ({ rows: [] }) };
const yaml = async (path: string) =>
  parseYaml(await readFile(new URL(path, repo), "utf8")) as Record<string, unknown>;

/** Runs the first job of a file of the partner, once, and gives how it left `received`. */
async function receive(text: string, mostMessagesPerFile?: number) {
  const id = randomUUID();
  const fileSha256 = await archive.put(new TextEncoder().encode(text));
  store.add({ id, environment: "test", flowId: "f", state: "received", fileSha256, partner: "1" });
  const flow: InboundFlow = {
    direction: "inbound",
    id: "f",
    message: { type: "ORDERS", version: "D", release: "96A", agency: "UN" },
    registries: corpusRegistries,
    mappings: [
      (await yaml(
        "examples/flows/orders-to-csv/orders.mapping.yaml",
      )) as unknown as InboundFlow["mappings"][number],
    ],
    format: loadCsvFormat(
      await yaml("examples/flows/orders-to-csv/orders.csv.yaml"),
    ) as InboundFlow["format"],
    outputName: "orders.csv",
    endpoint: "erp-orders",
  };
  const handler = createPipeline({
    store,
    archive,
    translator: {
      runMapping: async () => {
        throw new Error("no mapping runs in these tests");
      },
    },
    flows: new MemoryFlows([flow]),
    references: new MemoryReferences(),
    chainSteps: false,
    ...(mostMessagesPerFile === undefined ? {} : { mostMessagesPerFile }),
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
  const moves = store.transitions.get(id) ?? [];
  return { to: moves.at(-1)?.to, error: moves.at(-1)?.error };
}

/** One interchange per sender: a valid order of the corpus, or a CONTRL. */
async function file(senders: readonly string[], sample = "orders-d96a-s3-unoa-minimal") {
  const text = await readFile(new URL(`samples/edifact/valid/${sample}.edi`, repo), "latin1");
  const one = text.slice(text.indexOf("UNB+"));
  return senders
    .map((sender, n) =>
      one
        .replace(/^(UNB\+[^+]*\+)[^+]*/, (_all, head: string) => `${head}${sender}`)
        .replaceAll(/IC\d{6}/g, `IC${String(n + 1).padStart(6, "0")}`),
    )
    .join("");
}
const qualifiers = (count: number) =>
  Array.from({ length: count }, (_, n) => `${GLN}:${n.toString(36).toUpperCase()}`);

describe("the senders of a file", () => {
  it("are asked about in one query, each once, whatever the number of interchanges", async () => {
    const senders = Array.from({ length: 300 }, (_, n) => `${GLN}:${n % 3 === 0 ? "14" : "ZZ"}`);
    expect((await receive(await file(senders))).to).toBe("validated");
    expect(store.asked).toEqual([
      [
        { value: GLN, qualifier: "14" },
        { value: GLN, qualifier: "ZZ" },
      ],
    ]);
  });

  it("are at most a few, past which the file is refused unasked", async () => {
    const most = await receive(await file(qualifiers(MOST_SENDERS_PER_FILE)));
    expect([most.to, store.asked.length]).toEqual(["validated", 1]);
    const { to, error } = await receive(await file(qualifiers(MOST_SENDERS_PER_FILE + 1)));
    expect([to, error?.code]).toEqual(["failed", "TOO_MANY_SENDERS"]);
    expect(error?.message).not.toContain(GLN);
    expect(store.asked).toHaveLength(1);
  });

  it("are as few in a file of too many messages, read no further than it takes to refuse it", async () => {
    // Each interchange counts as two parts, its own and its message's.
    const senders = await file(qualifiers(MOST_SENDERS_PER_FILE + 10));
    const past = await receive(senders, 2 * MOST_SENDERS_PER_FILE + 1);
    expect([past.to, past.error?.code]).toEqual(["failed", "TOO_MANY_SENDERS"]);
    expect(store.asked).toEqual([]);
    const before = await receive(senders, 10);
    expect([before.to, before.error?.code]).toEqual(["failed", "TOO_MANY_MESSAGES"]);
    expect(store.asked.map((asked) => asked.length)).toEqual([6]);
  });

  it("name the first interchange whose sender two partners could own", async () => {
    store.identifiers.set("2", [{ value: GLN, qualifier: "ZZ" }]);
    const { to, error } = await receive(
      await file([`${GLN}:14`, `${GLN}:14`, `${GLN}:ZZ`, `${GLN}:ZZ`]),
    );
    expect([to, error?.code]).toEqual(["failed", "SENDER_AMBIGUOUS"]);
    expect(error?.message).toContain("interchange 3 of the file");
    expect(store.asked).toHaveLength(1);
  });

  it("are refused for the first at fault, whether another partner could own it or none does", async () => {
    store.identifiers.set("2", [{ value: GLN, qualifier: "ZZ" }]);
    const stranger = "9520000000059:14";
    const first = async (...senders: string[]) => (await receive(await file(senders))).error;
    expect((await first(`${GLN}:14`, `${GLN}:ZZ`, stranger))?.code).toBe("SENDER_AMBIGUOUS");
    const { code, message } = (await first(`${GLN}:14`, stranger, `${GLN}:ZZ`)) ?? {};
    expect(code).toBe("SENDER_NOT_PARTNER");
    expect(message).toContain("interchange 2 of the file");
  });

  it.each([
    ["a control character", `${GLN}:\u00001`],
    ["a qualifier no identifier can have", `${GLN}:${"1".repeat(36)}`],
  ])("are refused at once with %s, which no query is given", async (_name, sender) => {
    const alone = await receive(await file([sender]));
    expect([alone.to, alone.error?.code]).toEqual(["failed", "SENDER_NOT_PARTNER"]);
    expect(store.asked).toEqual([]);
    const { to, error } = await receive(await file([`${GLN}:14`, sender]));
    expect([to, error?.code]).toEqual(["failed", "SENDER_NOT_PARTNER"]);
    expect(error?.message).toContain("interchange 2 of the file");
    expect(store.asked).toEqual([[{ value: GLN, qualifier: "14" }]]);
  });
});

describe("the senders of a CONTRL", () => {
  const CONTRL = "contrl-s3-unoa-accepted";

  it("are asked about in one query, each once", async () => {
    const senders = Array.from({ length: 200 }, () => `${GLN}:14`);
    // Nothing it names was sent: it is read, and matches nothing.
    expect((await receive(await file(senders, CONTRL))).error?.code).toBe("CONTRL_NOT_MATCHED");
    expect(store.asked).toEqual([[{ value: GLN, qualifier: "14" }]]);
  });

  it("are at most a few, and none with a control character", async () => {
    const many = await receive(await file(qualifiers(MOST_SENDERS_PER_FILE + 1), CONTRL));
    expect([many.to, many.error?.code]).toEqual(["failed", "TOO_MANY_SENDERS"]);
    const long = await receive(await file([`${GLN}:${"1".repeat(36)}`], CONTRL));
    // The qualifier of a sender has four characters at most.
    expect([long.to, long.error?.code]).toEqual(["failed", "VALUE_TOO_LONG"]);
    // Not even a CONTRL that can be read (#651).
    const control = await receive(await file([`${GLN}:\u00001`], CONTRL));
    expect([control.to, control.error?.code]).toEqual(["failed", "INVALID_CHARACTER"]);
    expect(store.asked).toEqual([]);
  });
});
