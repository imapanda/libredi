import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { FlowNotConfigured } from "../pipeline/ports.ts";
import {
  type FlowRecord,
  flowOfRecord,
  readFlow,
  StoredFlows,
  type StoredVersion,
} from "./flows.ts";

/*
 * The flows the api stores, as api.worker_flow gives them, into what the pipeline runs (#452): the
 * reference flows of examples/flows, recorded as `libredi flow import` records them.
 */

const repo = new URL("../../../../", import.meta.url);
const yaml = async (path: string) =>
  parse(await readFile(new URL(path, repo), "utf8")) as Record<string, unknown>;

/** A reference flow as the api stores it: its format and envelope in settings, its versions. */
async function example(name: string, overrides: Partial<FlowRecord> = {}): Promise<FlowRecord> {
  const folder = `examples/flows/${name}/`;
  const file = await yaml(`${folder}flow.yaml`);
  const mappings: StoredVersion[] = [];
  for (const [i, path] of (file["mappings"] as string[]).entries()) {
    const document = await yaml(`${folder}${path}`);
    mappings.push({
      versionId: String(40 + i),
      mappingId: String(10 + i),
      name: `mapping ${i + 1}`,
      version: 3,
      status: "promoted",
      document,
    });
  }
  const partner = mappings.find(
    (m) => (m.document["flow"] as { message: { syntax: string } }).message.syntax === "edifact",
  )?.document["flow"] as { direction: string; message: { type: string; version: string } };
  return {
    id: "7",
    environment: "test",
    isProduction: false,
    direction: partner.direction,
    syntax: "edifact",
    messageType: partner.message.type,
    messageVersion: partner.message.version,
    associationCode:
      (file["message"] as { associationCode?: string } | undefined)?.associationCode ?? "",
    acknowledgement: "none",
    settings: {
      format: await yaml(`${folder}${file["format"] as string}`),
      ...(file["envelope"] === undefined ? {} : { envelope: file["envelope"] }),
    },
    enabled: true,
    destinationEndpoint: "erp-orders",
    destinationShared: false,
    acknowledgementsShared: false,
    mappings,
    ...overrides,
  };
}

const refusal = (record: FlowRecord, chosen?: readonly string[]) => {
  try {
    flowOfRecord(record, [], chosen);
  } catch (error) {
    expect(error).toBeInstanceOf(FlowNotConfigured);
    return (error as Error).message;
  }
  throw new Error("the flow was not refused");
};

