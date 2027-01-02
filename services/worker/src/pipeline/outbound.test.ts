import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat, loadFormat, readFiles, renderFiles } from "@libredi/erp-formats";
import { createQueue, type Job, type Outcome, processJobs, sendJob } from "@libredi/queue";
import { databaseWithPgmq } from "@libredi/queue/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  createPipeline,
  DELIVER_QUEUE,
  LocalTranslator,
  MESSAGES_QUEUE,
  MemoryArchive,
  MemoryFlows,
  MemoryMessageStore,
  MemoryReferences,
  type OutboundFlow,
  pipelineJobs,
} from "./index.ts";

/*
 * The outbound pipeline end to end on the outbound reference flows: the ERP file of each fixture,
 * CSV or XML, becomes one interchange that is, byte for byte, the fixture's EDIFACT.
 */

const repo = new URL("../../../../", import.meta.url);
const read = (path: string) => readFile(new URL(path, repo));
const yaml = async (path: string) =>
  parse(new TextDecoder().decode(await read(path))) as Record<string, unknown>;

/** A reference flow as the worker sees it, read from examples/flows/<name>. */
async function referenceFlow(
  name: string,
  type: string,
): Promise<OutboundFlow & { fixture: Record<string, unknown> }> {
  const folder = `examples/flows/${name}/`;
  const settings = await yaml(`${folder}flow.yaml`);
  const mappings = await Promise.all(
    (settings["mappings"] as string[]).map(
      async (file) =>
        (await yaml(`${folder}${file}`)) as unknown as OutboundFlow["mappings"][number],
    ),
  );
  // As the flow loader of the CLI reads it: the line break is named in the file.
  const { lineBreak, ...envelope } = settings["envelope"] as Record<string, unknown>;
  const breaks: Record<string, string> = { none: "", lf: "\n", crlf: "\r\n" };
  return {
    direction: "outbound",
    id: name,
    message: {
      type,
      version: "D",
      release: "96A",
      agency: "UN",
      ...(settings["message"] as { associationCode: string }),
    },
    registries: corpusRegistries,
    mappings,
    format: loadFormat(await yaml(`${folder}${settings["format"] as string}`)),
    envelope: {
      ...envelope,
      ...(lineBreak === undefined ? {} : { lineBreak: breaks[lineBreak as string] }),
    } as unknown as OutboundFlow["envelope"],
    endpoint: "distributor-sftp",
    fixture: (settings["fixtures"] as Record<string, unknown>[])[0] as Record<string, unknown>,
  };
}

let db: PGlite;
let archive: MemoryArchive;
let store: MemoryMessageStore;

beforeEach(async () => {
  db = await databaseWithPgmq();
  await createQueue(db, MESSAGES_QUEUE);
  await createQueue(db, DELIVER_QUEUE);
  archive = new MemoryArchive();
  store = new MemoryMessageStore();
}, 20_000);
afterEach(() => db.close());

async function run(
  flow: OutboundFlow,
  references: MemoryReferences,
  at: Date,
  input: Uint8Array,
  fileName?: string,
  environment: "test" | "production" = "production",
) {
  const id = randomUUID();
  const fileSha256 = await archive.put(input);
  store.add({
    id,
    environment,
    flowId: flow.id,
    state: "received",
    fileSha256,
    ...(fileName === undefined ? {} : { fileName }),
  });
  await sendJob(db, pipelineJobs, MESSAGES_QUEUE, {
    type: "message.parse",
    version: 1,
    messageId: id,
    environment,
    enqueuedAt: new Date().toISOString(),
    payload: { fileSha256 },
  });
  const handler = createPipeline({
    store,
    archive,
    translator: new LocalTranslator(archive),
    flows: new MemoryFlows([flow]),
    references,
    now: () => at,
    chainSteps: false, // one job per step, as these tests count them
  });
  const outcomes: Outcome[] = [];
  for (let round = 0; round < 10; round++) {
    const batch = await processJobs(db, pipelineJobs, MESSAGES_QUEUE, handler, { batch: 5 });
    if (batch.length === 0) break;
    outcomes.push(...batch);
  }
  return { id, outcomes };
}

