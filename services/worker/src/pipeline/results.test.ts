import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat } from "@libredi/erp-formats";
import { createQueue, processJobs, sendJob } from "@libredi/queue";
import { databaseWithPgmq } from "@libredi/queue/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  createEventHandler,
  createPipeline,
  DELIVER_QUEUE,
  EVENTS_QUEUE,
  eventJobs,
  type InboundFlow,
  LocalTranslator,
  MESSAGES_QUEUE,
  MemoryArchive,
  MemoryFlows,
  MemoryMessageStore,
  perMessage,
  pipelineJobs,
} from "./index.ts";

/* What the connectors say of a delivery (transport.result, on worker_events), applied by the worker. */

const repo = new URL("../../../../", import.meta.url);
const read = (path: string) => readFile(new URL(path, repo));
const yaml = async (path: string) =>
  parse(new TextDecoder().decode(await read(path))) as Record<string, unknown>;

let db: PGlite;
let archive: MemoryArchive;
let store: MemoryMessageStore;

/** An ORDERS taken to mapped, with its CSV handed to the connectors: the id and the file's reference. */
async function mapped(): Promise<{ id: string; csv: string }> {
  const flow: InboundFlow = {
    direction: "inbound",
    id: "orders-to-csv",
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
  const id = randomUUID();
  const fileSha256 = await archive.put(
    new Uint8Array(await read("examples/flows/orders-to-csv/fixtures/po-0100.edi")),
  );
  store.add({
    id,
    environment: "test",
    flowId: flow.id,
    state: "received",
    fileSha256,
    partner: "1",
  });
  await sendJob(db, pipelineJobs, MESSAGES_QUEUE, {
    type: "message.parse",
    version: 1,
    messageId: id,
    environment: "test",
    enqueuedAt: new Date().toISOString(),
    payload: { fileSha256 },
  });
  const handler = createPipeline({
    store,
    archive,
    translator: new LocalTranslator(archive),
    flows: new MemoryFlows([flow]),
  });
  for (let round = 0; round < 10; round++) {
    if ((await processJobs(db, pipelineJobs, MESSAGES_QUEUE, handler, { batch: 5 })).length === 0)
      break;
  }
  return { id, csv: store.messages.get(id)?.outputs?.[0]?.sha256 as string };
}

const result = (messageId: string, payload: Record<string, unknown>) =>
  sendJob(db, eventJobs, EVENTS_QUEUE, {
    type: "transport.result",
    version: 1,
    messageId,
    environment: "test",
    enqueuedAt: new Date().toISOString(),
    payload: { deliveryId: "17", attempt: 1, at: "2030-10-15T09:05:00Z", ...payload },
  });

const handle = () =>
  processJobs(db, eventJobs, EVENTS_QUEUE, createEventHandler({ store, component: "worker" }), {
    batch: 10,
  });
const history = (id: string) => store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`);

beforeEach(async () => {
  db = await databaseWithPgmq();
  for (const queue of [MESSAGES_QUEUE, DELIVER_QUEUE, EVENTS_QUEUE]) await createQueue(db, queue);
  archive = new MemoryArchive();
  store = new MemoryMessageStore();
  // The UNB sender of the orders fixture: the distributor's GLN.
  store.identifiers.set("1", [{ qualifier: "14", value: "9520000000011" }]);
}, 20_000);
afterEach(() => db.close());

describe("the results of deliveries", () => {
  it("moves a message to delivered when the connectors delivered its file, once", async () => {
    const { id, csv } = await mapped();
    await result(id, { archiveSha256: csv, outcome: "delivered" });
    await result(id, { archiveSha256: csv, outcome: "delivered" });
    expect((await handle()).map((outcome) => outcome.result)).toEqual(["done", "done"]);
    expect(history(id)?.slice(-1)).toEqual(["mapped>delivered"]);
    const last = store.transitions.get(id)?.at(-1);
    expect(last?.at.toISOString()).toBe("2030-10-15T09:05:00.000Z");
    expect(last).not.toHaveProperty("shadow");
    expect(history(id)).toHaveLength(4);
  });

  it("says in the history of a message that its file went to the shadow folder (#806)", async () => {
    const { id, csv } = await mapped();
    await result(id, { archiveSha256: csv, outcome: "delivered", shadow: true });
    await handle();
    expect(store.transitions.get(id)?.at(-1)).toMatchObject({ to: "delivered", shadow: true });
  });

  it("keeps the receipt of the partner with the file it is for, and the first one only", async () => {
    const { id, csv } = await mapped();
    const receipt = {
      kind: "as2-mdn",
      messageId: "<0123456789abcdef0123456789abcdef@libredi>",
      disposition: "automatic-action/MDN-sent-automatically; processed",
      mic: "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=, sha-256",
      at: "2030-10-15T09:04:58Z",
    };
    await result(id, { archiveSha256: csv, outcome: "delivered", receipt });
    await result(id, {
      archiveSha256: csv,
      outcome: "delivered",
      receipt: { ...receipt, messageId: "<another@libredi>" },
    });
    expect((await handle()).map((outcome) => outcome.result)).toEqual(["done", "done"]);
    expect(store.messages.get(id)?.state).toBe("delivered");
    expect(store.messages.get(id)?.outputs?.map((file) => file.receipt)).toEqual([receipt]);

    // Of a file that is none of the message's, such as a CONTRL: nothing to keep it with.
    const other = await mapped();
    await result(other.id, { archiveSha256: "f".repeat(64), outcome: "delivered", receipt });
    await handle();
    expect(store.messages.get(other.id)?.outputs?.[0]?.receipt).toBeUndefined();
  });

  it("fails a message whose file the connectors could not deliver, with their error", async () => {
    const { id, csv } = await mapped();
    await result(id, {
      archiveSha256: csv,
      outcome: "failed",
      attempt: 5,
      error: {
        code: "SFTP_AUTHENTICATION_FAILED",
        message: "The ERP's SFTP server refused the key.",
      },
    });
    await handle();
    const last = store.transitions.get(id)?.at(-1);
    expect(`${last?.from}>${last?.to}`).toBe("mapped>failed");
    expect(last?.error).toEqual({
      code: "SFTP_AUTHENTICATION_FAILED",
      message: "The ERP's SFTP server refused the key.",
    });
  });

  it("changes no state for a file that is not an output of the message, nor after the message moved on", async () => {
    const { id, csv } = await mapped();
    // The CONTRL sent back for the same message is a delivery too.
    await result(id, { archiveSha256: "e".repeat(64), outcome: "delivered" });
    await handle();
    expect(store.messages.get(id)?.state).toBe("mapped");
    await result(id, { archiveSha256: csv, outcome: "delivered" });
    await result(id, {
      archiveSha256: csv,
      outcome: "failed",
      error: { code: "LATE", message: "A late failure." },
    });
    await handle();
    expect(store.messages.get(id)?.state).toBe("delivered");
  });

  it("moves a failed message to delivered when a delivery resent by hand succeeds after all", async () => {
    const { id, csv } = await mapped();
    await result(id, {
      archiveSha256: csv,
      outcome: "failed",
      attempt: 5,
      error: { code: "SFTP_UNREACHABLE", message: "The ERP's SFTP server did not answer." },
    });
    await handle();
    expect(store.messages.get(id)?.state).toBe("failed");
    // The dead letter is redriven, and this time the file arrives.
    await result(id, { archiveSha256: csv, outcome: "delivered", attempt: 1 });
    await handle();
    expect(history(id)?.slice(-2)).toEqual(["mapped>failed", "failed>delivered"]);
    expect(store.messages.get(id)?.state).toBe("delivered");
  });

  it("names the ERP file of each message after it, unless the flow keeps the name of the format", async () => {
    const { id } = await mapped();
    expect(store.messages.get(id)?.outputs?.map((file) => file.name)).toEqual([`orders-${id}.csv`]);
    expect(perMessage("orders.csv", "m1")).toBe("orders-m1.csv");
    expect(perMessage("ORDERS", "m1")).toBe("ORDERS-m1");
    expect(perMessage(".hidden", "m1")).toBe(".hidden-m1");
    expect(perMessage("a.b.xml", "m1")).toBe("a.b-m1.xml");
  });

  it("dead-letters a result that does not follow the contract, or for a message it does not know", async () => {
    await db.query("SELECT pgmq.send($1, $2::jsonb)", [
      EVENTS_QUEUE,
      JSON.stringify({
        type: "transport.result",
        version: 1,
        messageId: randomUUID(),
        environment: "test",
        enqueuedAt: "2030-10-15T09:05:00Z",
        payload: {
          deliveryId: "1",
          archiveSha256: "a".repeat(64),
          outcome: "failed",
          at: "2030-10-15T09:05:00Z",
          attempt: 1,
        },
      }),
    ]);
    await result(randomUUID(), { archiveSha256: "a".repeat(64), outcome: "delivered" });
    const outcomes = await handle();
    expect(outcomes.map((outcome) => outcome.result)).toEqual(["dead", "dead"]);
  });
});