describe("a stored flow", () => {
  it("runs inbound with its record's message, its versions and its destination endpoint", async () => {
    const flow = flowOfRecord(await example("orders-to-csv"), []);
    expect(flow).toMatchObject({
      direction: "inbound",
      id: "7",
      message: { type: "ORDERS", version: "D", release: "96A", agency: "UN" },
      endpoint: "erp-orders",
      format: { format: "csv" },
      outputName: "output.csv",
    });
    // The api's name and number, whatever the document says, and the id the history records.
    expect(flow.mappings.map((m) => [m.versionId, m.name, m.version])).toEqual([
      ["40", "mapping 1", 3],
    ]);
    expect(flow.mappings[0]).toHaveProperty("fields");
    // The fixtures stay with the api: the translator never runs them.
    expect(flow.mappings[0]).not.toHaveProperty("fixtures");
  });

  it("runs outbound with the envelope and association code of its record", async () => {
    const flow = flowOfRecord(
      await example("csv-to-desadv", { destinationEndpoint: "partner-in" }),
      [],
    );
    expect(flow).toMatchObject({
      direction: "outbound",
      message: { type: "DESADV", version: "D", release: "96A", associationCode: "EAN007" },
      envelope: { lineBreak: "\n", sender: { id: "9520000000035" } },
      endpoint: "partner-in",
    });
    expect(flow.mappings.map((m) => m.versionId)).toEqual(["40", "41"]);
  });

  it("runs outbound with an XML format that describes its file, and refuses one that only writes", async () => {
    const record = await example("xml-to-desadv", { destinationEndpoint: "partner-in" });
    expect(flowOfRecord(record, [])).toMatchObject({
      direction: "outbound",
      format: { format: "xml", wrapper: "Export/Despatches" },
    });
    const writes = (format: Record<string, unknown>) => ({
      ...record,
      settings: { ...record.settings, format: { formatVersion: 1, name: "As it is", ...format } },
    });
    expect(refusal(writes({ format: "xml", root: "Despatch" }))).toBe(
      "Flow 7: its ERP format (settings.format) cannot read the files of an outbound flow: it describes no fields or records, without which xml is written only.",
    );
    expect(refusal(writes({ format: "json" }))).toContain("without which json is written only");
  });

  it("refuses mappings that do not meet on one canonical document, which nothing would check (#638)", async () => {
    const record = await example("csv-to-desadv");
    const [erp, partner] = record.mappings;
    expect(refusal({ ...record, mappings: [partner, erp] } as typeof record)).toMatch(
      /is outbound, and number 1 of an outbound flow gives the canonical document/,
    );
    const order = { documentType: "order", schemaVersion: 1 };
    const document = {
      ...erp?.document,
      flow: { ...(erp?.document["flow"] as object), canonical: order },
    };
    expect(
      refusal({ ...record, mappings: [{ ...erp, document }, partner] } as typeof record),
    ).toMatch(/is about a canonical order \(version 1\), and mapping ".+" about despatchAdvice/);
    const { flow: _, ...bare } = { ...erp?.document };
    expect(
      refusal({ ...record, mappings: [{ ...erp, document: bare }, partner] } as typeof record),
    ).toMatch(/names no canonical document/);
  });

  it("reads a message version written without its dot, as the console proposes it", async () => {
    const flow = flowOfRecord(await example("orders-to-csv", { messageVersion: "D96A" }), []);
    expect(flow.message).toMatchObject({ version: "D", release: "96A" });
  });

  it("sends the CONTRLs of an inbound flow to the endpoint its settings name", async () => {
    const record = await example("orders-to-csv", { acknowledgement: "contrl" });
    expect(refusal(record)).toContain("settings.acknowledgements.endpoint");
    const flow = flowOfRecord(
      { ...record, settings: { ...record.settings, acknowledgements: { endpoint: "partner-in" } } },
      [],
    );
    expect(flow).toMatchObject({ acknowledgements: { endpoint: "partner-in" } });
  });

  it("writes electronic invoices from the partner's mapping of an invoice, and nothing else", async () => {
    const record = await example("invoic-to-einvoice", { destinationEndpoint: "platform-drop" });
    expect(flowOfRecord(record, [])).toMatchObject({
      direction: "inbound",
      message: { type: "INVOIC" },
      format: { format: "einvoice", syntax: "ubl", requirements: "france" },
      endpoint: "platform-drop",
    });
    const orders = await example("orders-to-csv");
    expect(refusal({ ...orders, settings: record.settings })).toContain(
      "an e-invoice format writes the canonical invoice itself",
    );
    // What an ERP mapping gives is not the canonical invoice.
    const supplier = await example("invoic-to-csv");
    expect(supplier.mappings).toHaveLength(2);
    expect(refusal({ ...supplier, settings: record.settings })).toContain("has one mapping");
    const format = { ...(record.settings["format"] as object), syntax: "pdf" };
    expect(refusal({ ...record, settings: { format } })).toContain(
      "its ERP format (settings.format) is not valid: /syntax",
    );
  });

  it("names what goes to a partner per message when its settings ask, or another partner's go there (#608)", async () => {
    const outbound = await example("csv-to-desadv");
    const asked = (record: FlowRecord, fileNames: string) => ({
      ...record,
      settings: { ...record.settings, fileNames },
    });
    expect(flowOfRecord(outbound, [])).not.toHaveProperty("fileNames");
    expect(flowOfRecord(asked(outbound, "as-configured"), [])).not.toHaveProperty("fileNames");
    expect(flowOfRecord(asked(outbound, "per-message"), [])).toMatchObject({
      fileNames: "per-message",
    });
    expect(
      flowOfRecord(asked({ ...outbound, destinationShared: true }, "as-configured"), []),
    ).toMatchObject({ fileNames: "per-message" });

    const inbound = await example("orders-to-csv", { acknowledgement: "contrl" });
    const contrls = (fileNames?: string, acknowledgementsShared = false) => {
      const acknowledgements = { endpoint: "partner-in", ...(fileNames ? { fileNames } : {}) };
      const settings = { ...inbound.settings, acknowledgements };
      return flowOfRecord({ ...inbound, settings, acknowledgementsShared }, []);
    };
    expect(contrls()).toMatchObject({ acknowledgements: { endpoint: "partner-in" } });
    expect(contrls()).not.toHaveProperty("acknowledgements.fileNames");
    expect(contrls("per-message")).toHaveProperty("acknowledgements.fileNames", "per-message");
    expect(contrls(undefined, true)).toHaveProperty("acknowledgements.fileNames", "per-message");
    // The names of the ERP files are another setting.
    expect(contrls(undefined, true)).not.toHaveProperty("fileNames");
  });

  it("is refused, before any file is accepted, when its files could not be delivered under their names (#654)", async () => {
    const record = await example("orders-to-csv");
    const named = (name: string, more: Record<string, unknown> = {}) => {
      const format = structuredClone(record.settings["format"]) as { files: { name: string }[] };
      (format.files[0] as { name: string }).name = name;
      return { ...record, settings: { ...record.settings, format, ...more } };
    };
    expect(refusal(named("orders: daily.csv"))).toBe(
      "Flow 7: the file name of the delivery has a character Windows refuses (/ \\ : * ? \" < > |): change the file names of the flow's format, or its outputName.",
    );
    // As delivered, with the id of the message: CON-<id>.txt is no reserved name, CON.txt is.
    expect(flowOfRecord(named("CON.txt"), [])).toMatchObject({ direction: "inbound" });
    expect(refusal(named("CON.txt", { fileNames: "as-configured" }))).toContain("Windows reserves");
    expect(refusal(named(`${"a".repeat(180)}.csv`))).toContain("221 bytes of UTF-8");
    const json = await yaml("contracts/erp-formats/v1/examples/order.json.yaml");
    expect(
      refusal({ ...record, settings: { format: json, outputName: "orders?.json" } }),
    ).toContain("a character Windows refuses");
  });

  it("takes the partner's rules of its settings, and refuses those that would change nothing (#711)", async () => {
    const record = await example("orders-to-csv");
    const directory = { agency: "UN", version: "D", release: "96A" };
    const document = (rules: Record<string, unknown>, of = directory) => ({
      schemaVersion: 1,
      directory: of,
      ...rules,
    });
    const ruled = (overrides: unknown) => ({
      ...record,
      settings: { ...record.settings, overrides },
    });
    expect(flowOfRecord(record, corpusRegistries)).not.toHaveProperty("overrides");
    const rules = [
      document({
        codeLists: { "3035": { closed: true, add: { ZZ: { name: "A party of ours" } } } },
      }),
      // The second sees what the first added.
      document({ codeLists: { "3035": { remove: ["ZZ"] } } }),
    ];
    expect(flowOfRecord(ruled(rules), corpusRegistries).overrides).toEqual(rules);
    const refused = (overrides: unknown) => {
      try {
        flowOfRecord(ruled(overrides), corpusRegistries);
      } catch (error) {
        expect(error).toBeInstanceOf(FlowNotConfigured);
        return (error as Error).message;
      }
      throw new Error("the flow was not refused");
    };
    expect(refused({})).toContain("they are a list of documents");
    expect(refused([document({ dataElements: { "1004": { maxLen: 12 } } })])).toMatch(
      /^Flow 7: its partner overrides \(settings\.overrides, contracts\/overrides\) cannot be used: document 1, \/dataElements\/1004: /,
    );
    expect(
      refused([document({}), document({ dataElements: { "9999": { maxLength: 3 } } })]),
    ).toContain(
      'document 2, /dataElements/9999: data element "9999" does not exist in the registry',
    );
    expect(refused([null])).toContain("document 1, /: ");
    for (const other of [
      { ...directory, release: "01B" },
      { ...directory, agency: "ZZ" },
    ]) {
      expect(
        refused([document({}), document({ severity: { UNKNOWN_CODE: "off" } }, other)]),
      ).toContain("document 2 is for");
    }
  });

  it("takes what the partner marks as a test only when its settings say true, both ways (#848, #919)", async () => {
    for (const name of ["orders-to-csv", "csv-to-desadv"]) {
      const record = await example(name);
      const read = (acceptTests: unknown) =>
        flowOfRecord({ ...record, settings: { ...record.settings, acceptTests } }, []);
      expect(read(true)).toMatchObject({ acceptTests: true });
      for (const other of [undefined, false, "true", 1]) {
        expect(read(other)).not.toHaveProperty("acceptTests");
      }
    }
  });

  it("leaves the test indicator to the environment, whatever its envelope says (#604)", async () => {
    const record = await example("csv-to-desadv");
    const envelope = { ...(record.settings["envelope"] as object), test: true };
    const flow = flowOfRecord({ ...record, settings: { ...record.settings, envelope } }, []);
    expect(flow).toHaveProperty("envelope.sender");
    expect(flow).not.toHaveProperty("envelope.test");
  });

  it("names the file of a JSON format as its settings say, and its files as configured", async () => {
    const record = await example("orders-to-csv");
    const flow = flowOfRecord(
      {
        ...record,
        settings: { ...record.settings, outputName: "orders.csv", fileNames: "as-configured" },
      },
      [],
    );
    expect(flow).toMatchObject({ outputName: "orders.csv", fileNames: "as-configured" });
  });

  it("refuses, with what to fix, a flow that cannot run", async () => {
    const record = await example("orders-to-csv");
    const outbound = await example("csv-to-desadv");
    expect(refusal({ ...record, settings: {} })).toBe(
      "Flow 7: it has no ERP format (settings.format, contracts/erp-formats).",
    );
    expect(refusal({ ...record, settings: { format: { format: "csv" } } })).toMatch(
      /^Flow 7: its ERP format \(settings\.format\) is not valid: /,
    );
    expect(refusal({ ...record, settings: { format: { format: "pdf" } } })).toContain(
      "must be csv, fixed-width, json, xml or einvoice",
    );
    expect(refusal({ ...record, destinationEndpoint: null })).toBe(
      "Flow 7: it has no destination endpoint to deliver to.",
    );
    expect(refusal({ ...record, destinationEndpoint: "ERP orders" })).toContain(
      'its destination endpoint "ERP orders" cannot name an endpoint of the connectors',
    );
    expect(refusal({ ...record, mappings: [] })).toBe("Flow 7: it has no mapping.");
    expect(refusal({ ...record, syntax: "x12" })).toContain("the worker runs EDIFACT flows");
    expect(refusal({ ...record, messageVersion: "96A" })).toContain('"96A" is not a directory');
    expect(refusal({ ...outbound, settings: { format: outbound.settings["format"] } })).toContain(
      "settings.envelope",
    );
    expect(refusal({ ...record, direction: "both" })).toBe("Flow 7: its direction is both.");
    expect(refusal({ ...record, enabled: false })).toBe(
      "Flow 7: it is disabled: enable it, then replay the message.",
    );
    expect(
      refusal({
        ...record,
        mappings: [{ ...(record.mappings[0] as StoredVersion), document: null as never }],
      }),
    ).toBe('Flow 7: mapping "mapping 1" version 3 has no document.');
    const envelope = outbound.settings["envelope"] as Record<string, unknown>;
    expect(
      refusal({
        ...outbound,
        settings: { ...outbound.settings, envelope: { ...envelope, sender: {} } },
      }),
    ).toContain("sender and recipient with their id");
    expect(
      refusal({
        ...outbound,
        settings: { ...outbound.settings, envelope: { ...envelope, lineBreak: 5 } },
      }),
    ).toBe("Flow 7: settings.envelope.lineBreak is lf, crlf or none.");
  });

  it("checks the parties its settings list for its own environment, and refuses a list it cannot use", async () => {
    const buyer = { function: "BY", identifiers: ["9520000000011"] };
    const record = await example("orders-to-csv");
    const withParties = (parties: unknown) => ({
      ...record,
      settings: { ...record.settings, parties },
    });
    expect(flowOfRecord(withParties({ test: [buyer] }), []).parties).toEqual([buyer]);
    expect(flowOfRecord(withParties({ production: [buyer] }), []).parties).toBeUndefined();
    expect(refusal(withParties({ test: [{ function: "BY" }] }))).toBe(
      "Flow 7: its expected parties are not valid: settings.parties.test[0].identifiers is a list of 1 to 100 identifiers of 1 to 35 characters.",
    );
  });

  it("runs no draft in production: the promotion froze its versions", async () => {
    const record = await example("orders-to-csv", {
      environment: "production",
      isProduction: true,
    });
    expect(() => flowOfRecord(record, [])).not.toThrow();
    const draft = {
      ...record,
      mappings: record.mappings.map((m) => ({ ...m, status: "draft" as const })),
    };
    expect(refusal(draft)).toBe(
      'Flow 7: mapping "mapping 1" version 3 is a draft, and production runs promoted versions only: promote the flow.',
    );
    // A retired version: never in the flow's chain, but a replay may run it.
    const retired = {
      ...record,
      mappings: record.mappings.map((m) => ({ ...m, status: "retired" as const })),
    };
    expect(refusal(retired)).toBe(
      'Flow 7: mapping "mapping 1" version 3 is retired, and production runs promoted versions only: promote the flow with a promoted version.',
    );
    expect(() => flowOfRecord(retired, [], ["40"])).not.toThrow();
    // A draft runs in test.
    expect(() =>
      flowOfRecord({ ...draft, environment: "test", isProduction: false }, []),
    ).not.toThrow();
  });

  it("refuses a replay whose chosen version does not exist", async () => {
    const record = await example("orders-to-csv");
    expect(refusal(record, ["40", "99"])).toBe(
      "Flow 7: mapping version 99, chosen for this replay, does not exist.",
    );
    expect(() => flowOfRecord(record, [], ["40"])).not.toThrow();
  });
});