const deliveries = async () =>
  (
    await db.query<{ message: Job }>(`SELECT message FROM pgmq.q_${DELIVER_QUEUE} ORDER BY msg_id`)
  ).rows.map((row) => row.message);

describe("the outbound pipeline of the worker", () => {
  it.each([
    ["csv-to-ordrsp", "ORDRSP"],
    ["csv-to-desadv", "DESADV"],
    ["csv-to-invoic", "INVOIC"],
    ["csv-to-recadv", "RECADV"],
    ["csv-to-ordchg", "ORDCHG"],
    ["csv-to-pricat", "PRICAT"],
    ["csv-to-invrpt", "INVRPT"],
    ["csv-to-slsrpt", "SLSRPT"],
    ["csv-to-remadv", "REMADV"],
    ["csv-to-partin", "PARTIN"],
    ["csv-to-iftmin", "IFTMIN"],
    ["xml-to-desadv", "DESADV"],
  ])(
    "writes the EDIFACT of the reference flow %s, byte for byte, numbered and handed to the connectors",
    async (name, type) => {
      const flow = await referenceFlow(name, type);
      const { fixture } = flow;
      const reference = fixture["reference"] as string;
      const references = new MemoryReferences({
        prefix: "IC",
        width: 6,
        first: Number(reference.slice(2)),
      });
      const [fileName, path] = Object.entries(fixture["input"] as Record<string, string>)[0] as [
        string,
        string,
      ];
      const { id, outcomes } = await run(
        flow,
        references,
        new Date(`${fixture["preparedAt"] as string}Z`),
        new Uint8Array(await read(`examples/flows/${name}/${path}`)),
        fileName,
      );
      expect(outcomes.map((outcome) => outcome.result)).toEqual(["done", "done", "done"]);
      const [delivery, ...more] = await deliveries();
      expect(more).toEqual([]);
      expect(delivery).toMatchObject({
        type: "transport.deliver",
        messageId: id,
        payload: {
          endpoint: "distributor-sftp",
          fileName: `${reference}.edi`,
          contentType: "application/EDIFACT",
        },
      });
      const edifact = await archive.get((delivery as Job).payload["archiveSha256"] as string);
      expect(Buffer.from(edifact)).toEqual(
        await read(`examples/flows/${name}/${fixture["expected"] as string}`),
      );
      expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual([
        "received>parsed",
        "parsed>validated",
        "validated>mapped",
      ]);
    },
  );

  it("records the canonical documents at validated and the EDIFACT trees at mapped", async () => {
    const flow = await referenceFlow("csv-to-ordrsp", "ORDRSP");
    const references = new MemoryReferences({ first: 900 });
    const input = new Uint8Array(await read("examples/flows/csv-to-ordrsp/fixtures/ors-1000.csv"));
    const { id } = await run(
      flow,
      references,
      new Date("2030-10-16T09:00Z"),
      input,
      "order-confirmation.csv",
    );
    const documents = store.documents.get(id) ?? [];
    expect(documents.length).toBeGreaterThan(0);
    for (const document of documents) {
      expect(document.canonical).toMatch(/^[0-9a-f]{64}$/);
      expect(document.edifact).toMatch(/^[0-9a-f]{64}$/);
      expect(document.sizes["canonical"]).toBe(
        (await archive.get(document.canonical as string)).length,
      );
      expect(document.sizes["edifact"]).toBe(
        (await archive.get(document.edifact as string)).length,
      );
      JSON.parse(new TextDecoder().decode(await archive.get(document.edifact as string)));
    }
  });

  it("numbers the interchanges one after the other, and spends no number on a job delivered again", async () => {
    const flow = await referenceFlow("csv-to-ordrsp", "ORDRSP");
    const references = new MemoryReferences({ first: 900 });
    const input = new Uint8Array(await read("examples/flows/csv-to-ordrsp/fixtures/ors-1000.csv"));
    const at = new Date("2030-10-16T09:00Z");
    const first = await run(flow, references, at, input, "order-confirmation.csv");
    await run(flow, references, at, input, "order-confirmation.csv");
    // The render job of the first message once more, as after a lease that ended after its commit.
    await sendJob(db, pipelineJobs, MESSAGES_QUEUE, {
      type: "message.render",
      version: 1,
      messageId: first.id,
      environment: "production",
      enqueuedAt: new Date().toISOString(),
      payload: { outputs: [store.messages.get(first.id)?.fileSha256 as string] },
    });
    await run(flow, references, at, input, "order-confirmation.csv");
    expect((await deliveries()).map((job) => job.payload["fileName"])).toEqual([
      "IC000900.edi",
      "IC000901.edi",
      "IC000902.edi",
    ]);
  });

  it("reads the ERP file of a one-file format whatever the name it was received under", async () => {
    const flow = await referenceFlow("csv-to-ordrsp", "ORDRSP");
    await run(
      flow,
      new MemoryReferences({ first: 900 }),
      new Date("2030-10-16T09:00Z"),
      new Uint8Array(await read("examples/flows/csv-to-ordrsp/fixtures/ors-1000.csv")),
      "erp-export-2030-10-16.csv",
    );
    expect((await deliveries()).map((job) => job.payload["fileName"])).toEqual(["IC000900.edi"]);
  });

  it("fails an ERP file that cannot be read, at received", async () => {
    const flow = await referenceFlow("csv-to-ordrsp", "ORDRSP");
    const { id } = await run(
      flow,
      new MemoryReferences(),
      new Date(),
      new TextEncoder().encode("not;the;columns;of;the;format\n"),
      "order-confirmation.csv",
    );
    const [transition] = store.transitions.get(id) ?? [];
    expect(`${transition?.from}>${transition?.to}`).toBe("received>failed");
    expect(transition?.error?.code).toBe("ERP_FILE_INVALID");
    expect(await deliveries()).toEqual([]);
  });

  it("fails an XML file that cannot be read, at received, with its name and where", async () => {
    const flow = await referenceFlow("xml-to-desadv", "DESADV");
    const { id } = await run(
      flow,
      new MemoryReferences(),
      new Date(),
      // Cut before its end, as a file taken while the ERP still writes it.
      (await read("examples/flows/xml-to-desadv/fixtures/des-0100.xml")).subarray(0, 900),
      "erp-export-2030-10-20.xml",
    );
    const [transition] = store.transitions.get(id) ?? [];
    expect(`${transition?.from}>${transition?.to}`).toBe("received>failed");
    expect(transition?.error?.code).toBe("ERP_FILE_INVALID");
    expect(transition?.error?.message).toMatch(
      /^The ERP file cannot be read: file erp-export-2030-10-20\.xml, line 25, /,
    );
    expect(await deliveries()).toEqual([]);
  });

  it("fails at once an XML file that declares entities, received without a name", async () => {
    const flow = await referenceFlow("xml-to-desadv", "DESADV");
    const { id, outcomes } = await run(
      flow,
      new MemoryReferences(),
      new Date(),
      new TextEncoder().encode('<!DOCTYPE Export [<!ENTITY a "b">]><Export>&a;</Export>'),
    );
    expect(outcomes.map((outcome) => outcome.result)).toEqual(["done"]);
    expect(store.transitions.get(id)?.at(-1)).toMatchObject({
      from: "received",
      to: "failed",
      error: {
        code: "ERP_FILE_INVALID",
        message: expect.stringMatching(/^The ERP file cannot be read: file file, line 1, /),
      },
    });
  });

  it("writes the same EDIFACT from the same despatches in JSON Lines", async () => {
    const flow = await referenceFlow("xml-to-desadv", "DESADV");
    const folder = "examples/flows/xml-to-desadv/";
    const format = loadFormat({
      formatVersion: 1,
      format: "json",
      name: "ERP despatches, JSON Lines",
      layout: "lines",
      fields: [
        "number",
        "shippedOn",
        "expectedOn",
        "orderNumber",
        "supplierGln",
        "customerGln",
        "deliverToGln",
      ].map((name) => ({ path: name, field: name })),
      records: [
        {
          path: "lines",
          source: "lines",
          fields: [
            { path: "line", field: "line", type: "integer" },
            { path: "gtin", field: "gtin" },
            { path: "quantity", field: "quantity", type: "decimal" },
            { path: "unit", field: "unit" },
          ],
        },
        {
          path: "pallets",
          source: "pallets",
          fields: [{ path: "sscc", field: "sscc" }],
          records: [
            {
              path: "contents",
              source: "contents",
              fields: [
                { path: "line", field: "line", type: "integer" },
                { path: "quantity", field: "quantity", type: "decimal" },
                { path: "unit", field: "unit" },
                { path: "batch", field: "batch" },
              ],
            },
          ],
        },
      ],
    });
    const despatches = readFiles(flow.format, {
      "des-0100.xml": new Uint8Array(await read(`${folder}fixtures/des-0100.xml`)),
    });
    const [file] = renderFiles(format, despatches, "despatches.jsonl");
    await run(
      { ...flow, format },
      new MemoryReferences({ prefix: "IC", width: 6, first: 910 }),
      new Date("2030-10-20T08:30Z"),
      file?.bytes as Uint8Array,
      "despatches-of-today.jsonl",
    );
    const [delivery] = await deliveries();
    expect(
      Buffer.from(await archive.get((delivery as Job).payload["archiveSha256"] as string)),
    ).toEqual(await read(`${folder}fixtures/des-0100.edi`));
  });

  it("fails a file whose canonical document is not valid, and says which document it is (#638)", async () => {
    const flow = await referenceFlow("csv-to-invoic", "INVOIC");
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      await read("examples/flows/csv-to-invoic/fixtures/inv-2030-0101.csv"),
    );
    // The date of the second document of the file, as another ERP writes it.
    const changed = text.replace("CN-2030-0101;2030-10-30;", "CN-2030-0101;30/10/2030;");
    expect(changed).not.toBe(text);
    const references = new MemoryReferences({ first: 1 });
    const input = new TextEncoder().encode(changed);
    const { id } = await run(flow, references, new Date(), input, "customer-invoices.csv");
    expect(store.transitions.get(id)?.at(-1)).toMatchObject({
      from: "validated",
      to: "failed",
      error: {
        code: "CANONICAL_INVALID",
        message: expect.stringMatching(
          /^The mapping ".+" failed \(document 2 of 2\) in issueDate: it is "30\/10\/2030", and must be a date written YYYY-MM-DD.* \(contracts\/canonical\/v1\/invoice\.schema\.json, rule anyOf\)$/,
        ),
      },
    });
    expect(await deliveries()).toEqual([]);
  });

  describe("without an ERP mapping, the file holds the canonical document itself (#638)", () => {
    const columns = [
      { name: "NUMBER", documentField: "documentNumber" },
      { name: "DATE", documentField: "issueDate" },
      { name: "STATUS", documentField: "responseStatus" },
      { name: "BUYER", documentField: "parties.buyer.gln" },
      { name: "SUPPLIER", documentField: "parties.supplier.gln" },
      { name: "LINE", field: "lineNumber", type: "integer" },
      { name: "GTIN", field: "product.gtin" },
      { name: "LINE_STATUS", field: "status" },
    ];
    const canonicalFlow = async (): Promise<OutboundFlow> => {
      const flow = await referenceFlow("csv-to-ordrsp", "ORDRSP");
      const records = [{ name: "line", source: "lines", columns }];
      return {
        ...flow,
        mappings: flow.mappings.slice(-1),
        format: loadCsvFormat({
          formatVersion: 1,
          format: "csv",
          separator: ";",
          lineEnding: "lf",
          files: [{ name: "confirmations.csv", header: true, records }],
        }) as OutboundFlow["format"],
      };
    };
    const file = (status: string) =>
      new TextEncoder().encode(`NUMBER;DATE;STATUS;BUYER;SUPPLIER;LINE;GTIN;LINE_STATUS
ORS-1;2030-10-16;accepted;9520000000011;9520000000035;1;9520000010010;${status}
`);
    const send = async (status: string) => {
      const references = new MemoryReferences({ first: 1 });
      return run(await canonicalFlow(), references, new Date(), file(status), "confirmations.csv");
    };

    it("goes out, its type and version named as its mapping names them", async () => {
      const { id } = await send("accepted");
      expect(store.messages.get(id)?.state).toBe("mapped");
      expect(await deliveries()).toHaveLength(1);
      const sha256 = store.documents.get(id)?.[0]?.canonical as string;
      const document = JSON.parse(new TextDecoder().decode(await archive.get(sha256)));
      expect(document).toMatchObject({ documentType: "orderResponse", schemaVersion: 1 });
    });

    it("fails where it breaks the schema, with the document recorded for the console", async () => {
      const { id, outcomes } = await send("refused");
      expect(outcomes.map((outcome) => outcome.result)).toEqual(["done"]);
      expect(store.transitions.get(id)?.at(-1)).toMatchObject({
        from: "parsed",
        to: "failed",
        error: {
          code: "CANONICAL_INVALID",
          message:
            'The ERP file does not give a valid canonical document in lines[0].status: it is "refused", and must be one of "accepted", "changed", "rejected" (contracts/canonical/v1/order-response.schema.json, rule enum)',
        },
      });
      expect(store.documents.get(id)?.[0]?.canonical).toMatch(/^[0-9a-f]{64}$/);
      expect(await deliveries()).toEqual([]);
    });
  });

  it("fails, before it leaves, an interchange that the registries refuse, and spends no number on it", async () => {
    const flow = await referenceFlow("csv-to-ordrsp", "ORDRSP");
    // A partner mapping that leaves out the mandatory BGM.
    const partner = flow.mappings.at(-1) as OutboundFlow["mappings"][number];
    const fields = { ...(partner.fields as Record<string, unknown>) };
    delete fields["BGM"];
    const broken = {
      ...flow,
      mappings: [...flow.mappings.slice(0, -1), { ...partner, fields }],
    } as OutboundFlow;
    const references = new MemoryReferences({ first: 1 });
    const { id } = await run(
      broken,
      references,
      new Date(),
      new Uint8Array(await read("examples/flows/csv-to-ordrsp/fixtures/ors-1000.csv")),
      "order-confirmation.csv",
    );
    const last = store.transitions.get(id)?.at(-1);
    expect(`${last?.from}>${last?.to}`).toBe("mapped>failed");
    expect(last?.error?.message).toMatch(
      /^The EDIFACT file built is not valid|^The mapping gives what cannot be an EDIFACT message/,
    );
    expect(await deliveries()).toEqual([]);
    // The next interchange that leaves gets the first number: no gap at the partner.
    await run(
      flow,
      references,
      new Date(),
      new Uint8Array(await read("examples/flows/csv-to-ordrsp/fixtures/ors-1000.csv")),
      "order-confirmation.csv",
    );
    expect((await deliveries()).map((job) => job.payload["fileName"])).toEqual(["IC000001.edi"]);
  });
});

