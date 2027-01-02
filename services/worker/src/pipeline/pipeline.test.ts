import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadEInvoiceFormat } from "@libredi/einvoice";
import { loadCsvFormat } from "@libredi/erp-formats";
import { MAPPING_ENGINE, type Mapping } from "@libredi/mapping";
import {
  createQueue,
  type Job,
  type Outcome,
  processJobs,
  type SqlClient,
  sendJob,
} from "@libredi/queue";
import { databaseWithPgmq } from "@libredi/queue/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { validationError } from "./handlers.ts";
import {
  createPipeline,
  DELIVER_QUEUE,
  deliverJobs,
  type Flow,
  FlowNotConfigured,
  type FlowRequest,
  type Flows,
  type InboundFlow,
  LocalTranslator,
  MappingFailed,
  MESSAGES_QUEUE,
  MemoryArchive,
  MemoryFlows,
  MemoryMessageStore,
  pipelineJobs,
  type Translator,
} from "./index.ts";

/*
 * The pipeline end to end, in memory except the queue (pgmq in PGlite): the reference flow
 * examples/flows/orders-to-csv, from its fictitious ORDERS to the transport.deliver job of the
 * connectors carrying the CSV that the flow expects.
 */

const repo = new URL("../../../../", import.meta.url);
const read = (path: string) => readFile(new URL(path, repo));
const yaml = async (path: string) =>
  parse(new TextDecoder().decode(await read(path))) as Record<string, unknown>;

let db: PGlite;
/** The partner the fixtures come from, as the intake records it from their endpoint. */
const DISTRIBUTOR = "1";
let archive: MemoryArchive;
let store: MemoryMessageStore;
let flow: InboundFlow;

async function ordersFlow(mappings?: InboundFlow["mappings"]): Promise<InboundFlow> {
  const mapping = (await yaml(
    "examples/flows/orders-to-csv/orders.mapping.yaml",
  )) as unknown as Mapping & {
    name: string;
    version: number;
  };
  return {
    direction: "inbound",
    id: "orders-to-csv",
    message: { type: "ORDERS", version: "D", release: "96A", agency: "UN" },
    registries: corpusRegistries,
    mappings: mappings ?? [mapping],
    format: loadCsvFormat(
      await yaml("examples/flows/orders-to-csv/orders.csv.yaml"),
    ) as InboundFlow["format"],
    outputName: "orders.csv",
    endpoint: "erp-orders",
  };
}

/** A message received, archived, with its first job sent: what the intake of the api does. */
async function receive(path: string): Promise<string> {
  return receiveBytes(new Uint8Array(await read(path)));
}

/** The same, for bytes, from the distributor's endpoint; `null` for a file of no partner. */
async function receiveBytes(
  bytes: Uint8Array,
  partner: string | null = DISTRIBUTOR,
): Promise<string> {
  const id = randomUUID();
  const fileSha256 = await archive.put(bytes);
  store.add({
    id,
    environment: "test",
    flowId: flow.id,
    state: "received",
    fileSha256,
    ...(partner === null ? {} : { partner }),
  });
  await sendJob(db, pipelineJobs, MESSAGES_QUEUE, {
    type: "message.parse",
    version: 1,
    messageId: id,
    environment: "test",
    enqueuedAt: new Date().toISOString(),
    payload: { fileSha256 },
  });
  return id;
}

/** Runs the worker until the messages queue is empty; returns every outcome. */
async function work(
  translator: Translator = new LocalTranslator(archive),
  flows: Flows = new MemoryFlows([flow]),
  chainSteps = false, // one job per step, as most tests here count them
) {
  const handler = createPipeline({ store, archive, translator, flows, chainSteps });
  const all: Outcome[] = [];
  for (let round = 0; round < 20; round++) {
    const outcomes = await processJobs(db, pipelineJobs, MESSAGES_QUEUE, handler, {
      batch: 5,
      retry: { maxAttempts: 3 },
    });
    if (outcomes.length === 0) break;
    all.push(...outcomes);
  }
  return all;
}

const deliveries = async () =>
  (
    await db.query<{ message: Job }>(`SELECT message FROM pgmq.q_${DELIVER_QUEUE} ORDER BY msg_id`)
  ).rows.map((row) => row.message);

beforeEach(async () => {
  db = await databaseWithPgmq();
  await createQueue(db, MESSAGES_QUEUE);
  await createQueue(db, DELIVER_QUEUE);
  archive = new MemoryArchive();
  store = new MemoryMessageStore();
  // The UNB sender of the fixtures of the reference flow: the distributor's GLN.
  store.identifiers.set(DISTRIBUTOR, [{ qualifier: "14", value: "9520000000011" }]);
  flow = await ordersFlow();
}, 20_000);
afterEach(() => db.close());