describe("the stored flows of a worker", () => {
  const client = { query: async () => ({ rows: [] }) };

  async function counting(record?: FlowRecord) {
    const base = record ?? (await example("orders-to-csv"));
    const reads: (readonly string[] | undefined)[] = [];
    let now = 0;
    let onRead: (() => void) | undefined;
    const flows = new StoredFlows(corpusRegistries, {
      maxAgeMs: 1_000,
      maxEntries: 3,
      now: () => now,
      read: async (_client, id, chosen) => {
        reads.push(chosen);
        onRead?.();
        return id === "404" ? undefined : { ...base, id };
      },
    });
    return {
      flows,
      reads,
      tick: (ms: number) => {
        now += ms;
      },
      during: (callback: () => void) => {
        onRead = callback;
      },
    };
  }

  it("reads a flow once, until the configuration changes", async () => {
    const { flows, reads } = await counting();
    expect((await flows.get("7", { client }))?.id).toBe("7");
    await flows.get("7", { client });
    expect(reads).toHaveLength(1);
    flows.invalidate();
    await flows.get("7", { client });
    expect(reads).toHaveLength(2);
  });

  it("reads it again once it is older than maxAgeMs, for a change it did not hear of", async () => {
    const { flows, reads, tick } = await counting();
    await flows.get("7", { client });
    tick(999);
    await flows.get("7", { client });
    expect(reads).toHaveLength(1);
    tick(1);
    await flows.get("7", { client });
    expect(reads).toHaveLength(2);
  });

  it("does not keep a flow read while a change was committing", async () => {
    const { flows, reads, during } = await counting();
    during(() => flows.invalidate());
    await flows.get("7", { client });
    during(() => undefined);
    await flows.get("7", { client });
    expect(reads).toHaveLength(2);
    await flows.get("7", { client });
    expect(reads).toHaveLength(2);
  });

  it("keeps a replay's versions apart from the flow's", async () => {
    const { flows, reads } = await counting();
    await flows.get("7", { client });
    const replay = await flows.get("7", { client, mappingVersionIds: ["40"] });
    expect(replay?.mappings.map((m) => m.versionId)).toEqual(["40"]);
    await flows.get("7", { client, mappingVersionIds: ["40"] });
    expect(reads).toEqual([undefined, ["40"]]);
  });

  it("keeps what refused a flow, and a flow that does not exist, until the configuration changes", async () => {
    const { flows, reads } = await counting(
      await example("orders-to-csv", { destinationEndpoint: null }),
    );
    await expect(flows.get("7", { client })).rejects.toThrow(FlowNotConfigured);
    await expect(flows.get("7", { client })).rejects.toThrow("no destination endpoint");
    expect(await flows.get("404", { client })).toBeUndefined();
    expect(await flows.get("404", { client })).toBeUndefined();
    expect(reads).toHaveLength(2);
  });

  it("keeps at most maxEntries flows, forgetting the oldest", async () => {
    const { flows, reads } = await counting();
    for (const id of ["1", "2", "3", "4"]) await flows.get(id, { client });
    expect(flows.size).toBe(3);
    await flows.get("4", { client });
    expect(reads).toHaveLength(4);
    await flows.get("1", { client });
    expect(reads).toHaveLength(5);
  });

  it("shares one read between the consumers that miss the same flow at once", async () => {
    const { flows, reads } = await counting();
    const flowsRead = await Promise.all([1, 2, 3].map(() => flows.get("7", { client })));
    expect(flowsRead.map((flow) => flow?.id)).toEqual(["7", "7", "7"]);
    expect(reads).toHaveLength(1);
  });

  it("fails what it cannot make of a record, rather than retrying it", async () => {
    const record = await example("orders-to-csv");
    const { flows } = await counting({ ...record, settings: null as never });
    await expect(flows.get("7", { client })).rejects.toThrow(FlowNotConfigured);
    await expect(flows.get("7", { client })).rejects.toThrow(/^Flow 7 cannot be read: /);
  });

  it("is read on the connection of a job only", async () => {
    const { flows } = await counting();
    await expect(flows.get("7")).rejects.toThrow("connection of a job");
  });
});