describe("the test indicator of what leaves (UNB 0035, #604)", () => {
  const at = new Date("2030-10-20T08:30:00Z");
  const unbOf = async (job: Job | undefined) =>
    new TextDecoder()
      .decode(await archive.get(job?.payload["archiveSha256"] as string))
      .split("\n")
      .find((line) => line.startsWith("UNB"));
  const despatch = async () =>
    new Uint8Array(await read("examples/flows/csv-to-desadv/fixtures/des-0001.csv"));
  const references = () => new MemoryReferences({ first: 901 });

  it("marks every interchange of the test environment, which its flow does not say", async () => {
    const flow = await referenceFlow("csv-to-desadv", "DESADV");
    await run(flow, references(), at, await despatch(), "despatch.csv", "test");
    const [job] = await deliveries();
    expect(await unbOf(job)).toMatch(/\+IC000901\+\+\+\+\+\+1'$/);
  });

  it("marks none of production, whatever the flow's envelope says", async () => {
    const flow = await referenceFlow("csv-to-desadv", "DESADV");
    const marked = { ...flow, envelope: { ...flow.envelope, test: true } };
    await run(marked, references(), at, await despatch(), "despatch.csv", "production");
    const [job] = await deliveries();
    expect(await unbOf(job)).toMatch(/\+IC000901'$/);
  });
});

describe("the names of what leaves (#608)", () => {
  const at = new Date("2030-10-20T08:30:00Z");
  const names = async () => (await deliveries()).map((job) => job.payload["fileName"]);
  const despatch = async () =>
    new Uint8Array(await read("examples/flows/csv-to-desadv/fixtures/des-0001.csv"));

  it("gives two partners that share a folder two names for one number", async () => {
    const flow = await referenceFlow("csv-to-desadv", "DESADV");
    const ids: string[] = [];
    for (const partner of ["one", "two"]) {
      const shared = { ...flow, id: partner, endpoint: "van-sftp", fileNames: "per-message" };
      const references = new MemoryReferences({ prefix: "", width: 0 });
      const { id } = await run(
        shared as OutboundFlow,
        references,
        at,
        await despatch(),
        "despatch.csv",
      );
      ids.push(id);
    }
    expect(await names()).toEqual(ids.map((id) => `1-${id}.edi`));
  });

  it("names a test and a production interchange of the same number differently", async () => {
    const flow = await referenceFlow("csv-to-desadv", "DESADV");
    for (const environment of ["test", "production"] as const) {
      const references = new MemoryReferences({ first: 901 });
      await run(flow, references, at, await despatch(), "despatch.csv", environment);
    }
    expect(await names()).toEqual(["IC000901.test.edi", "IC000901.edi"]);
  });
});

describe("the partner's rules, outbound (#711)", () => {
  it("refuses, before it leaves, an interchange the partner would refuse", async () => {
    const flow = await referenceFlow("csv-to-desadv", "DESADV");
    const input = new Uint8Array(await read("examples/flows/csv-to-desadv/fixtures/des-0001.csv"));
    const directory = { agency: "UN", version: "D", release: "96A" };
    const strict = {
      ...flow,
      overrides: [{ directory, dataElements: { "1004": { maxLength: 4 } } }],
    };
    const references = new MemoryReferences({ first: 901 });
    const { id } = await run(strict, references, new Date(), input, "despatch.csv");
    const last = store.transitions.get(id)?.at(-1);
    expect([last?.from, last?.to, last?.error?.code]).toEqual([
      "mapped",
      "failed",
      "VALUE_TOO_LONG",
    ]);
    expect(await deliveries()).toEqual([]);
    const tolerant = {
      ...strict,
      overrides: [...strict.overrides, { directory, severity: { VALUE_TOO_LONG: "off" as const } }],
    };
    await run(tolerant, references, new Date(), input, "despatch.csv");
    expect((await deliveries()).map((job) => job.payload["fileName"])).toEqual(["IC000901.edi"]);
  });
});

describe("the flow's expected parties, outbound", () => {
  it("writes nothing to a party the flow does not expect, and spends no reference", async () => {
    const flow = await referenceFlow("csv-to-desadv", "DESADV");
    const input = new Uint8Array(await read("examples/flows/csv-to-desadv/fixtures/des-0001.csv"));
    const references = new MemoryReferences({ prefix: "IC", width: 6, first: 901 });
    const expecting = (identifier: string): OutboundFlow => ({
      ...flow,
      parties: [{ function: "BY", identifiers: [identifier], agency: "9" }],
    });
    const refused = await run(
      expecting("9520000000097"),
      references,
      new Date("2030-10-20T08:30:00Z"),
      input,
      "despatch.csv",
    );
    expect(store.messages.get(refused.id)?.state).toBe("failed");
    expect(store.transitions.get(refused.id)?.at(-1)).toMatchObject({
      from: "mapped",
      to: "failed",
      error: {
        code: "UNEXPECTED_PARTY",
        message:
          "Message 1 of the file built names a buyer (NAD with party function BY, segment 8 of the message) that is not one of the flow's expected parties.",
        issueCount: 1,
      },
    });
    expect(await deliveries()).toEqual([]);
    // The buyer the flow expects: the interchange leaves with the first reference.
    const sent = await run(
      expecting("9520000000011"),
      references,
      new Date("2030-10-20T08:30:00Z"),
      new Uint8Array(await read("examples/flows/csv-to-desadv/fixtures/des-0001.csv")),
      "despatch-2.csv",
    );
    expect(store.messages.get(sent.id)?.state).toBe("mapped");
    expect((await deliveries())[0]?.payload).toMatchObject({ fileName: "IC000901.edi" });
  });
});