describe("the pipeline of the worker", () => {
  it("takes an ORDERS from received to a transport.deliver job with the CSV of the reference flow", async () => {
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const outcomes = await work();
    expect(outcomes.map((outcome) => outcome.result)).toEqual(["done", "done", "done"]);

    const [delivery, ...more] = await deliveries();
    expect(more).toEqual([]);
    expect(deliverJobs.check(delivery)).toEqual(delivery);
    expect(delivery).toMatchObject({
      type: "transport.deliver",
      messageId: id,
      environment: "test",
      payload: { endpoint: "erp-orders", fileName: `orders-${id}.csv` },
    });
    const csv = await archive.get((delivery as Job).payload["archiveSha256"] as string);
    expect(Buffer.from(csv)).toEqual(
      await read("examples/flows/orders-to-csv/fixtures/po-0100.orders.csv"),
    );

    const message = store.messages.get(id);
    expect(message?.state).toBe("mapped");
    expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual([
      "received>parsed",
      "parsed>validated",
      "validated>mapped",
    ]);
    expect(store.transitions.get(id)?.[2]?.configuration).toEqual({
      flowId: "orders-to-csv",
      mappingVersionIds: [`${flow.mappings[0]?.name}@${flow.mappings[0]?.version}`],
      // The engine is recorded with the frozen versions it ran (#409).
      engine: MAPPING_ENGINE,
    });
    expect(MAPPING_ENGINE).toMatch(/^jsonata \d+\.\d+\.\d+$/);
  });

  it("runs the flow that reads the first message of the file, and asks for no other file (#679)", async () => {
    const asked: unknown[] = [];
    const route = store.route.bind(store);
    store.route = (client, id, message) => {
      asked.push(message);
      return route(client, id, message);
    };
    // The intake gave every file the flow of the invoices.
    const invoices: Flow = {
      ...flow,
      id: "invoices",
      message: { ...flow.message, type: "INVOIC" },
    };
    store.routes.set("ORDERS", flow.id);
    const given = async (text: string) => {
      const id = await receiveBytes(new TextEncoder().encode(text));
      const message = store.messages.get(id);
      if (message !== undefined) store.messages.set(id, { ...message, flowId: invoices.id });
      return id;
    };
    const orders = await read("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const text = new TextDecoder().decode(orders);
    const id = await given(text);
    await work(undefined, new MemoryFlows([flow, invoices]));
    expect(store.messages.get(id)).toMatchObject({ flowId: flow.id, state: "mapped" });
    expect(asked).toEqual([
      { type: "ORDERS", version: "D96A", association: expect.stringMatching(/^[A-Z0-9]*$/) },
    ]);
    // The code of the association as the partner writes it, and the first message that is not a
    // CONTRL: a file that begins with one goes the way of the others, and fails (#651).
    asked.length = 0;
    const energy = text.replaceAll("IC000101", "IC000103").replace(":UN:LBR001'", ":UN:2.8e'");
    const contrl = "UNH+1+CONTRL:D:3:UN'UCI+R1+A+B+7'UNT+3+1'";
    const mixed = text.replaceAll("IC000101", "IC000104").replace("UNH+1+", `${contrl}UNH+2+`);
    const both = [await given(energy), await given(mixed)];
    await work(undefined, new MemoryFlows([flow, invoices]));
    expect(asked).toMatchObject([
      { type: "ORDERS", association: "2.8e" },
      { type: "ORDERS", association: "LBR001" },
    ]);
    expect(both.map((id) => store.messages.get(id)?.flowId)).toEqual([flow.id, flow.id]);
    expect(store.messages.get(both[1] ?? "")?.state).toBe("failed");

    // A UNH that no flow is for, a file that holds none, and a replay, which keeps its flow.
    asked.length = 0;
    const replay = await given(text.replaceAll("IC000101", "IC000105"));
    const message = store.messages.get(replay);
    if (message !== undefined) store.messages.set(replay, { ...message, replayOf: id });
    const others = [
      await given(
        text.replaceAll("IC000101", "IC000102").replace(":UN:LBR001'", `:UN:${"L".repeat(36)}'`),
      ),
      await given("order;date\n1;2030-10-15\n"),
      replay,
    ];
    await work(undefined, new MemoryFlows([flow, invoices]));
    expect(asked).toEqual([]);
    for (const other of others) {
      expect(store.messages.get(other)).toMatchObject({ flowId: invoices.id, state: "failed" });
    }
  });

  it("names whose job each one is: the partner's in its own queue, the endpoint's in the connectors' (#811)", async () => {
    await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const groupsOf = async (queue: string) =>
      (
        await db.query<{ name: string }>(
          `SELECT headers->>'x-pgmq-group' AS name FROM pgmq.q_${queue}`,
        )
      ).rows.map((row) => row.name);
    const handler = createPipeline({
      store,
      archive,
      translator: new LocalTranslator(archive),
      flows: new MemoryFlows([flow]),
      chainSteps: false,
    });
    const groups: string[][] = [];
    for (let step = 0; step < 3; step++) {
      await processJobs(db, pipelineJobs, MESSAGES_QUEUE, handler);
      groups.push(await groupsOf(MESSAGES_QUEUE));
    }
    // message.map, then message.render, then nothing: the delivery is in the other queue.
    expect(groups).toEqual([[`test/${DISTRIBUTOR}`], [`test/${DISTRIBUTOR}`], []]);
    expect(await groupsOf(DELIVER_QUEUE)).toEqual([`test/${flow.endpoint}`]);
  });

  it("delivers an interchange followed by padding up to the end of the file (#544)", async () => {
    const file = await read("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    // Spaces, NUL bytes and the end of file of DOS tools, as a mainframe or a VAN may add.
    const padded = Buffer.concat([file, Buffer.from("   \0\0\x1a", "latin1")]);
    const id = await receiveBytes(new Uint8Array(padded));
    const outcomes = await work();
    expect(outcomes.map((outcome) => outcome.result)).toEqual(["done", "done", "done"]);
    expect(store.messages.get(id)?.state).toBe("mapped");
    expect(await deliveries()).toHaveLength(1);
  });

  it("records the EDIFACT tree of each document at validated and its canonical document at mapped", async () => {
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    await work();
    const documents = store.documents.get(id) ?? [];
    expect(documents.length).toBeGreaterThan(0);
    for (const document of documents) {
      expect(document.messageType).toBe("ORDERS");
      expect(document.messageVersion).toBe("D.96A");
      expect(document.reference).toBeTruthy();
      for (const form of ["edifact", "canonical"] as const) {
        const bytes = await archive.get(document[form] as string);
        expect(document.sizes[form]).toBe(bytes.length);
        expect(() => JSON.parse(new TextDecoder().decode(bytes))).not.toThrow();
      }
    }
  });

  it("records the trees but no canonical document when the mapping fails", async () => {
    flow = await ordersFlow([
      {
        name: "refuses everything",
        version: 3,
        fields: { orderNumber: { expression: '$error("this order cannot be mapped")' } },
      } as unknown as InboundFlow["mappings"][number],
    ]);
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    await work();
    const documents = store.documents.get(id) ?? [];
    expect(documents.length).toBeGreaterThan(0);
    expect(documents.every((d) => d.edifact !== undefined && d.canonical === undefined)).toBe(true);
  });

  it("keeps the positions of the issues of a file that fails validation at parsed", async () => {
    const id = await receive("samples/edifact/invalid/missing-mandatory-segment.edi");
    await work();
    const error = store.transitions.get(id)?.[1]?.error;
    expect(error?.issueCount).toBeGreaterThan(0);
    expect(error?.issues?.length).toBeGreaterThan(0);
    expect(error?.issues?.[0]).toMatchObject({
      code: "MISSING_MANDATORY_SEGMENT",
      severity: "error",
      offset: expect.any(Number),
      tag: expect.anything(),
    });
    expect(error?.issues?.[0]).toHaveProperty("element");
  });

  it("bounds the error of a failed message: 500 long issues stay under the 16384 bytes of the column", () => {
    const long = "x".repeat(5000);
    const issues = Array.from({ length: 500 }, (_, i) => ({
      code: "UNT_COUNT_MISMATCH" as const,
      severity: "error" as const,
      layer: "structure" as const,
      position: { segment: i, tag: "UNT", element: 1, component: 1, repetition: null },
      expected: long,
      found: long,
      message: long,
      hint: long,
      offset: 1_000_000 + i,
      line: i + 1,
      column: 1,
    }));
    const error = validationError(issues, 500);
    expect(error.issues.length).toBeLessThanOrEqual(10);
    expect(error.issueCount).toBe(500);
    expect(JSON.stringify(error).length).toBeLessThan(16384);
    expect(new TextEncoder().encode(JSON.stringify(error)).length).toBeLessThan(16384);
  });

  it("keeps the error under the column's bytes when the file's values grow as JSON or UTF-8", () => {
    // A control character is six bytes in JSON (\u0001), an accented letter two in UTF-8.
    const grows = "\u0001é".repeat(2500);
    const issues = Array.from({ length: 20 }, (_, i) => ({
      code: "INVALID_CHARACTER" as const,
      severity: "error" as const,
      layer: "tokenizer" as const,
      position: { segment: i, tag: "NAD", element: 3, component: null, repetition: null },
      expected: grows,
      found: grows,
      message: grows,
      hint: grows,
      offset: i,
      line: 1,
      column: i + 1,
    }));
    const error = validationError(issues, 20);
    const bytes = new TextEncoder().encode(JSON.stringify(error)).length;
    expect(bytes).toBeLessThanOrEqual(12_000);
    // Room for a few issues all the same, the first ones, in order.
    expect(error.issues.length).toBeGreaterThan(0);
    expect(error.issues.map((issue) => issue.offset)).toEqual(error.issues.map((_, i) => i));
    expect(error.issueCount).toBe(20);
  });

  it("does each step once, however often its job is delivered", async () => {
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    await work();
    // Every job of the message once more, as after a lease that ended after the commit.
    const translator = new LocalTranslator(archive);
    const send = (type: string, payload: Record<string, unknown>) =>
      sendJob(db, pipelineJobs, MESSAGES_QUEUE, {
        type,
        version: 1,
        messageId: id,
        environment: "test",
        enqueuedAt: new Date().toISOString(),
        payload,
      });
    const fileSha256 = store.messages.get(id)?.fileSha256 as string;
    await send("message.parse", { fileSha256 });
    await send("message.map", { documents: [fileSha256] });
    await send("message.render", { outputs: [fileSha256] });
    const again = await work(translator);
    expect(again.map((outcome) => outcome.result)).toEqual(["done", "done", "done"]);
    expect(translator.calls).toBe(0);
    expect(await deliveries()).toHaveLength(1);
    expect(store.transitions.get(id)).toHaveLength(3);
  });

  it("quotes what it does not expect of a file in a few characters, and refuses a reference the database has no place for", async () => {
    const PO = "examples/flows/orders-to-csv/fixtures/po-0100.edi";
    const text = (await read(PO)).toString("latin1");
    const reference = "1".repeat(15);
    const renamed = text
      .replace("UNH+1+", `UNH+${reference}+`)
      .replace(/(UNT\+\d+\+)1'/, `$1${reference}'`);
    expect(renamed.split(reference)).toHaveLength(3);
    const receiveText = (file: string) => receiveBytes(new TextEncoder().encode(file));
    const long = await receiveText(renamed);
    const ofType = (type: string, unb: string) =>
      receiveText(text.replace("ORDERS:D:96A:UN", `${type}:D:96A:UN`).replaceAll("IC000101", unb));
    const typed = await ofType("XXXXXX", "IC000102");
    const typedLong = await ofType("X".repeat(20_000), "IC000103");
    await work();
    // Longer than an..14, or than the six letters of a type: an error of the envelope.
    for (const id of [long, typedLong]) {
      const [only, ...more] = store.transitions.get(id) ?? [];
      expect(more).toEqual([]);
      expect(only).toMatchObject({ from: "received", to: "failed" });
      expect(only?.error?.code).toBe("VALUE_TOO_LONG");
      expect(only?.error?.message.length).toBeLessThan(200);
      expect(store.documents.get(id)).toBeUndefined();
    }
    const error = store.transitions.get(typed)?.at(-1)?.error;
    expect(error?.code).toBe("UNEXPECTED_MESSAGE");
    expect(error?.message).toMatch(/; the flow reads ORDERS D\.96A \(UN\)\.$/);
    expect(error?.message.length).toBeLessThan(200);
    expect(store.messages.get(typed)?.state).toBe("failed");
  });

  it("fails a file whose envelope is wrong at received, and one whose message is wrong at parsed", async () => {
    const envelope = await receive("samples/edifact/invalid/unt-count-mismatch.edi");
    const structure = await receive("samples/edifact/invalid/missing-mandatory-segment.edi");
    await work();
    const history = (id: string) => store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`);
    expect(history(envelope)).toEqual(["received>failed"]);
    expect(store.transitions.get(envelope)?.[0]?.error?.code).toBe("UNT_COUNT_MISMATCH");
    expect(history(structure)).toEqual(["received>parsed", "parsed>failed"]);
    expect(store.transitions.get(structure)?.[1]?.error?.code).toBe("MISSING_MANDATORY_SEGMENT");
    expect(await deliveries()).toEqual([]);
  });

  describe("an interchange that does not come from the partner of its endpoint", () => {
    const ORDERS = "examples/flows/orders-to-csv/fixtures/po-0100.edi";
    /** The error of a message refused at received, before anything read its documents. */
    const refused = (id: string) => {
      expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual([
        "received>failed",
      ]);
      expect(store.documents.get(id)).toBeUndefined();
      const error = store.transitions.get(id)?.[0]?.error;
      expect(error?.code).toBe("SENDER_NOT_PARTNER");
      // ADR 14: an error names places, never a value of the file.
      expect(error?.message).not.toMatch(/952000000|IC0001/);
      return error?.message;
    };

    it("is refused at received: nothing is read, mapped or delivered", async () => {
      // The partner of the endpoint is another company than the one the file names as sender.
      store.identifiers.set(DISTRIBUTOR, [{ qualifier: "14", value: "9520000000059" }]);
      const id = await receive(ORDERS);
      await work();
      expect(refused(id)).toBe(
        "The sender of interchange 1 of the file (UNB) is not one of the identifiers of the partner it came from: the file is not processed, and gets no acknowledgement.",
      );
      expect(await deliveries()).toEqual([]);
    });

    it("is refused when the qualifier differs; an identifier without qualifier takes any", async () => {
      store.identifiers.set(DISTRIBUTOR, [{ qualifier: "ZZ", value: "9520000000011" }]);
      const other = await receive(ORDERS);
      await work();
      refused(other);
      store.identifiers.set(DISTRIBUTOR, [
        { qualifier: "ZZ", value: "9520000000099" },
        { qualifier: "", value: "9520000000011" },
      ]);
      const same = await receive(ORDERS);
      await work();
      expect(store.messages.get(same)?.state).not.toBe("failed");
      expect(await deliveries()).toHaveLength(1);
    });

    it("is refused when any interchange of the file is another sender's", async () => {
      const text = new TextDecoder().decode(await read(ORDERS));
      // The same interchange again, from another sender, under its own reference.
      const second = text
        .replace(/^UNA[^\n]*\n/, "")
        .replace("9520000000011:14", "9520000000059:14")
        .replaceAll("IC000101", "IC000199");
      const id = await receiveBytes(new TextEncoder().encode(text + second));
      await work();
      expect(refused(id)).toMatch(/^The sender of interchange 2 of the file \(UNB\)/);
    });

    it("is refused when the partner has no identifiers, or the file came from no partner", async () => {
      store.identifiers.delete(DISTRIBUTOR);
      const bare = await receive(ORDERS);
      const nobody = await receiveBytes(new Uint8Array(await read(ORDERS)), null);
      await work();
      expect(refused(bare)).toMatch(/has no identifiers.*Add to the partner the identifier/);
      expect(refused(nobody)).toMatch(/^The file came from no partner/);
    });
  });

  it("fails a message the mapping cannot map, with the mapping and the field in its error", async () => {
    flow = await ordersFlow([
      {
        name: "refuses everything",
        version: 3,
        fields: { orderNumber: { expression: '$error("this order cannot be mapped")' } },
      } as unknown as InboundFlow["mappings"][number],
    ]);
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    await work();
    const last = store.transitions.get(id)?.at(-1);
    expect(`${last?.from}>${last?.to}`).toBe("validated>failed");
    expect(last?.error?.message).toContain('The mapping "refuses everything" failed');
    expect(await deliveries()).toEqual([]);
  });

  it("fails a message whose canonical document is not valid, before the next mapping reads it (#638)", async () => {
    // An order whose date the mapping does not find: here, a qualifier that is not in the file.
    const [partner] = (await ordersFlow()).mappings as unknown as {
      fields: Record<string, { expression: string }>;
    }[];
    const mapping = structuredClone(partner) as NonNullable<typeof partner>;
    mapping.fields["issueDate"] = { expression: '(DTM[e1.c1 = "999"].e1.c2)' };
    const next = { name: "ERP rows", version: 1, fields: { rows: { expression: "lines" } } };
    flow = await ordersFlow([mapping, next] as unknown as InboundFlow["mappings"]);
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const translator = new LocalTranslator(archive);
    const outcomes = await work(translator);
    expect(outcomes.map((outcome) => outcome.result)).toEqual(["done", "done"]);
    expect(translator.calls).toBe(1);
    const last = store.transitions.get(id)?.at(-1);
    expect(last).toMatchObject({
      from: "validated",
      to: "failed",
      error: {
        code: "CANONICAL_INVALID",
        message: `The mapping "${flow.mappings[0]?.name}" failed in issueDate: it is missing, and a canonical order needs it (contracts/canonical/v1/order.schema.json, rule required)`,
      },
    });
    expect(await deliveries()).toEqual([]);
    const letters = await db.query(`SELECT 1 FROM pgmq.q_${MESSAGES_QUEUE}_dlq`);
    expect(letters.rows).toEqual([]);
  });

  it("fails a message whose ERP file cannot be written, and dead-letters nothing", async () => {
    // An ERP mapping that gives no order date (#638 refuses a canonical order without one): the CSV
    // format requires ORDER_DATE, and sending the job again would fail the same way.
    const [partner] = (await ordersFlow()).mappings;
    const erp = {
      name: "ERP rows",
      version: 1,
      flow: {
        direction: "outbound",
        message: { syntax: "csv", type: "orders" },
        canonical: { documentType: "order", schemaVersion: 1 },
      },
      fields: Object.fromEntries(
        ["documentType", "schemaVersion", "documentNumber", "currency", "parties", "lines"].map(
          (name) => [name, { expression: name }],
        ),
      ),
    };
    flow = await ordersFlow([partner, erp] as unknown as InboundFlow["mappings"]);
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const outcomes = await work();
    expect(outcomes.map((outcome) => outcome.result)).toEqual(["done", "done", "done"]);
    const last = store.transitions.get(id)?.at(-1);
    expect(`${last?.from}>${last?.to}`).toBe("mapped>failed");
    expect(last?.error?.code).toBe("ERP_FILE_NOT_WRITTEN");
    expect(last?.error?.message).toContain("The ERP file cannot be written:");
    expect(last?.error?.message).toContain("ORDER_DATE");
    expect(await deliveries()).toEqual([]);
    const letters = await db.query(`SELECT 1 FROM pgmq.q_${MESSAGES_QUEUE}_dlq`);
    expect(letters.rows).toEqual([]);
  });

  describe("electronic invoices", () => {
    const folder = "examples/flows/invoic-to-einvoice/";
    /** The reference flow, with other data in its format when a test gives some. */
    async function invoiceFlow(data?: Record<string, unknown>): Promise<InboundFlow> {
      const format = await yaml(`${folder}einvoice.yaml`);
      return {
        direction: "inbound",
        id: "invoic-to-einvoice",
        message: { type: "INVOIC", version: "D", release: "96A", agency: "UN" },
        registries: corpusRegistries,
        mappings: [
          (await yaml(
            `${folder}customer-invoic.mapping.yaml`,
          )) as unknown as InboundFlow["mappings"][number],
        ],
        format: loadEInvoiceFormat(data === undefined ? format : { ...format, data }),
        outputName: "invoice.xml",
        endpoint: "platform-drop",
      };
    }
    beforeEach(() => {
      // The supplier of the invoices: the company's own system sends them.
      store.identifiers.set(DISTRIBUTOR, [{ qualifier: "14", value: "9520000000035" }]);
    });

    it("writes an INVOIC as the UBL invoice of its flow, and gives it to the connectors", async () => {
      flow = await invoiceFlow();
      const id = await receive(`${folder}fixtures/inv-2030-0201.edi`);
      await work();
      expect((await store.get(db, id))?.state).toBe("mapped");
      const [delivery, ...others] = await deliveries();
      expect(others).toEqual([]);
      expect(delivery).toMatchObject({
        type: "transport.deliver",
        payload: {
          endpoint: "platform-drop",
          fileName: `invoice-${id}.xml`,
          contentType: "application/xml",
        },
      });
      const sent = await archive.get(delivery?.payload["archiveSha256"] as string);
      expect(new TextDecoder().decode(sent)).toBe(
        new TextDecoder().decode(await read(`${folder}fixtures/inv-2030-0201.xml`)),
      );
    });

    /** The invoice and the credit note of the reference flow, in one interchange. */
    async function twoInvoices(change = (text: string) => text): Promise<Uint8Array> {
      const text = async (name: string) =>
        new TextDecoder("latin1").decode(await read(`${folder}fixtures/${name}.edi`));
      const message = (file: string) => file.slice(file.indexOf("UNH+"), file.indexOf("UNZ+"));
      const invoice = await text("inv-2030-0201");
      const note = change(message(await text("cn-2030-0201")))
        .replace("UNH+1+", "UNH+2+")
        .replace(/(UNT\+\d+\+)1'/, "$12'");
      const end = invoice.indexOf("UNZ+");
      const trailer = invoice.slice(end).replace("UNZ+1+", "UNZ+2+");
      return new TextEncoder().encode(invoice.slice(0, end) + note + trailer);
    }

    it("writes one file per invoice, each archived before the next invoice is read", async () => {
      flow = await invoiceFlow();
      const id = await receiveBytes(await twoInvoices());
      const events: string[] = [];
      const { put, get } = archive;
      archive.put = async (bytes) => {
        const text = new TextDecoder().decode(bytes.subarray(0, 200));
        if (text.startsWith("<?xml"))
          events.push(text.includes("<CreditNote") ? "note" : "invoice");
        return put.call(archive, bytes);
      };
      archive.get = async (sha256) => {
        const bytes = await get.call(archive, sha256);
        if (events.length > 0) events.push("read");
        return bytes;
      };
      await work();
      expect(events.slice(0, 3)).toEqual(["invoice", "read", "note"]);
      expect((await deliveries()).map((delivery) => delivery.payload["fileName"])).toEqual([
        `invoice-1-${id}.xml`,
        `invoice-2-${id}.xml`,
      ]);
    });

    it("sends none of them when one cannot be written, and says which", async () => {
      flow = await invoiceFlow();
      const id = await receiveBytes(
        // A buyer the format does not know by name, in a credit note that is right otherwise:
        // amounts that do not add up never come this far (#815).
        await twoInvoices((note) => note.replace("NAD+BY+9520000000011", "NAD+BY+9520000000042")),
      );
      await work();
      expect(await deliveries()).toEqual([]);
      // Nor is the first one left in the archive, where no row would name it for its removal.
      const texts = [...archive.objects.values()].map((file) => new TextDecoder().decode(file));
      expect(texts.filter((text) => text.startsWith("<?xml"))).toEqual([]);
      const last = store.transitions.get(id)?.at(-1);
      expect(last?.error).toMatchObject({ code: "EINVOICE_NOT_WRITTEN" });
      expect(last?.error?.message).toContain("MISSING_NAME at documents[1].parties.buyer.name");
      expect(last?.error?.message).not.toContain("documents[0]");
      expect((await store.get(db, id))?.outputs).toBeUndefined();
    });

    it("sends nothing when a datum the checks ask for is missing, and lists those by code and place", async () => {
      flow = await invoiceFlow({ deliveredToBuyer: true });
      const id = await receive(`${folder}fixtures/inv-2030-0201.edi`);
      const outcomes = await work();
      expect(outcomes.map((outcome) => outcome.result)).toEqual(["done", "done", "done"]);
      const last = store.transitions.get(id)?.at(-1);
      expect(`${last?.from}>${last?.to}`).toBe("mapped>failed");
      expect(last?.error).toMatchObject({ code: "EINVOICE_NOT_WRITTEN", issueCount: 9 });
      const message = last?.error?.message ?? "";
      expect(message).toMatch(
        /^The electronic invoice is not written and nothing is sent\. 9 problems: /,
      );
      for (const problem of [
        "MISSING_NAME at parties.supplier.name",
        "MISSING_COUNTRY at parties.buyer.address.country",
        "MISSING_SIREN at parties.supplier.identifiers",
        "MISSING_ADDRESS at parties.buyer.address",
        "MISSING_OPERATION_CATEGORY at operationCategory",
        "MISSING_DELIVERY_ADDRESS at parties.shipTo.address",
      ]) {
        expect(message).toContain(problem);
      }
      expect(message.length).toBeLessThanOrEqual(2000);
      expect(await deliveries()).toEqual([]);
      const letters = await db.query(`SELECT 1 FROM pgmq.q_${MESSAGES_QUEUE}_dlq`);
      expect(letters.rows).toEqual([]);
    });
  });

  it("retries when the translator does not answer, and goes on once it does", async () => {
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const local = new LocalTranslator(archive);
    let down = true;
    const flaky: Translator = {
      runMapping: async (mapping, input) => {
        if (down) throw new Error("503 Service Unavailable");
        return local.runMapping(mapping, input);
      },
    };
    const first = await work(flaky);
    expect(first.map((outcome) => outcome.result)).toEqual(["done", "retry"]);
    expect(store.messages.get(id)?.state).toBe("validated");
    down = false;
    await db.query(`UPDATE pgmq.q_${MESSAGES_QUEUE} SET vt = clock_timestamp()`);
    const second = await work(flaky);
    expect(second.map((outcome) => outcome.result)).toEqual(["done", "done"]);
    expect(await deliveries()).toHaveLength(1);
  });

  it("dead-letters a job for a message it does not know, without touching anything", async () => {
    await sendJob(db as unknown as SqlClient, pipelineJobs, MESSAGES_QUEUE, {
      type: "message.parse",
      version: 1,
      messageId: randomUUID(),
      environment: "test",
      enqueuedAt: new Date().toISOString(),
      payload: { fileSha256: "0".repeat(64) },
    });
    const outcomes = await work();
    expect(outcomes).toMatchObject([
      { result: "dead", error: expect.stringContaining("is not known") },
    ]);
  });

  it("dead-letters jobs that break their schema, sent around the queue's checks, and goes on (#401)", async () => {
    const forged = (job: Record<string, unknown>) =>
      db.query("SELECT pgmq.send($1, $2::jsonb)", [MESSAGES_QUEUE, JSON.stringify(job)]);
    const id = randomUUID();
    store.add({
      id,
      environment: "test",
      flowId: flow.id,
      state: "received",
      fileSha256: "0".repeat(64),
    });
    const envelope = { version: 1, environment: "test", enqueuedAt: new Date().toISOString() };
    await forged({
      ...envelope,
      type: "message.parse",
      messageId: id,
      payload: { fileSha256: "../../etc/passwd" },
    });
    await forged({ ...envelope, type: "message.erase", messageId: id, payload: {} });
    await forged({
      ...envelope,
      type: "message.parse",
      messageId: "order-4711",
      payload: { fileSha256: "0".repeat(64) },
    });
    await forged({ type: "message.parse" });
    const valid = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const outcomes = await work();
    expect(outcomes.slice(0, 4)).toMatchObject([
      {
        result: "dead",
        error: expect.stringMatching(
          /^InvalidJobError: the payload of message\.parse version 1 is not valid: \/fileSha256 must match pattern/,
        ),
      },
      { result: "dead", error: "InvalidJobError: job type message.erase version 1 is not known" },
      {
        result: "dead",
        error: expect.stringMatching(
          /^InvalidJobError: the job envelope is not valid: \/messageId must match format "uuid"/,
        ),
      },
      {
        result: "dead",
        error: expect.stringMatching(
          /^InvalidJobError: the job envelope is not valid: \/ must have required property/,
        ),
      },
    ]);
    // Nothing was done for the forged jobs; the valid one went through.
    expect(store.messages.get(id)?.state).toBe("received");
    expect(outcomes.slice(4).every((outcome) => outcome.result === "done")).toBe(true);
    expect(store.messages.get(valid)?.state).not.toBe("received");
  });

  describe("with the steps chained in one job (the default)", () => {
    it("takes the ORDERS to the same delivery, with the same transitions, in one job and no other job sent", async () => {
      const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
      const translator = new LocalTranslator(archive);
      const outcomes = await work(translator, new MemoryFlows([flow]), true);
      expect(outcomes.map((outcome) => outcome.result)).toEqual(["done"]);
      expect(translator.calls).toBe(1);
      const [delivery, ...more] = await deliveries();
      expect(more).toEqual([]);
      expect(delivery).toMatchObject({
        type: "transport.deliver",
        payload: { endpoint: "erp-orders", fileName: `orders-${id}.csv` },
      });
      const csv = await archive.get((delivery as Job).payload["archiveSha256"] as string);
      expect(Buffer.from(csv)).toEqual(
        await read("examples/flows/orders-to-csv/fixtures/po-0100.orders.csv"),
      );
      expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual([
        "received>parsed",
        "parsed>validated",
        "validated>mapped",
      ]);
      const left = await db.query(`SELECT count(*)::int AS n FROM pgmq.q_${MESSAGES_QUEUE}`);
      expect(left.rows).toEqual([{ n: 0 }]);
    });

    it("does nothing more when the job is delivered again after its commit", async () => {
      const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
      await work(undefined, undefined, true);
      const translator = new LocalTranslator(archive);
      await sendJob(db, pipelineJobs, MESSAGES_QUEUE, {
        type: "message.parse",
        version: 1,
        messageId: id,
        environment: "test",
        enqueuedAt: new Date().toISOString(),
        payload: { fileSha256: store.messages.get(id)?.fileSha256 as string },
      });
      expect((await work(translator, undefined, true)).map((o) => o.result)).toEqual(["done"]);
      expect(translator.calls).toBe(0);
      expect(await deliveries()).toHaveLength(1);
      expect(store.transitions.get(id)).toHaveLength(3);
    });

    it("sends the next step as a job of its own when it fails, keeping what the step before did", async () => {
      const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
      const local = new LocalTranslator(archive);
      let down = true;
      const flaky: Translator = {
        runMapping: async (mapping, input) => {
          if (down) throw new Error("503 Service Unavailable");
          return local.runMapping(mapping, input);
        },
      };
      const first = await work(flaky, new MemoryFlows([flow]), true);
      // parse (and validation) done; map failed inside it, so it was sent as a job and retried.
      expect(first.map((outcome) => outcome.result)).toEqual(["done", "retry"]);
      expect(store.messages.get(id)?.state).toBe("validated");
      down = false;
      await db.query(`UPDATE pgmq.q_${MESSAGES_QUEUE} SET vt = clock_timestamp()`);
      expect((await work(flaky, new MemoryFlows([flow]), true)).map((o) => o.result)).toEqual([
        "done",
      ]);
      expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual([
        "received>parsed",
        "parsed>validated",
        "validated>mapped",
      ]);
      expect(await deliveries()).toHaveLength(1);
    });

    it("undoes a step whose next one fails, then cannot be sent: no message is left without a job", async () => {
      // The moves as the database keeps them: undone with the savepoint of their step.
      await db.query("CREATE TABLE moves (id serial, message text, state text)");
      const record = store.record.bind(store);
      store.record = async (client, id, transition) => {
        const sql = client as SqlClient;
        const { rows } = await sql.query<{ state: string }>(
          "SELECT state FROM moves WHERE message = $1 ORDER BY id DESC LIMIT 1",
          [id],
        );
        // What the memory store holds is not undone: put back to what the database says.
        const message = store.messages.get(id);
        const state = (rows[0]?.state ?? "received") as "received";
        if (message !== undefined) store.messages.set(id, { ...message, state });
        if (!(await record(client, id, transition))) return false;
        await sql.query("INSERT INTO moves (message, state) VALUES ($1, $2)", [id, transition.to]);
        return true;
      };
      const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");

      // The render step fails when it reads its flow, then PostgreSQL refuses its job, once each.
      let reads = 0;
      const flows: Flows = {
        get: async () => {
          if (++reads === 3) throw new Error("the flow cannot be read");
          return flow;
        },
      };
      let refused = false;
      const client: SqlClient = {
        query: (text, values) => {
          if (!refused && text.includes("pgmq.send") && String(values?.[1]).includes("render")) {
            refused = true;
            return db.query("SELECT 1/0") as never;
          }
          return db.query(text, values) as never;
        },
      };
      const handler = createPipeline({
        store,
        archive,
        translator: new LocalTranslator(archive),
        flows,
      });
      await processJobs(client, pipelineJobs, MESSAGES_QUEUE, handler);
      expect(refused).toBe(true);

      // The map step is undone with the step it led to, and its job is the one that is sent.
      const moves = await db.query<{ state: string }>("SELECT state FROM moves ORDER BY id");
      expect(moves.rows.map((row) => row.state)).toEqual(["parsed", "validated"]);
      const jobs = await db.query<{ type: string }>(
        `SELECT message->>'type' AS type FROM pgmq.q_${MESSAGES_QUEUE}`,
      );
      expect(jobs.rows).toEqual([{ type: "message.map" }]);

      // And it goes on from there, to one delivery.
      const message = store.messages.get(id);
      if (message !== undefined) store.messages.set(id, { ...message, state: "validated" });
      await work(undefined, undefined, true);
      expect(store.messages.get(id)?.state).toBe("mapped");
      expect(await deliveries()).toHaveLength(1);
    });

    it("still fails a message the mapping cannot map at validated, with its error", async () => {
      flow = await ordersFlow([
        {
          name: "refuses everything",
          version: 3,
          fields: { orderNumber: { expression: '$error("this order cannot be mapped")' } },
        } as unknown as InboundFlow["mappings"][number],
      ]);
      const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
      await work(undefined, new MemoryFlows([flow]), true);
      expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual([
        "received>parsed",
        "parsed>validated",
        "validated>failed",
      ]);
      expect(await deliveries()).toEqual([]);
    });
  });
});

describe("the flow of a message, as the api stores it (#452)", () => {
  /** The translator, telling which mapping versions it ran. */
  class Recording extends LocalTranslator {
    readonly ran: string[] = [];
    override runMapping(mapping: Mapping, inputSha256: string): Promise<string> {
      const { versionId, name, version } = mapping as Mapping & {
        versionId?: string;
        name: string;
        version: number;
      };
      this.ran.push(versionId ?? `${name}@${version}`);
      return super.runMapping(mapping, inputSha256);
    }
  }

  it("fails a message whose flow does not exist with FLOW_NOT_CONFIGURED, instead of a dead letter", async () => {
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const outcomes = await work(undefined, new MemoryFlows([]));
    expect(outcomes.map((outcome) => outcome.result)).toEqual(["done"]);
    expect(store.messages.get(id)).toMatchObject({
      state: "failed",
    });
    const [transition] = store.transitions.get(id) ?? [];
    expect(transition).toMatchObject({
      from: "received",
      to: "failed",
      error: { code: "FLOW_NOT_CONFIGURED", message: "Flow orders-to-csv does not exist." },
    });
    expect(await deliveries()).toEqual([]);
  });

  it("fails it from the step it is at when the flow can no longer run, and retries nothing", async () => {
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    let calls = 0;
    const flows = {
      async get(): Promise<Flow | undefined> {
        calls++;
        if (calls > 1) throw new FlowNotConfigured("Flow orders-to-csv: it has no ERP format.");
        return flow;
      },
    };
    const outcomes = await work(undefined, flows);
    expect(outcomes.map((outcome) => outcome.result)).toEqual(["done", "done"]);
    expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual([
      "received>parsed",
      "parsed>validated",
      "validated>failed",
    ]);
    expect(store.messages.get(id)?.state).toBe("failed");
    expect(store.transitions.get(id)?.at(-1)?.error).toEqual({
      code: "FLOW_NOT_CONFIGURED",
      message: "Flow orders-to-csv: it has no ERP format.",
    });
  });

  it("retries a step when the flow cannot be read, without failing the message", async () => {
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const flows = {
      async get(): Promise<Flow | undefined> {
        throw new Error("the connection was lost");
      },
    };
    const outcomes = await work(undefined, flows);
    expect(outcomes.map((outcome) => outcome.result)).toEqual(["retry"]);
    expect(store.messages.get(id)?.state).toBe("received");
  });

  it("records the ids of the mapping versions that mapped the message, on its history and its output", async () => {
    const [mapping] = flow.mappings;
    flow = await ordersFlow([{ ...(mapping as InboundFlow["mappings"][number]), versionId: "41" }]);
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const translator = new Recording(archive);
    await work(translator, new MemoryFlows([flow]), true);
    expect(translator.ran).toEqual(["41"]);
    const mapped = store.transitions.get(id)?.find((t) => t.to === "mapped");
    expect(mapped?.configuration).toEqual({
      flowId: "orders-to-csv",
      mappingVersionIds: ["41"],
      engine: MAPPING_ENGINE,
    });
    expect(store.outputVersions.get(id)).toEqual(["41"]);
  });

  it("runs a replay with the mapping versions recorded on it, not those of the flow", async () => {
    const [mapping] = flow.mappings as InboundFlow["mappings"];
    flow = await ordersFlow([{ ...(mapping as InboundFlow["mappings"][number]), versionId: "41" }]);
    const chosen = { ...(mapping as InboundFlow["mappings"][number]), version: 2, versionId: "42" };
    const flows = new MemoryFlows([flow], new Map([["42", chosen]]));
    const asked: (FlowRequest | undefined)[] = [];
    const spy = {
      get: (flowId: string, request?: FlowRequest) => {
        asked.push(request);
        return flows.get(flowId, request);
      },
    };
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const message = store.messages.get(id);
    store.messages.set(id, {
      ...(message as NonNullable<typeof message>),
      mappingVersionIds: ["42"],
    });
    const translator = new Recording(archive);
    await work(translator, spy, true);
    expect(translator.ran).toEqual(["42"]);
    expect(asked.every((request) => request?.mappingVersionIds?.join() === "42")).toBe(true);
    expect(store.transitions.get(id)?.find((t) => t.to === "mapped")?.configuration).toEqual({
      flowId: "orders-to-csv",
      mappingVersionIds: ["42"],
      engine: MAPPING_ENGINE,
    });
    expect(store.outputVersions.get(id)).toEqual(["42"]);
    expect(await deliveries()).toHaveLength(1);
  });

  it("fails a replay whose chosen version does not exist", async () => {
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const message = store.messages.get(id);
    store.messages.set(id, {
      ...(message as NonNullable<typeof message>),
      mappingVersionIds: ["99"],
    });
    await work(undefined, new MemoryFlows([flow]), true);
    expect(store.transitions.get(id)?.at(-1)).toMatchObject({
      to: "failed",
      error: { code: "FLOW_NOT_CONFIGURED", message: "Mapping version 99 does not exist." },
    });
  });
});

describe("an interchange received again (#556)", () => {
  const PO = "examples/flows/orders-to-csv/fixtures/po-0100.edi";
  const text = async () => new TextDecoder().decode(await read(PO));
  const bytes = (value: string) => new TextEncoder().encode(value);
  const states = (id: string) => store.transitions.get(id)?.map((t) => t.to);
  const toErp = async () =>
    (await deliveries()).filter((job) => job.payload["endpoint"] === "erp-orders");

  it("is a duplicate of the first, in a file with other bytes, and is delivered once", async () => {
    const original = await text();
    const first = await receiveBytes(bytes(original));
    // Exported again by the partner: same sender, recipient and reference, another time in UNB.
    const second = await receiveBytes(bytes(original.replace("301015:0830", "301015:0835")));
    await work(undefined, undefined, true);
    expect(states(first)).toEqual(["parsed", "validated", "mapped"]);
    expect(states(second)).toEqual(["duplicate"]);
    expect(store.transitions.get(second)?.[0]?.duplicateOf).toBe(first);
    expect((await toErp()).map((job) => job.messageId)).toEqual([first]);
  });

  it("is processed again when the first file failed: a corrected resend is not a duplicate", async () => {
    const original = await text();
    const wrong = await receiveBytes(bytes(original.replace("DTM+137:", "DTM+:")));
    const corrected = await receiveBytes(bytes(original));
    await work(undefined, undefined, true);
    expect(states(wrong)?.at(-1)).toBe("failed");
    expect(states(corrected)).toEqual(["parsed", "validated", "mapped"]);
  });

  it("keeps the claim of a file whose mapping fails: it is replayed, and a copy is a duplicate", async () => {
    const original = await text();
    const failing: Translator = {
      runMapping: async () => {
        throw new MappingFailed("FIELD_FAILED", "lines", "The expression failed.");
      },
    };
    const first = await receiveBytes(bytes(original));
    await work(failing, undefined, true);
    expect(states(first)?.at(-1)).toBe("failed");
    const copy = await receiveBytes(bytes(original.replace("301015:0830", "301015:0835")));
    await work(undefined, undefined, true);
    expect(states(copy)).toEqual(["duplicate"]);
  });

  it("fails a file that repeats one interchange among new ones, which claims none of them", async () => {
    const original = await text();
    const [una, ...rest] = original.split("\n");
    const body = rest.join("\n");
    const other = body.replaceAll("IC000101", "IC000102");
    await receiveBytes(bytes(original));
    const mixed = await receiveBytes(bytes(`${una}\n${body}${other}`));
    await work(undefined, undefined, true);
    expect(store.transitions.get(mixed)?.map((t) => [t.to, t.error?.code])).toEqual([
      ["failed", "INTERCHANGE_RECEIVED_ALREADY"],
    ]);
    // The new interchange was not claimed: it comes again in a file of its own, and is processed.
    const alone = await receiveBytes(bytes(`${una}\n${other}`));
    await work(undefined, undefined, true);
    expect(states(alone)).toEqual(["parsed", "validated", "mapped"]);
  });

  it("is a duplicate whatever the qualifier the partner's identifier is recorded with (#847)", async () => {
    // Recorded without one, it takes any: no other partner can own the sender (SENDER_AMBIGUOUS).
    store.identifiers.set(DISTRIBUTOR, [{ qualifier: "", value: "9520000000011" }]);
    const original = await text();
    const first = await receiveBytes(bytes(original));
    const again = await receiveBytes(bytes(original.replace("301015:0830", "301015:0835")));
    await work(undefined, undefined, true);
    expect(states(first)).toEqual(["parsed", "validated", "mapped"]);
    expect(states(again)).toEqual(["duplicate"]);
    expect((await toErp()).map((job) => job.messageId)).toEqual([first]);
  });

  it("is refused, and claimed by nothing, when its reference is longer than the syntax allows (#693)", async () => {
    const original = await text();
    const long = "IC0001010000001";
    const numbered = (time: string) =>
      bytes(original.replaceAll("IC000101", long).replace("301015:0830", `301015:${time}`));
    const ids = [await receiveBytes(numbered("0830")), await receiveBytes(numbered("0835"))];
    await work(undefined, undefined, true);
    for (const id of ids) {
      expect(store.transitions.get(id)?.map((t) => [t.to, t.error?.code])).toEqual([
        ["failed", "VALUE_TOO_LONG"],
      ]);
    }
    expect([...store.interchanges.keys()]).toEqual([]);
    expect(await toErp()).toEqual([]);
  });

  it("fails a file that holds the same interchange twice, and claims neither", async () => {
    const original = await text();
    const [una, ...rest] = original.split("\n");
    const body = rest.join("\n");
    const twice = await receiveBytes(bytes(`${una}\n${body}${body}`));
    await work(undefined, undefined, true);
    const [failure] = store.transitions.get(twice) ?? [];
    expect([failure?.to, failure?.error?.code]).toEqual(["failed", "INTERCHANGE_RECEIVED_ALREADY"]);
    expect(failure?.error?.message).toContain("interchange 2 is repeated in the file");
    // It claimed nothing: the interchange comes again alone, and is processed.
    const alone = await receiveBytes(bytes(original));
    await work(undefined, undefined, true);
    expect(states(alone)).toEqual(["parsed", "validated", "mapped"]);
  });

  it("is processed again after a file valid by the partner's rules and not read, which claimed nothing (#711)", async () => {
    const directory = { agency: "UN", version: "D", release: "96A" };
    const hiding = {
      ...(await ordersFlow()),
      overrides: [{ directory, severity: { TOO_MANY_REPETITIONS: "off" as const } }],
    };
    const original = await text();
    const twice = original
      .replace(/(BGM\+[^']*'\s*)/, "$1$1")
      .replace(/UNT\+(\d+)/, (_all, n) => `UNT+${Number(n) + 1}`);
    const refused = await receiveBytes(bytes(twice));
    await work(undefined, new MemoryFlows([hiding]), true);
    expect(store.transitions.get(refused)?.map((t) => [t.to, t.error?.code])).toEqual([
      ["parsed", undefined],
      ["failed", "MESSAGE_NOT_READ"],
    ]);
    expect(store.interchanges.size).toBe(0);
    // The partner sends it again under the same reference, as the directory allows it.
    const corrected = await receiveBytes(bytes(original));
    await work(undefined, new MemoryFlows([hiding]), true);
    expect(states(corrected)).toEqual(["parsed", "validated", "mapped"]);
  });

  it("is processed again after a file refused for its parties, which claimed nothing", async () => {
    flow = {
      ...(await ordersFlow()),
      parties: [{ function: "BY", identifiers: ["9520000000011"] }],
    };
    const original = await text();
    // The same interchange, first with another buyer than the flow expects, then corrected.
    const refused = await receiveBytes(
      bytes(original.replace("NAD+BY+9520000000011", "NAD+BY+9520000000097")),
    );
    const corrected = await receiveBytes(bytes(original));
    await work(undefined, new MemoryFlows([flow]), true);
    expect(store.transitions.get(refused)?.at(-1)?.error?.code).toBe("UNEXPECTED_PARTY");
    expect(states(corrected)).toEqual(["parsed", "validated", "mapped"]);
  });

  it("is processed for a replay, which is a message of its own with the same interchanges", async () => {
    const first = await receive(PO);
    await work(undefined, undefined, true);
    const replay = await receive(PO);
    const message = store.messages.get(replay);
    store.messages.set(replay, { ...(message as NonNullable<typeof message>), replayOf: first });
    await work(undefined, undefined, true);
    expect(states(replay)).toEqual(["parsed", "validated", "mapped"]);
  });
});

describe("the flow's expected parties, inbound", () => {
  it("passes the order of the reference flow, which names the buyer the flow expects", async () => {
    flow = {
      ...(await ordersFlow()),
      parties: [{ function: "BY", identifiers: ["9520000000011"] }],
    };
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    await work(undefined, new MemoryFlows([flow]), true);
    expect(store.messages.get(id)?.state).toBe("mapped");
    expect(await deliveries()).toHaveLength(1);
  });

  it("refuses a message that names another buyer, before mapping it, by position only", async () => {
    flow = {
      ...(await ordersFlow()),
      parties: [{ function: "BY", identifiers: ["9520000000097"], agency: "9" }],
    };
    const id = await receive("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    const translator = new LocalTranslator(archive);
    await work(translator, new MemoryFlows([flow]), true);
    expect(translator.calls).toBe(0);
    expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual([
      "received>parsed",
      "parsed>failed",
    ]);
    const { error } = store.transitions.get(id)?.at(-1) ?? {};
    expect(error).toMatchObject({
      code: "UNEXPECTED_PARTY",
      issueCount: 1,
      issues: [{ code: "UNEXPECTED_PARTY", tag: "NAD", element: 2, component: 1, found: null }],
    });
    // Neither the buyer of the file nor the one expected is quoted.
    expect(JSON.stringify(error)).not.toMatch(/952000000/);
    // The trees of its messages are kept, for the console to show the NAD at fault.
    expect(store.documents.get(id)?.[0]?.edifact).toBeDefined();
    expect(await deliveries()).toEqual([]);
  });
});

describe("a sender that two partners could own", () => {
  const PO = "examples/flows/orders-to-csv/fixtures/po-0100.edi";

  it("is refused, and neither partner is named", async () => {
    // Another partner with the distributor's GLN and no qualifier, which takes any.
    store.identifiers.set("2", [{ qualifier: "", value: "9520000000011" }]);
    const id = await receive(PO);
    await work(undefined, undefined, true);
    const [failure] = store.transitions.get(id) ?? [];
    expect([failure?.to, failure?.error?.code]).toEqual(["failed", "SENDER_AMBIGUOUS"]);
    expect(failure?.error?.message).not.toMatch(/9520000000011/);
    expect(await deliveries()).toEqual([]);
  });

  it("is taken when one partner only could own it, with a qualifier or without", async () => {
    store.identifiers.set(DISTRIBUTOR, [{ qualifier: "", value: "9520000000011" }]);
    const id = await receive(PO);
    await work(undefined, undefined, true);
    expect(store.transitions.get(id)?.map((t) => t.to)).toEqual(["parsed", "validated", "mapped"]);
  });
});