describe("a flow of a directory the worker has no registry of (#748)", () => {
  it("fails its messages at once, and says what to build", async () => {
    const record = await example("orders-to-csv");
    const read = async () => record;
    const client = { query: async () => ({ rows: [] }) };
    for (const registries of [[], corpusRegistries.slice(1)]) {
      const flows = new StoredFlows(registries, { read });
      await expect(flows.get("7", { client })).rejects.toThrow(FlowNotConfigured);
      await expect(flows.get("7", { client })).rejects.toThrow(
        "the worker has no registry of the directory D.96A (UN)",
      );
    }
    expect(await new StoredFlows(corpusRegistries, { read }).get("7", { client })).toMatchObject({
      id: "7",
    });
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("a stored flow read from PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let worker: pg.Pool;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    worker = new pg.Pool({
      connectionString: database.url,
      max: 2,
      options: "-c role=libredi_worker",
    });
  }, 30_000);
  afterAll(async () => {
    await worker?.end();
    await owner?.end();
    await database?.drop();
  });

  it("runs its mappings with their fields in the order written, not jsonb's (#533)", async () => {
    const record = await example("orders-to-csv");
    const id = async (sql: string, values: unknown[] = []) =>
      String((await owner.query(`${sql} RETURNING id`, values)).rows[0].id);
    const environment = await id(
      "INSERT INTO api.environments (key, name, is_production) VALUES ('test', 'Test', false)",
    );
    const partner = await id(
      "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail')",
      [environment],
    );
    const flow = await id(
      `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version, settings)
        VALUES ($1, $2, 'Orders', $3, $4, $5, $6::jsonb)`,
      [
        environment,
        partner,
        record.direction,
        record.messageType,
        record.messageVersion,
        JSON.stringify(record.settings),
      ],
    );
    for (const [i, stored] of record.mappings.entries()) {
      const mapping = await id("INSERT INTO api.mappings (name) VALUES ($1)", [stored.name]);
      // As the api writes a version (services/api/src/storage/configuration.ts).
      const version = await id(
        `INSERT INTO api.mapping_versions
            (mapping_id, version, document, written_document, sha256, status, promoted_at)
          VALUES ($1, 1, $2::text::jsonb, $2::text::json, sha256(convert_to($2::text, 'UTF8')),
            'promoted', now())`,
        [mapping, JSON.stringify(stored.document)],
      );
      await owner.query(
        "INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id) VALUES ($1, $2, $3)",
        [flow, i + 1, version],
      );
    }

    const client = await worker.connect();
    let read: FlowRecord | undefined;
    try {
      read = await readFlow(client, flow);
    } finally {
      client.release();
    }
    if (read === undefined) throw new Error("the flow was not read");
    const fields = (document: Readonly<Record<string, unknown>>) =>
      Object.keys(document["fields"] as Record<string, unknown>);
    const ran = flowOfRecord({ ...read, destinationEndpoint: "erp-orders" }, []);
    for (const [i, stored] of record.mappings.entries()) {
      expect(fields(ran.mappings[i] as unknown as Record<string, unknown>)).toEqual(
        fields(stored.document),
      );
    }
    // jsonb alone would have given the worker another order.
    const { rows } = await owner.query(
      "SELECT document FROM api.mapping_versions ORDER BY id LIMIT 1",
    );
    expect(fields(rows[0].document)).not.toEqual(fields(record.mappings[0]?.document ?? {}));
  });

  it("is listed by the check before an upgrade when the worker would refuse its file names (#654)", async () => {
    const check = await readFile(new URL("scripts/upgrade-checks/file-names.sql", repo), "utf8");
    const record = await example("orders-to-csv");
    const format = record.settings["format"] as { files: object[] };
    const json = await yaml("contracts/erp-formats/v1/examples/order.json.yaml");
    const one = async (sql: string, values: unknown[] = []) =>
      (await owner.query(sql, values)).rows[0]?.id as string;
    await owner.query("DELETE FROM api.flow_mappings; DELETE FROM api.flows");
    const environment =
      (await one("SELECT id FROM api.environments WHERE key = 'test'")) ??
      (await one("INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id"));
    const characters = [
      ..."/\\:*?\"<>|%_'$",
      "\t",
      "\u0085",
      "\u00a0",
      "\u061c",
      "\u200b",
      "\u202e",
      "\u2069",
      "\ufeff",
    ];
    const names = [
      ...characters.flatMap((c) => [`a${c}b.csv`, `${c}a.csv`, `a.csv${c}`]),
      ...[
        "orders.csv",
        "ORDERS",
        ".csv",
        "a.",
        "a ",
        " a",
        "a .csv",
        "a. .csv",
        "a.b.csv",
        "..",
        ".",
      ],
      ...[
        "CON",
        "con.txt",
        "NUL .csv",
        "com1",
        "LPT\u00b2.a.b",
        "com0",
        "console",
        "CONIN$",
        "aux.",
      ],
      ...[159, 160, 196, 197, 200, 201].map((length) => "a".repeat(length)),
      `${"\u00e9".repeat(80)}.csv`,
      `${"\u00e9".repeat(90)}.csv`,
    ];
    const refusedByTheWorker: string[][] = [];
    for (const [i, name] of names.entries()) {
      // A partner for each, as one flow handles a message of a partner.
      const partner = await one(
        "INSERT INTO api.partners (environment_id, name) VALUES ($1, $2) RETURNING id",
        [environment, `Partner ${i}`],
      );
      for (const settings of [
        { format: { ...format, files: [{ ...format.files[0], name }] } },
        {
          format: { ...format, files: [{ ...format.files[0], name }] },
          fileNames: "as-configured",
        },
        { format: json, outputName: name },
        { format: json },
      ]) {
        const flow = `${i} ${settings.format["format" as never]} ${"fileNames" in settings}`;
        await owner.query(
          `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version, settings, association_code)
            VALUES ($1, $2, $3, 'inbound', 'ORDERS', 'D.96A', $4::jsonb, $5)`,
          [environment, partner, flow, JSON.stringify(settings), randomUUID()],
        );
        try {
          flowOfRecord({ ...record, settings }, []);
        } catch (error) {
          const { message } = error as Error;
          if (message.includes("the file name of the delivery")) {
            refusedByTheWorker.push([flow, name]);
          } else {
            // A name its format refuses too: no version ever ran this flow.
            expect(message).toContain("its ERP format (settings.format) is not valid");
            await owner.query("DELETE FROM api.flows WHERE name = $1", [flow]);
          }
        }
      }
    }
    // Nor what no version runs or reads: an outbound flow, which names what it sends itself, one
    // without a format, a disabled one, and a name that is not a text.
    await owner.query(
      `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version, settings, enabled)
        SELECT $1::smallint, min(id), 'disabled', 'inbound', 'DESADV', 'D.96A', $2::jsonb, false FROM api.partners
        UNION ALL SELECT $1::smallint, min(id), 'object', 'inbound', 'ORDRSP', 'D.96A', $3::jsonb, true FROM api.partners`,
      [
        environment,
        JSON.stringify({ format: json, outputName: "a:b" }),
        JSON.stringify({ format: json, outputName: { "a:b": 1 } }),
      ],
    );
    await owner.query(
      `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version, settings)
        SELECT $1::smallint, min(id), 'outbound', 'outbound', 'DESADV', 'D.96A', $2::jsonb FROM api.partners
        UNION ALL SELECT $1::smallint, min(id), 'bare', 'inbound', 'INVOIC', 'D.96A', '{}' FROM api.partners`,
      [environment, JSON.stringify({ format: { format: "csv", files: [{ name: "a:b" }] } })],
    );
    const { rows } = await owner.query({ text: check, rowMode: "array" });
    const listed = (rows as string[][]).map((row) => [row[2], row[4]]);
    expect(refusedByTheWorker.length).toBeGreaterThan(50);
    expect(listed.sort()).toEqual(refusedByTheWorker.sort());
  }, 30_000);
});

describe("the flows the worker and the console agree on (#734)", () => {
  // The console says what a flow still needs by the same cases (services/web, features/flows).
  const { cases } = JSON.parse(
    readFileSync(
      new URL("../../../../packages/contracts/src/flow-cases.json", import.meta.url),
      "utf8",
    ),
  ) as {
    cases: {
      name: string;
      example: string;
      flow?: Partial<FlowRecord>;
      settings?: Record<string, unknown>;
      destination: string | null;
      runs: boolean;
    }[];
  };
  it.each(cases)(
    "runs what the shared cases say, and refuses the rest: $name",
    async (flowCase) => {
      const base = await example(flowCase.example);
      const settings = Object.fromEntries(
        Object.entries({ ...base.settings, ...flowCase.settings }).filter(
          ([, value]) => value !== null,
        ),
      );
      const record = {
        ...base,
        ...flowCase.flow,
        settings,
        destinationEndpoint: flowCase.destination,
      };
      if (flowCase.runs) expect(() => flowOfRecord(record, [])).not.toThrow();
      else refusal(record);
    },
  );
});
