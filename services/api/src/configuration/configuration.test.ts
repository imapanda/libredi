import { canonicalJson, documentSha256 } from "@libredi/mapping/digest";
import { memoryArchive, startReplica } from "@libredi/translator/testing";
import { describe, expect, it, onTestFinished } from "vitest";
import { stringify } from "yaml";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { IntakeService } from "../messages/intake.ts";
import { MemoryIntakeArchive, MemoryProcessingQueue } from "../messages/ports.ts";
import {
  checkMappingDocument,
  type FixtureRunner,
  FixturesBusy,
  PooledFixtureRunner,
} from "./mappings.ts";
import type { Flow } from "./model.ts";
import { type ListQuery, type Position, pageOf } from "./pages.ts";
import { InMemoryConfigurationRepository } from "./repository.ts";
import { ConfigurationService, PromotionRefused } from "./service.ts";
import { FORMAT } from "./testing.ts";
import { TranslatorFixtureRunner } from "./translator.ts";

/** A canonical order (contracts/canonical/v1) of one line of 2 pieces, fictitious. */
const order = (documentNumber: string) => ({
  documentType: "order",
  schemaVersion: 1,
  documentNumber,
  issueDate: "2030-10-15",
  parties: { buyer: { gln: "9520000000011" }, supplier: { gln: "9520000000035" } },
  lines: [
    { lineNumber: 1, product: { gtin: "9520000010010" }, quantity: { value: "2", unit: "PCE" } },
  ],
});

/**
 * A small mapping (contracts/mapping) from a canonical order to ERP rows: its number and the
 * quantity of its lines, with one fixture whose input is a valid canonical order (#537).
 */
function mappingDocument(options: { expectedNumber?: string; confidence?: "high" | "low" } = {}) {
  return {
    formatVersion: 1,
    name: "Order to ERP",
    version: 1,
    flow: {
      direction: "outbound",
      message: { syntax: "csv", type: "orders", version: "1" },
      canonical: { documentType: "order", schemaVersion: 1 },
    },
    fields: {
      number: { expression: "documentNumber", confidence: options.confidence ?? "high" },
      lines: { forEach: "lines", fields: { quantity: { expression: "$number(quantity.value)" } } },
    },
    fixtures: [
      {
        name: "one line",
        input: order("PO-1"),
        expected: { number: options.expectedNumber ?? "PO-1", lines: [{ quantity: 2 }] },
      },
    ],
  };
}

describe("mapping documents", () => {
  it("are checked against the schema and compiled", () => {
    expect(() => checkMappingDocument(mappingDocument())).not.toThrow();
    expect(() => checkMappingDocument({ ...mappingDocument(), fixtures: [] })).toThrow(
      /contracts\/mapping/,
    );
    const evil = mappingDocument();
    evil.fields.number.expression = "$eval('1')";
    expect(() => checkMappingDocument(evil)).toThrow(/compile/);
  });

  it("have a SHA-256 that does not depend on the order of the keys", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    expect(documentSha256({ a: 1, b: 2 })).toBe(documentSha256({ b: 2, a: 1 }));
  });

  it("run their fixtures and say how the output differs", async () => {
    const runner = new PooledFixtureRunner();
    onTestFinished(() => runner.close());
    expect(await runner.run(mappingDocument())).toEqual([
      { name: "one line", passed: true, differences: [], error: null },
    ]);
    const [failed] = await runner.run(mappingDocument({ expectedNumber: "PO-2" }));
    expect(failed?.passed).toBe(false);
    expect(failed?.differences).toEqual(['number: expected "PO-2", got "PO-1"']);
  });
});

/** The envelope of an outbound flow, as its settings keep it. */
const outboundEnvelope = {
  syntax: { identifier: "UNOC", version: 3 },
  sender: { id: "9520000000035", qualifier: "14" },
  recipient: { id: "9520000000011", qualifier: "14" },
};

describe("a flow stored as lenient by an earlier version (#704)", () => {
  it("still changes, and is promoted as what it is: strict", async () => {
    const repository = new InMemoryConfigurationRepository();
    const service = new ConfigurationService({ repository });
    const { flow } = await testFlow(service);
    await repository.saveFlow({ ...flow, validation: "lenient" });
    // Alone, or with the flow as it was read.
    for (const change of [{ name: "Again" }, { name: "Renamed", validation: "lenient" }] as const) {
      expect(await service.updateFlow("test", flow.id, change)).toMatchObject({
        name: change.name,
        validation: "lenient",
      });
    }
    const { flow: promoted } = await promote(service, flow.id);
    expect(promoted).toMatchObject({ name: "Renamed", validation: "strict" });
  });
});

describe("a flow stored with a test indicator by an earlier version (#604)", () => {
  it("is still renamed, and promoted without it", async () => {
    const repository = new InMemoryConfigurationRepository();
    const service = new ConfigurationService({ repository });
    const { flow } = await testFlow(service);
    await repository.saveFlow({
      ...flow,
      settings: {
        envelope: { ...outboundEnvelope, test: true },
        fileNames: "per-message",
        format: FORMAT,
      },
    });
    await service.updateFlow("test", flow.id, { name: "Renamed" });
    const { flow: promoted } = await promote(service, flow.id);
    expect(promoted).toMatchObject({ name: "Renamed", environment: "production" });
    expect(promoted.settings).toEqual({
      envelope: outboundEnvelope,
      fileNames: "per-message",
      format: FORMAT,
    });
  });

  it("is not promoted with settings that the worker would refuse, and says which (#711)", async () => {
    const repository = new InMemoryConfigurationRepository();
    const service = new ConfigurationService({ repository });
    const { flow } = await testFlow(service);
    await repository.saveFlow({
      ...flow,
      settings: { overrides: [{ schemaVersion: 1 }], fileNames: "per_message", format: FORMAT },
    });
    const { passed, problems } = await service.checkPromotion("test", flow.id);
    expect(passed).toBe(false);
    expect(problems).toEqual([
      expect.stringMatching(/^settings\.overrides\[0\]/),
      expect.stringMatching(/^settings\.fileNames is per-message or as-configured/),
    ]);
  });
});

/**
 * A test flow with one mapping, ready to promote: its partner and its endpoints, that of the
 * retailer and that of the ERP, exist in both environments under the same names.
 */
async function testFlow(service: ConfigurationService, document = mappingDocument()) {
  const retailer = {
    name: "Retailer",
    identifiers: [{ scheme: "gln" as const, qualifier: "14", value: "3012345678901" }],
  };
  const partner = await service.createPartner("test", retailer);
  const productionPartner = await service.createPartner("production", retailer);
  const mapping = await service.createMapping({ name: "orders in" });
  const version = await service.createVersion(mapping.id, document);
  const endpoints = [];
  const erp = [];
  for (const [environment, partnerId] of [
    ["test", partner.id],
    ["production", productionPartner.id],
  ] as const) {
    endpoints.push(
      await service.createEndpoint(environment, {
        partnerId,
        name: "retailer sftp",
        kind: "sftp-remote",
      }),
    );
    erp.push(await service.createEndpoint(environment, { name: "erp-in", kind: "local-folder" }));
  }
  const flow = await service.createFlow("test", {
    partnerId: partner.id,
    name: "Orders from the retailer",
    direction: "inbound",
    messageType: "ORDERS",
    messageVersion: "D96A",
    sourceEndpointId: endpoints[0]?.id ?? null,
    destinationEndpointId: erp[0]?.id ?? null,
    settings: { format: FORMAT },
    mappings: [{ mappingId: mapping.id, version: version.version }],
  });
  return { partner, productionPartner, mapping, version, flow, productionEndpoint: endpoints[1] };
}

/** Promotes what the check says now, as someone does who reads its report. */
async function promote(service: ConfigurationService, flowId: string) {
  const { digest } = await service.checkPromotion("test", flowId);
  return service.promoteFlow("test", flowId, { reviewed: digest });
}

/**
 * The behaviour of the configuration, whatever keeps it: in memory here, on PostgreSQL in
 * storage/configuration.test.ts.
 */
export function describeConfigurationService(
  name: string,
  makeService: (options?: { fixtures?: FixtureRunner }) => Promise<ConfigurationService>,
) {
  describe(`ConfigurationService ${name}`, () => {
    it("numbers the versions of a mapping", async () => {
      const service = await makeService();
      const mapping = await service.createMapping({ name: "m" });
      expect((await service.createVersion(mapping.id, mappingDocument())).version).toBe(1);
      expect((await service.createVersion(mapping.id, mappingDocument())).version).toBe(2);
      const other = await service.createMapping({ name: "none yet" });
      expect(other.latestVersion).toBeNull();
      expect(
        (await service.listMappings()).map(({ name, latestVersion }) => [name, latestVersion]),
      ).toEqual([
        ["m", 2],
        ["none yet", null],
      ]);
    });

    it("lists the versions of a mapping by page, newest first, without their documents (#581)", async () => {
      const service = await makeService();
      const mapping = await service.createMapping({ name: "m" });
      for (let made = 0; made < 5; made++) {
        await service.createVersion(mapping.id, mappingDocument());
      }
      const first = await service.listVersions(mapping.id, { limit: 2 });
      expect(first.items.map((version) => version.version)).toEqual([5, 4]);
      expect(first.next).toBe(4);
      expect(first.items[0]).toEqual({
        mappingId: mapping.id,
        version: 5,
        status: "draft",
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        createdAt: expect.any(Date),
        promotedAt: null,
      });
      const second = await service.listVersions(mapping.id, { limit: 2, before: 4 });
      expect(second.items.map((version) => version.version)).toEqual([3, 2]);
      const last = await service.listVersions(mapping.id, { limit: 2, before: 2 });
      expect(last).toMatchObject({ items: [{ version: 1 }], next: null });
      // A page that ends with the last version says there is none after.
      expect((await service.listVersions(mapping.id, { limit: 5 })).next).toBeNull();
      await expect(service.listVersions("999999", { limit: 2 })).rejects.toMatchObject({
        statusCode: 404,
      });
      expect(await service.versionInfo(mapping.id, 3)).toEqual(second.items[0]);
      expect(await service.versionInfo(mapping.id, 6)).toBeUndefined();
      // Past what the database counts versions with: none, without a query that fails.
      expect(await service.versionInfo(mapping.id, 2 ** 31)).toBeUndefined();
    });

    it("finds no partner or endpoint for an id that can name no row (#480)", async () => {
      const service = await makeService();
      const partner = await service.createPartner("test", { name: "Sample Retail" });
      expect(await service.partner("test", partner.id)).toEqual({ active: true });
      // Past a bigint, or the same number written another way: no query, no 500, and never the
      // partner under a second string (the intake locks and counts a partner by its id).
      for (const id of ["99999999999999999999", "9223372036854775808", `0${partner.id}`, "0", ""]) {
        expect(await service.partner("test", id), id).toBeUndefined();
        expect(await service.endpoint("test", id), id).toBeUndefined();
      }
    });

    it("gives the intake an endpoint by its id, else by its name, and what is turned off", async () => {
      const service = await makeService();
      const partner = await service.createPartner("test", { name: "Sample Retail" });
      const drop = await service.createEndpoint("test", {
        name: "drop",
        kind: "sftp-remote",
        partnerId: partner.id,
        settings: { maxFileBytes: 2048 },
      });
      const known = {
        id: drop.id,
        partnerId: partner.id,
        kind: "sftp-remote",
        enabled: true,
        maxFileBytes: 2048,
      };
      expect(await service.endpoint("test", drop.id)).toEqual(known);
      expect(await service.endpoint("test", "drop")).toEqual(known);
      // Named like the id of another one: an id is an id first.
      const erp = await service.createEndpoint("test", { name: drop.id, kind: "local-folder" });
      expect((await service.endpoint("test", drop.id))?.id).toBe(drop.id);
      expect(await service.endpoint("test", erp.id)).toMatchObject({ partnerId: null });
      for (const [environment, name] of [
        ["test", "nowhere"],
        ["production", "drop"],
        ["nowhere", "drop"],
      ] as const) {
        expect(await service.endpoint(environment, name), name).toBeUndefined();
      }
      expect(await service.partner("production", partner.id)).toBeUndefined();
      await service.updateEndpoint("test", drop.id, { enabled: false });
      await service.updatePartner("test", partner.id, { active: false });
      expect(await service.endpoint("test", "drop")).toMatchObject({ enabled: false });
      expect(await service.partner("test", partner.id)).toEqual({ active: false });
    });

    it("numbers the interchanges to a partner as an administrator sets it, each environment apart (#784)", async () => {
      const service = await makeService();
      const { partner, productionPartner } = await testFlow(service);
      const unset = { prefix: "", width: 0, next: 1, state: "unset" };
      expect(await service.numbering("test", partner.id)).toEqual(unset);
      // 1 is a choice, which someone makes: a prefix alone would leave it unsaid.
      await expect(
        service.setNumbering("test", partner.id, { prefix: "IC", width: 6 }),
      ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("next number") });
      expect(await service.numbering("test", partner.id)).toEqual(unset);
      const provider = { prefix: "IC", width: 6, next: 4712 };
      expect((await service.setNumbering("test", partner.id, provider)).numbering).toEqual({
        ...provider,
        state: "set",
      });
      expect(await service.numbering("test", partner.id)).toEqual({ ...provider, state: "set" });
      expect(await service.numbering("production", productionPartner.id)).toEqual(unset);
      // Corrected before any interchange, back included; without a number, the next one stays.
      await service.setNumbering("test", partner.id, { ...provider, next: 471 });
      await service.setNumbering("test", partner.id, { prefix: "", width: 0 });
      expect(await service.numbering("test", partner.id)).toMatchObject({ prefix: "", next: 471 });

      const refused = async (input: { prefix: string; width: number; next?: number }) =>
        service.setNumbering("test", partner.id, input).catch((error: unknown) => error);
      expect(await refused({ prefix: "", width: 2 })).toMatchObject({
        statusCode: 400,
        message: expect.stringContaining("The number 471 does not fit"),
      });
      expect(await refused({ prefix: "ABCDEFGH", width: 0, next: 1_000_000 })).toMatchObject({
        statusCode: 400,
      });
      expect(await refused({ prefix: "ABCDEFGH", width: 7 })).toMatchObject({ statusCode: 400 });
      // A partner of another environment is not there, nor is one that does not exist.
      for (const id of [productionPartner.id, "999999", "0", "x"]) {
        await expect(service.numbering("test", id), id).rejects.toMatchObject({ statusCode: 404 });
        await expect(service.setNumbering("test", id, provider), id).rejects.toMatchObject({
          statusCode: 404,
        });
      }
      expect(await service.numbering("test", partner.id)).toMatchObject({ next: 471 });
    });

    it("keeps a version's fields in the order written, through the store and over HTTP (#533)", async () => {
      const service = await makeService();
      const tokens = new TokenService(new InMemoryTokenRepository());
      const admin = (await tokens.create({ name: "admin", role: "admin", environments: ["test"] }))
        .secret;
      const app = buildApp({ tokens, configuration: service });
      onTestFinished(() => app.close());
      const mapping = await service.createMapping({ name: "ordered" });
      // jsonb puts the shortest keys first: name, flow, fields... and lines before number.
      const document = mappingDocument();
      const written = [Object.keys(document), Object.keys(document.fields)];
      expect(written).toEqual([
        ["formatVersion", "name", "version", "flow", "fields", "fixtures"],
        ["number", "lines"],
      ]);
      await service.createVersion(mapping.id, document);
      const keys = (found: Record<string, unknown> | undefined) => [
        Object.keys(found ?? {}),
        Object.keys((found?.["fields"] ?? {}) as Record<string, unknown>),
      ];
      expect(keys((await service.getVersion(mapping.id, 1)).document)).toEqual(written);
      const response = await app.inject({
        url: `/mappings/${mapping.id}/versions/1`,
        headers: { authorization: `Bearer ${admin}` },
      });
      expect(keys(response.json().document)).toEqual(written);
    });

    it("gives two versions whose fields only moved the same sha256, each with its own order (review)", async () => {
      const service = await makeService();
      const mapping = await service.createMapping({ name: "moved" });
      const document = mappingDocument();
      const moved = {
        ...document,
        fields: { lines: document.fields.lines, number: document.fields.number },
      };
      const first = await service.createVersion(mapping.id, document);
      const second = await service.createVersion(mapping.id, moved);
      // The hash is of the document with its keys sorted: it names the content, not its order.
      expect(second.sha256).toBe(first.sha256);
      expect(
        Object.keys((await service.getVersion(mapping.id, 1)).document["fields"] as object),
      ).toEqual(["number", "lines"]);
      expect(
        Object.keys((await service.getVersion(mapping.id, 2)).document["fields"] as object),
      ).toEqual(["lines", "number"]);
    });

    it("refuses an identifier that already names another partner", async () => {
      const service = await makeService();
      const identifiers = [{ scheme: "gln" as const, qualifier: "14", value: "3012345678901" }];
      await service.createPartner("test", { name: "A", identifiers });
      await expect(service.createPartner("test", { name: "B", identifiers })).rejects.toMatchObject(
        {
          statusCode: 409,
        },
      );
      // Another environment has its own partners: the same identifier may name one there.
      expect(
        (await service.createPartner("production", { name: "B", identifiers })).environment,
      ).toBe("production");
    });

    it("refuses an identifier an interchange of another partner could give as its sender", async () => {
      const service = await makeService();
      const value = "3012345678901";
      await service.createPartner("test", {
        name: "A",
        identifiers: [{ scheme: "gln", qualifier: "14", value }],
      });
      // Another scheme, or no qualifier: UNB value:14 would still read as either partner's.
      for (const identifier of [
        { scheme: "other" as const, qualifier: "", value },
        { scheme: "edifact" as const, qualifier: "14", value },
      ]) {
        await expect(
          service.createPartner("test", { name: "B", identifiers: [identifier] }),
        ).rejects.toMatchObject({ statusCode: 409 });
      }
      // Another qualifier names another sender.
      const b = await service.createPartner("test", {
        name: "B",
        identifiers: [{ scheme: "edifact", qualifier: "ZZ", value }],
      });
      expect(b.identifiers).toEqual([{ scheme: "edifact", qualifier: "ZZ", value }]);
    });

    it("refuses to create or change a flow in production, but to stop it or start it again (#782)", async () => {
      const service = await makeService();
      const { flow, partner } = await testFlow(service);
      const input = { ...flow, partnerId: partner.id };
      await expect(service.createFlow("production", input)).rejects.toMatchObject({
        statusCode: 409,
      });
      const { flow: promoted } = await promote(service, flow.id);
      for (const change of [{}, { name: "Edited" }, { enabled: false, settings: {} }]) {
        await expect(service.updateFlow("production", promoted.id, change)).rejects.toMatchObject({
          statusCode: 409,
        });
      }
      const stopped = await service.updateFlow("production", promoted.id, { enabled: false });
      expect(stopped).toMatchObject({ enabled: false, name: flow.name, mappings: flow.mappings });
      expect((await service.updateFlow("production", promoted.id, { enabled: true })).enabled).toBe(
        true,
      );
    });

    it("gives the files of an endpoint of the ERP to one outbound flow only (#679)", async () => {
      const service = await makeService();
      const { mapping } = await testFlow(service);
      const erp = await service.createEndpoint("test", { name: "erp", kind: "local-folder" });
      const other = await service.createEndpoint("test", { name: "erp-2", kind: "local-folder" });
      const outbound = async (name: string, fields: object = {}) =>
        service.createFlow("test", {
          partnerId: (await service.createPartner("test", { name })).id,
          name,
          direction: "outbound",
          messageType: "DESADV",
          messageVersion: "D96A",
          sourceEndpointId: erp.id,
          mappings: [{ mappingId: mapping.id, version: 1 }],
          ...fields,
        });
      const first = await outbound("First");
      const taken = {
        statusCode: 409,
        problemCode: "SOURCE_TAKEN",
        message: expect.stringContaining(`Flow ${first.id} (First) already takes the files`),
      };
      await expect(outbound("Second")).rejects.toMatchObject(taken);
      const off = await outbound("Off", { enabled: false });
      await expect(service.updateFlow("test", off.id, { enabled: true })).rejects.toMatchObject(
        taken,
      );
      const elsewhere = await outbound("Elsewhere", { sourceEndpointId: other.id });
      await expect(
        service.updateFlow("test", elsewhere.id, { sourceEndpointId: erp.id }),
      ).rejects.toMatchObject(taken);
      // Once the first is stopped, or has another source, the endpoint is free.
      await service.updateFlow("test", first.id, { enabled: false });
      expect((await service.updateFlow("test", off.id, { enabled: true })).enabled).toBe(true);
      // Inbound, the message decides: several flows take the files of the partner's endpoint.
      const partner = await service.createPartner("test", { name: "Shop" });
      const drop = await service.createEndpoint("test", {
        name: "shop",
        kind: "local-folder",
        partnerId: partner.id,
      });
      for (const messageType of ["ORDERS", "INVOIC"]) {
        await service.createFlow("test", {
          partnerId: partner.id,
          name: messageType,
          direction: "inbound",
          messageType,
          messageVersion: "D96A",
          sourceEndpointId: drop.id,
          mappings: [],
        });
      }
    });

    it("uses the endpoints of the partner and of the ERP, not those of another partner (#781)", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service);
      const stranger = await service.createPartner("test", { name: "Stranger" });
      const theirs = await service.createEndpoint("test", {
        name: "theirs",
        kind: "local-folder",
        partnerId: stranger.id,
      });
      for (const end of ["sourceEndpointId", "destinationEndpointId"]) {
        await expect(
          service.updateFlow("test", flow.id, { [end]: theirs.id }),
          end,
        ).rejects.toMatchObject({
          statusCode: 400,
          message: expect.stringContaining(`Endpoint ${theirs.id} (theirs) is of another partner`),
        });
      }
    });

    it("corrects the partner of an endpoint until a flow of another uses it (#781)", async () => {
      const service = await makeService();
      const { flow, partner } = await testFlow(service);
      const other = await service.createPartner("test", { name: "Other" });
      const made = await service.createEndpoint("test", { name: "made", kind: "local-folder" });
      const set = (partnerId: string | null) =>
        service.updateEndpoint("test", made.id, { partnerId });
      expect((await set(other.id)).partnerId).toBe(other.id);
      await expect(set("999")).rejects.toMatchObject({ statusCode: 400 });
      expect((await set(partner.id)).partnerId).toBe(partner.id);
      await service.updateFlow("test", flow.id, { sourceEndpointId: made.id });
      await expect(set(other.id)).rejects.toMatchObject({
        statusCode: 409,
        message: `Flow ${flow.id} (${flow.name}), of another partner, uses this endpoint.`,
      });
      // Of no partner, its files would be those of the ERP: the flow says so when it is promoted.
      expect((await set(null)).partnerId).toBeNull();
    });

    it("gives its lists a page at a time, each row once, in the order of the whole list (#702)", async () => {
      const service = await makeService();
      const { mapping, partner, flow, productionEndpoint } = await testFlow(service);
      const names = ["a", "B", "b", "É", "e-1", "e 1", "100%", "9", "'; --", "漢字"];
      // As long in a cursor as a name can be.
      names.push("\u0001".repeat(200));
      for (const [index, name] of names.entries()) {
        await service.createMapping({ name });
        const { id } = await service.createPartner("test", { name });
        await service.createPartner("production", { name });
        const end = { name, kind: "local-folder" as const };
        const mine = await service.createEndpoint("test", { ...end, partnerId: id });
        await service.createFlow("test", {
          partnerId: index % 2 === 0 ? id : partner.id,
          // Flows may share a name.
          name: index < 6 ? "Same name" : name,
          direction: "inbound",
          messageType: "INVOIC",
          messageVersion: `D${index}`,
          sourceEndpointId: index % 2 === 0 ? mine.id : null,
          mappings: [{ mappingId: mapping.id, version: 1 }],
        });
      }
      const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id);
      const walk = async (
        read: (query: ListQuery) => Promise<Position[]>,
        limit: number,
        filters: { partnerId?: string; endpointId?: string } = {},
      ) => {
        const seen: string[] = [];
        for (let cursor: string | null | undefined; cursor !== null; ) {
          const query = { ...filters, limit: String(limit), ...(cursor ? { cursor } : {}) };
          const page = await pageOf(query, read, (row) => row);
          expect(page.items.length).toBeLessThanOrEqual(limit);
          expect(page.nextCursor).not.toBeUndefined();
          cursor = page.nextCursor ?? null;
          seen.push(...ids(page.items));
        }
        return seen;
      };
      const lists = {
        partners: (query?: ListQuery) => service.listPartners("test", query),
        endpoints: (query?: ListQuery) => service.listEndpoints("test", query),
        mappings: (query?: ListQuery) => service.listMappings(query),
        flows: (query?: ListQuery) => service.listFlows("test", query),
      };
      for (const [what, read] of Object.entries(lists)) {
        const whole = await read();
        // Those made here, and those of testFlow.
        expect(
          whole.map(({ name }) => name),
          what,
        ).toEqual(expect.arrayContaining(what === "flows" ? names.slice(6) : names));
        for (const limit of [1, 4, 11, 100]) {
          expect(await walk(read, limit), `${what} by ${limit}`).toEqual(ids(whole));
        }
        // A name is exact: no case, no pattern.
        const [b, ...more] = await read({ name: what === "flows" ? "漢字" : "b" });
        expect(b?.name).toBe(what === "flows" ? "漢字" : "b");
        expect(more, what).toEqual([]);
        expect(await read({ name: "%" })).toEqual([]);
        // The row a page ended with was renamed since: the next page starts where it was.
        const third = whole[2] as Position;
        const rest = whole.slice(3).filter(({ name }) => name !== third.name);
        expect(
          (await read({ after: { name: third.name, id: "999999999" } })).map(({ id }) => id),
          what,
        ).toEqual(ids(rest));
      }

      // Narrowed to a partner, or to an endpoint.
      const flows = await service.listFlows("test");
      const ofPartner = ids(flows.filter(({ partnerId }) => partnerId === partner.id));
      expect(ofPartner).toHaveLength(6);
      expect(await walk(lists.flows, 2, { partnerId: partner.id })).toEqual(ofPartner);
      expect(ids(await service.listEndpoints("test", { partnerId: partner.id }))).toEqual([
        flow.sourceEndpointId,
      ]);
      const through = (endpointId: string) => service.listFlows("test", { endpointId });
      expect(ids(await through(flow.sourceEndpointId ?? ""))).toEqual([flow.id]);
      const contrl = await service.createEndpoint("test", { name: "contrl", kind: "local-folder" });
      expect(await through(contrl.id)).toEqual([]);
      await service.updateFlow("test", flow.id, {
        acknowledgement: "contrl",
        settings: { acknowledgements: { endpoint: "contrl" } },
      });
      expect(ids(await through(contrl.id))).toEqual([flow.id]);
      // What names nothing, or what another environment has, gives nothing.
      expect(await through(productionEndpoint?.id ?? "")).toEqual([]);
      for (const id of ["nothing", "0", "007", "99999999999999999999"]) {
        expect(await through(id), id).toEqual([]);
        expect(await service.listFlows("test", { partnerId: id }), id).toEqual([]);
        expect(await service.listEndpoints("test", { partnerId: id }), id).toEqual([]);
      }
    });

    it("refuses a second flow for the same message in one environment", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service);
      await expect(service.createFlow("test", { ...flow, name: "again" })).rejects.toMatchObject({
        statusCode: 409,
      });
    });

    it("promotes a flow whose fixtures pass: versions frozen, flow copied with production endpoints", async () => {
      const service = await makeService();
      const { flow, mapping, productionEndpoint } = await testFlow(service);
      const { flow: promoted, report } = await promote(service, flow.id);
      expect(report.passed).toBe(true);
      expect(promoted).toMatchObject({
        environment: "production",
        name: flow.name,
        sourceEndpointId: productionEndpoint?.id,
        mappings: flow.mappings,
      });
      expect((await service.getVersion(mapping.id, 1)).status).toBe("promoted");
      expect(await service.listFlows("production")).toEqual([promoted]);

      // Promoting again replaces the production flow instead of adding one.
      await service.updateFlow("test", flow.id, { name: "Orders, renamed" });
      const again = await promote(service, flow.id);
      expect(again.flow.id).toBe(promoted.id);
      expect((await service.listFlows("production"))[0]?.name).toBe("Orders, renamed");
    });

    it("promotes what was reviewed, and nothing else (#687)", async () => {
      const service = await makeService();
      const { flow, mapping, partner, productionPartner, productionEndpoint } =
        await testFlow(service);
      const there = productionEndpoint?.id ?? "";
      const check = async () => (await service.checkPromotion("test", flow.id)).digest;
      const reviewed = await check();
      expect(reviewed).toMatch(/^[0-9a-f]{64}$/);
      // Read again, it is the same: it names what would be done, not when it was asked.
      expect(await check()).toBe(reviewed);
      // Everything that the promotion would copy, or meet in production, is another promotion.
      const taken = [{ scheme: "other" as const, qualifier: "", value: "ANOTHER" }];
      const changes: [string, () => Promise<unknown>][] = [
        [
          "production's endpoint",
          () => service.updateEndpoint("production", there, { enabled: false }),
        ],
        [
          "production's partner",
          () => service.updatePartner("production", productionPartner.id, { active: false }),
        ],
        // Of no partner, as one made before the partner comes with the promotion.
        [
          "whose files it takes",
          () => service.updateEndpoint("production", there, { partnerId: null }),
        ],
        [
          "its mapping",
          async () => {
            const next = mappingDocument();
            const { version } = await service.createVersion(mapping.id, { ...next, name: "Next" });
            await service.updateFlow("test", flow.id, {
              mappings: [{ mappingId: mapping.id, version }],
            });
          },
        ],
        [
          "a setting",
          () =>
            service.updateFlow("test", flow.id, { settings: { format: FORMAT, outputName: "x" } }),
        ],
        ["its name", () => service.updateFlow("test", flow.id, { name: "Renamed" })],
        [
          "the partner it goes to",
          () => service.updatePartner("test", partner.id, { name: "New" }),
        ],
        [
          "what it copies there",
          () => service.updatePartner("test", partner.id, { identifiers: taken }),
        ],
      ];
      let read = reviewed;
      for (const [what, change] of changes) {
        await change();
        await expect(
          service.promoteFlow("test", flow.id, { reviewed: read }),
          what,
        ).rejects.toMatchObject({ statusCode: 409, problemCode: "PROMOTION_CHANGED" });
        const now = await check();
        expect(now, what).not.toBe(read);
        read = now;
      }
      expect(await service.listFlows("production")).toEqual([]);
      const done = await service.promoteFlow("test", flow.id, { reviewed: read });
      // Production did not have the partner under its new name: it came with the flow.
      expect(done.partner).toMatchObject({ name: "New", environment: "production" });
      expect(done.flow.partnerId).not.toBe(productionPartner.id);
      expect(done.replaced).toBe(false);
      // Production has it now: the same review does not promote a second time.
      await expect(service.promoteFlow("test", flow.id, { reviewed: read })).rejects.toMatchObject({
        problemCode: "PROMOTION_CHANGED",
      });
      const again = await service.promoteFlow("test", flow.id, { reviewed: await check() });
      expect(again).toMatchObject({ replaced: true, partner: undefined });
      // Nor one that would replace another flow than the one that was there: someone else promoted.
      const mine = await check();
      await service.updateFlow("test", flow.id, { settings: { format: FORMAT, outputName: "y" } });
      await service.promoteFlow("test", flow.id, { reviewed: await check() });
      await service.updateFlow("test", flow.id, { settings: { format: FORMAT, outputName: "x" } });
      await expect(service.promoteFlow("test", flow.id, { reviewed: mine })).rejects.toMatchObject({
        problemCode: "PROMOTION_CHANGED",
      });
    });

    it("names the endpoint of the CONTRLs as production has it, and holds it while it promotes", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service);
      const acknowledgements = await service.createEndpoint("production", {
        name: "contrl",
        kind: "sftp-remote",
        settings: { host: "sftp.example.com" },
      });
      await service.updateFlow("test", flow.id, {
        acknowledgement: "contrl",
        settings: { acknowledgements: { endpoint: "contrl" }, format: FORMAT },
      });
      const { digest: reviewed, passed } = await service.checkPromotion("test", flow.id);
      expect(passed).toBe(true);
      // Somebody sends the partner's acknowledgements elsewhere.
      await service.updateEndpoint("production", acknowledgements.id, {
        settings: { host: "sftp.example.net" },
      });
      await expect(service.promoteFlow("test", flow.id, { reviewed })).rejects.toMatchObject({
        statusCode: 409,
        problemCode: "PROMOTION_CHANGED",
      });
      expect((await promote(service, flow.id)).flow.acknowledgement).toBe("contrl");
    });

    it("says what is turned off in production, and brings no partner that is", async () => {
      const service = await makeService();
      const { flow, partner, productionPartner, productionEndpoint } = await testFlow(service);
      const check = () => service.checkPromotion("test", flow.id);
      expect(await check()).toMatchObject({ passed: true, problems: [], warnings: [] });
      await service.updatePartner("production", productionPartner.id, { active: false });
      await service.updateEndpoint("production", productionEndpoint?.id ?? "", { enabled: false });
      expect(await check()).toMatchObject({
        passed: true,
        problems: [],
        warnings: [
          expect.stringMatching(/^The endpoint "retailer sftp" is turned off in production/),
          expect.stringMatching(/^The partner "Retailer" is turned off in production/),
        ],
      });
      // It has an identifier in test that production lacks, and an older flow goes on there.
      const added = { scheme: "gln" as const, qualifier: "", value: "3012345678918" };
      await service.updatePartner("test", partner.id, {
        identifiers: [...partner.identifiers, added],
      });
      await promote(service, flow.id);
      const newer = await service.createFlow("test", {
        ...flow,
        name: "Newer",
        associationCode: "EAN009",
        sourceEndpointId: null,
      });
      expect((await service.checkPromotion("test", newer.id)).warnings).toEqual([
        expect.stringMatching(/does not have in production: gln 3012345678918\. A file/),
        expect.stringMatching(/^The partner "Retailer" is turned off/),
        expect.stringMatching(
          /^Production keeps the flow "Orders from the retailer", of the same message without an/,
        ),
      ]);
      // One that production does not have would arrive there turned off.
      const identifiers = [{ scheme: "other" as const, qualifier: "", value: "NEW" }];
      await service.updatePartner("test", partner.id, { name: "New", identifiers, active: false });
      expect(await check()).toMatchObject({
        passed: false,
        problems: [
          expect.stringMatching(
            /^The endpoint "retailer sftp" is of the partner "Retailer" in production, and of the partner "New" in test/,
          ),
          expect.stringMatching(/"New", which is turned off in test: turn it on/),
        ],
      });
    });

    it("gives the partner it brings to production the endpoint that waits for it there (#781)", async () => {
      const service = await makeService();
      const { flow, partner, productionEndpoint } = await testFlow(service);
      const there = productionEndpoint?.id ?? "";
      // Production has neither the partner nor, so, an endpoint of that partner.
      await service.updatePartner("test", partner.id, { name: "New", identifiers: [] });
      await service.updateEndpoint("production", there, { partnerId: null });
      const report = await service.checkPromotion("test", flow.id);
      expect(report).toMatchObject({
        passed: true,
        warnings: [
          expect.stringMatching(
            /^The endpoint "retailer sftp" of production is of no partner yet: the promotion gives it to "New"/,
          ),
        ],
      });
      // Whose it becomes is part of what was reviewed: in test, it is the ERP's since.
      const mine = { partnerId: flow.partnerId };
      await service.updateFlow("test", flow.id, { sourceEndpointId: null });
      await service.updateEndpoint("test", flow.sourceEndpointId ?? "", { partnerId: null });
      await service.updateFlow("test", flow.id, { sourceEndpointId: flow.sourceEndpointId });
      const other = await service.checkPromotion("test", flow.id);
      expect(other).toMatchObject({ passed: true, warnings: [] });
      expect(other.digest).not.toBe(report.digest);
      await service.updateEndpoint("test", flow.sourceEndpointId ?? "", mine);
      const promotion = await promote(service, flow.id);
      const partnerId = promotion.partner?.id;
      expect(promotion.endpoints).toMatchObject([{ id: there, partnerId }]);
      expect(await service.getEndpoint("production", there)).toMatchObject({ partnerId });
      // Again, it is the partner's: nothing is given.
      expect((await promote(service, flow.id)).endpoints).toEqual([]);
      // One that a flow of another partner uses there is not given away from under it.
      const second = await service.createPartner("test", { name: "Second" });
      await service.updateFlow("test", flow.id, { sourceEndpointId: null });
      await service.updateEndpoint("production", there, { partnerId: null });
      await service.updateEndpoint("test", flow.sourceEndpointId ?? "", { partnerId: second.id });
      const theirs = await service.createFlow("test", {
        ...flow,
        name: "Theirs",
        partnerId: second.id,
      });
      expect((await service.checkPromotion("test", theirs.id)).problems).toEqual([
        expect.stringMatching(
          /"retailer sftp" of production is of no partner, and the flow "Orders/,
        ),
      ]);
    });

    it("refuses an outbound flow whose endpoint another one takes in production (#679)", async () => {
      const service = await makeService();
      const { mapping } = await testFlow(service);
      const outbound = async (name: string, source: string) => {
        const partnerId = (await service.createPartner("test", { name })).id;
        const endpoint = await service.createEndpoint("test", {
          name: source,
          kind: "local-folder",
        });
        return service.createFlow("test", {
          partnerId,
          name,
          direction: "outbound",
          messageType: "DESADV",
          messageVersion: "D96A",
          sourceEndpointId: endpoint.id,
          destinationEndpointId: van.id,
          settings: { format: FORMAT, envelope: outboundEnvelope },
          mappings: [{ mappingId: mapping.id, version: 1 }],
        });
      };
      const van = await service.createEndpoint("test", { name: "van", kind: "sftp-remote" });
      await service.createEndpoint("production", { name: "van", kind: "sftp-remote" });
      await service.createEndpoint("production", { name: "erp", kind: "local-folder" });
      const first = await outbound("First", "erp");
      const { flow: promoted } = await promote(service, first.id);
      // In test, the second took the endpoint once the first had another.
      const moved = await service.createEndpoint("test", { name: "erp-2", kind: "local-folder" });
      await service.updateFlow("test", first.id, { sourceEndpointId: moved.id });
      const second = await service.createFlow("test", {
        ...first,
        name: "Second",
        partnerId: (await service.createPartner("test", { name: "Second" })).id,
      });
      const check = () => service.checkPromotion("test", second.id);
      expect((await check()).problems).toEqual([
        expect.stringMatching(
          /^The flow "First" takes the files of the endpoint "erp" in production/,
        ),
      ]);
      await service.updateFlow("production", promoted.id, { enabled: false });
      expect((await check()).problems).toEqual([]);
      // Which, once the second runs, does not start again.
      await promote(service, second.id);
      await expect(
        service.updateFlow("production", promoted.id, { enabled: true }),
      ).rejects.toMatchObject({ statusCode: 409, problemCode: "SOURCE_TAKEN" });
    });

    it("does not promote a flow that the worker could not run, with its reasons (#736)", async () => {
      const service = await makeService();
      const { flow, mapping } = await testFlow(service);
      const problems = async (id: string) => (await service.checkPromotion("test", id)).problems;
      expect(await problems(flow.id)).toEqual([]);
      const says = (reason: string) => [
        `The worker could not run the flow in production: ${reason}`,
      ];
      const names = { ...FORMAT, files: [{ ...FORMAT.files[0], name: "orders:1.csv" }] };
      const changes: [Parameters<typeof service.updateFlow>[2], RegExp | string[]][] = [
        [{ settings: {} }, says("it has no ERP format (settings.format, contracts/erp-formats).")],
        [{ settings: { format: { format: "pdf" } } }, /its ERP format .* is not valid: its format/],
        [
          { settings: { format: { ...FORMAT, files: [] } } },
          /its ERP format .* is not valid: \/files/,
        ],
        [{ settings: { format: names } }, /a character Windows refuses/],
        [
          { settings: { format: FORMAT }, destinationEndpointId: null },
          says("it has no destination endpoint to deliver to."),
        ],
      ];
      for (const [change, reason] of changes) {
        await service.updateFlow("test", flow.id, change);
        const said = await problems(flow.id);
        if (Array.isArray(reason)) expect(said).toEqual(reason);
        else expect(said).toEqual([expect.stringMatching(reason)]);
      }
      await expect(promote(service, flow.id)).rejects.toBeInstanceOf(PromotionRefused);

      const ends: { sourceEndpointId: string; destinationEndpointId: string } = {
        sourceEndpointId: "",
        destinationEndpointId: "",
      };
      for (const environment of ["production", "test"]) {
        for (const end of ["sourceEndpointId", "destinationEndpointId"] as const) {
          const made = { name: `${end.slice(0, 6)}.out`, kind: "local-folder" as const };
          ends[end] = (await service.createEndpoint(environment, made)).id;
        }
      }
      const { partnerId } = flow;
      const made = async (fields: Partial<Parameters<typeof service.createFlow>[1]>) =>
        (
          await service.createFlow("test", {
            partnerId,
            name: "Invoices",
            direction: "inbound",
            messageType: "INVOIC",
            messageVersion: "D96A",
            settings: { format: FORMAT },
            mappings: [{ mappingId: mapping.id, version: 1 }],
            ...ends,
            ...fields,
          })
        ).id;
      // A name as long as the connectors take, which holds no message id.
      const long = { ...FORMAT, files: [{ ...FORMAT.files[0], name: `${"o".repeat(180)}.csv` }] };
      const outbound = { direction: "outbound" as const, enabled: false };
      for (const [fields, reason] of [
        [{}, undefined],
        [
          { messageVersion: "4010" },
          'its message version "4010" is not a directory such as D.96A.',
        ],
        [
          { syntax: "x12", messageVersion: "D97A" },
          "the worker runs EDIFACT flows, and this one is x12.",
        ],
        [
          { messageVersion: "D01B", settings: { format: long, fileNames: "as-configured" } },
          undefined,
        ],
        [outbound, "an outbound flow needs the envelope of its interchanges"],
        [
          {
            ...outbound,
            messageType: "ORDRSP",
            settings: { format: FORMAT, envelope: outboundEnvelope },
          },
          undefined,
        ],
      ] as const) {
        const said = await problems(await made(fields));
        if (reason === undefined) expect(said).toEqual([]);
        else expect(said).toEqual([expect.stringContaining(reason)]);
      }
    });

    it("compares the sources of the flows that run in production, whatever test says (#679, #736)", async () => {
      const service = await makeService();
      const { mapping } = await testFlow(service);
      const ends: Record<string, string> = {};
      for (const environment of ["production", "test"]) {
        for (const name of ["erp-1", "erp-2", "van"]) {
          const made = await service.createEndpoint(environment, { name, kind: "local-folder" });
          ends[name] = made.id;
        }
      }
      const outbound = async (name: string, source: string) =>
        service.createFlow("test", {
          partnerId: (await service.createPartner("test", { name })).id,
          name,
          direction: "outbound",
          messageType: "DESADV",
          messageVersion: "D96A",
          sourceEndpointId: ends[source] ?? null,
          destinationEndpointId: ends["van"] ?? null,
          settings: { format: FORMAT, envelope: outboundEnvelope },
          mappings: [{ mappingId: mapping.id, version: 1 }],
        });
      const first = await outbound("First", "erp-1");
      const second = await outbound("Second", "erp-2");
      const { flow: running } = await promote(service, first.id);
      await promote(service, second.id);
      // In test, the first takes the endpoint of the second, which is off there.
      await service.updateFlow("test", second.id, { enabled: false });
      await service.updateFlow("test", first.id, { sourceEndpointId: ends["erp-2"] ?? null });
      const problems = async () => (await service.checkPromotion("test", first.id)).problems;
      const taken = expect.stringMatching(
        /^The flow "Second" takes the files of the endpoint "erp-2"/,
      );
      expect(await problems()).toEqual([taken]);
      // Off in test, it goes on in production: the files would still have two flows.
      await service.updateFlow("test", first.id, { enabled: false });
      expect(await problems()).toEqual([taken]);
      // Off in production, it stays so, and takes no file.
      await service.updateFlow("test", first.id, { enabled: true });
      await service.updateFlow("production", running.id, { enabled: false });
      expect(await problems()).toEqual([]);
    });

    it("leaves to production whether a flow runs there (#736, #782)", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service);
      const check = () => service.checkPromotion("test", flow.id);
      const disabled = (enabled: boolean) => service.updateFlow("test", flow.id, { enabled });
      const inProduction = async () => (await service.listFlows("production"))[0];
      // For the first time: as it is in test, and said.
      await disabled(false);
      expect((await check()).warnings).toEqual([
        "The flow is disabled in test, and will be in production: enable it there when it should run.",
      ]);
      const { flow: promoted } = await promote(service, flow.id);
      expect(promoted.enabled).toBe(false);
      // Then a promotion neither starts it nor stops it.
      await disabled(true);
      expect((await check()).warnings).toEqual([
        "The flow is disabled in production, and stays so: enable it there when it should run.",
      ]);
      await promote(service, flow.id);
      expect((await inProduction())?.enabled).toBe(false);
      await service.updateFlow("production", promoted.id, { enabled: true });
      expect((await check()).warnings).toEqual([]);
      await disabled(false);
      await service.updateFlow("test", flow.id, { name: "Renamed" });
      expect((await check()).warnings).toEqual([
        "The flow is disabled in test, and goes on in production: to stop it, disable it there.",
      ]);
      await promote(service, flow.id);
      expect(await inProduction()).toMatchObject({ name: "Renamed", enabled: true });
    });

    it("refuses a change made from what is no longer there (#687)", async () => {
      const service = await makeService();
      const { flow, partner, productionEndpoint } = await testFlow(service);
      const endpoint = productionEndpoint as { id: string; updatedAt: Date };
      const earlier = new Date(partner.updatedAt.getTime() - 1);
      const changes = [
        [partner, (at: Date) => service.updatePartner("test", partner.id, { name: "Mine" }, at)],
        [
          endpoint,
          (at: Date) => service.updateEndpoint("production", endpoint.id, { enabled: false }, at),
        ],
        [flow, (at: Date) => service.updateFlow("test", flow.id, { name: "Mine" }, at)],
      ] as const;
      for (const [read, change] of changes) {
        await expect(change(earlier)).rejects.toMatchObject({
          statusCode: 409,
          problemCode: "CHANGED_SINCE_READ",
        });
        expect((await change(read.updatedAt)).updatedAt.getTime()).toBeGreaterThanOrEqual(
          read.updatedAt.getTime(),
        );
      }
    });

    it("holds up nobody while the fixtures of a promotion run (#655)", async () => {
      // A translator that stops answering, until it is let go.
      let stopped = false;
      let letGo = () => {};
      const answered = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      let started = () => {};
      const running = new Promise<void>((resolve) => {
        started = resolve;
      });
      const service = await makeService({
        fixtures: {
          run: async () => {
            if (stopped) {
              started();
              await answered;
            }
            return [{ name: "one line", passed: true, differences: [], error: null }];
          },
        },
      });
      const { flow } = await testFlow(service);
      const { digest } = await service.checkPromotion("test", flow.id);
      stopped = true;
      const promotion = service.promoteFlow("test", flow.id, { reviewed: digest });
      await running;
      // Neither production's partners nor its endpoints wait for it.
      const late = await service.createPartner("production", { name: "Registered meanwhile" });
      await service.updatePartner("production", late.id, { active: false });
      await service.createEndpoint("production", { name: "meanwhile", kind: "local-folder" });
      letGo();
      expect((await promotion).report.passed).toBe(true);
    });

    it("checks again, once the fixtures ran, what may have changed meanwhile (#655)", async () => {
      let meanwhile = async () => {};
      const once = (change: () => Promise<unknown>) => {
        meanwhile = async () => {
          meanwhile = async () => {};
          await change();
        };
      };
      const service = await makeService({
        fixtures: {
          run: async () => {
            await meanwhile();
            return [{ name: "one line", passed: true, differences: [], error: null }];
          },
        },
      });
      const { flow, mapping, partner, productionEndpoint } = await testFlow(service);
      const taken = [{ scheme: "other" as const, qualifier: "", value: "TAKEN" }];
      // A partner that production does not have: the promotion carries it there.
      await service.updatePartner("test", partner.id, { name: "New", identifiers: taken });
      await service.updateEndpoint("production", productionEndpoint?.id ?? "", { partnerId: null });
      const check = async () => (await service.checkPromotion("test", flow.id)).digest;
      let reviewed = await check();
      // Production registers, meanwhile, another partner under the identifier of the flow's.
      once(() => service.createPartner("production", { name: "First come", identifiers: taken }));
      await expect(service.promoteFlow("test", flow.id, { reviewed })).rejects.toMatchObject({
        statusCode: 409,
        problemCode: "PROMOTION_CHANGED",
        message: expect.stringContaining("is not what you reviewed"),
      });
      const { problems } = await service.checkPromotion("test", flow.id);
      expect(problems).toEqual([
        expect.stringContaining('already names partner "First come" in production'),
      ]);
      // The chain of the flow changes, meanwhile, to a version whose fixtures did not run.
      await service.createVersion(mapping.id, mappingDocument());
      reviewed = await check();
      once(() =>
        service.updateFlow("test", flow.id, {
          mappings: [{ mappingId: mapping.id, version: 2 }],
        }),
      );
      await expect(service.promoteFlow("test", flow.id, { reviewed })).rejects.toMatchObject({
        statusCode: 409,
        problemCode: "PROMOTION_CHANGED",
        message: expect.stringMatching(/changed while its fixtures ran/),
      });
      expect(await service.listFlows("production")).toEqual([]);
      expect((await service.getVersion(mapping.id, 1)).status).toBe("draft");
    });

    it.each([
      ["a fixture fails", { expectedNumber: "PO-2" }],
      ["a field has low confidence", { confidence: "low" as const }],
    ])("refuses the promotion when %s, and changes nothing", async (_label, options) => {
      const service = await makeService();
      const { flow, mapping } = await testFlow(service, mappingDocument(options));
      const refusal = await promote(service, flow.id).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(PromotionRefused);
      const report = (refusal as PromotionRefused).report;
      expect(report.passed).toBe(false);
      expect(report.mappings[0]?.name).toBe("orders in");
      expect((await service.getVersion(mapping.id, 1)).status).toBe("draft");
      expect(await service.listFlows("production")).toEqual([]);
    });

    it("refuses the promotion when a fixture passes on a canonical side that is not valid (#537)", async () => {
      const service = await makeService();
      const document = mappingDocument();
      // The mapping gives what the fixture expects, but no order has a number as its quantity.
      document.fixtures[0] = {
        name: "a quantity as a number",
        input: {
          ...order("PO-1"),
          lines: [{ lineNumber: 1, product: { gtin: "9520000010010" }, quantity: { value: 2 } }],
        } as unknown as ReturnType<typeof order>,
        expected: { number: "PO-1", lines: [{ quantity: 2 }] },
      };
      const { flow, mapping } = await testFlow(service, document);
      const refusal = (await promote(service, flow.id).catch(
        (error: unknown) => error,
      )) as PromotionRefused;
      expect(refusal).toBeInstanceOf(PromotionRefused);
      expect(refusal.report.mappings[0]?.fixtures).toEqual([
        {
          name: "a quantity as a number",
          passed: false,
          differences: [],
          error: expect.stringMatching(
            /^FIXTURE_INVALID: input\/lines\/0\/quantity(\/value)? must .*: the input of the fixture is not a valid canonical order/,
          ),
        },
      ]);
      expect((await service.getVersion(mapping.id, 1)).status).toBe("draft");
    });

    it("refuses lenient validation, which never did anything, and says what does (#704)", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service);
      const refused = {
        statusCode: 400,
        message: expect.stringContaining("settings.overrides"),
      };
      await expect(
        service.updateFlow("test", flow.id, { validation: "lenient" }),
      ).rejects.toMatchObject(refused);
      await expect(
        service.createFlow("test", {
          partnerId: flow.partnerId,
          name: "Invoices",
          direction: "inbound",
          messageType: "INVOIC",
          messageVersion: "D.96A",
          validation: "lenient",
          mappings: flow.mappings,
        }),
      ).rejects.toMatchObject(refused);
      expect((await service.updateFlow("test", flow.id, { validation: "strict" })).validation).toBe(
        "strict",
      );
    });

    it("refuses a test indicator in a flow's envelope: the environment says it (#604)", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service);
      const envelope = outboundEnvelope;
      for (const test of [true, false]) {
        const settings = { envelope: { ...envelope, test } };
        const refused = {
          statusCode: 400,
          message: expect.stringContaining("settings.envelope.test is not a setting"),
        };
        await expect(service.updateFlow("test", flow.id, { settings })).rejects.toMatchObject(
          refused,
        );
        await expect(
          service.createFlow("test", {
            partnerId: flow.partnerId,
            name: "Invoices",
            direction: "outbound",
            messageType: "INVOIC",
            messageVersion: "D.96A",
            settings,
            mappings: flow.mappings,
          }),
        ).rejects.toMatchObject(refused);
      }
      const updated = await service.updateFlow("test", flow.id, { settings: { envelope } });
      expect(updated.settings).toEqual({ envelope });
    });

    it("keeps the partner's rules of a flow, promotes them, and refuses those that would change nothing (#711)", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service); // of D96A
      const document = (rules: Record<string, unknown>, release = "96A") => ({
        schemaVersion: 1,
        directory: { agency: "UN", version: "D", release },
        ...rules,
      });
      const overrides = [
        document({ dataElements: { "1004": { maxLength: 12 } } }),
        document({ severity: { UNKNOWN_CODE: "warning" } }),
      ];
      const settings = { overrides, format: FORMAT };
      const updated = await service.updateFlow("test", flow.id, { settings });
      expect(updated.settings).toEqual(settings);
      for (const [value, problem] of [
        [{}, "settings.overrides is a list of at most 8 documents"],
        [Array.from({ length: 9 }, () => document({})), "a list of at most 8 documents"],
        [
          [document({ dataElements: { "1004": { maxLen: 12 } } })],
          "settings.overrides[0]/dataElements/1004: ",
        ],
        [
          [...overrides, document({}, "01B")],
          "settings.overrides[2]/directory: the document is for D.01B",
        ],
        [
          [{ ...document({}), directory: { agency: "ZZ", version: "D", release: "96A" } }],
          "settings.overrides[0]/directory: the document is for D.96A (ZZ)",
        ],
      ] as const) {
        await expect(
          service.updateFlow("test", flow.id, { settings: { overrides: value } }),
        ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining(problem) });
      }
      expect((await promote(service, flow.id)).flow.settings).toEqual(settings);
    });

    it("takes the setting that lets test files into production, as true or false only (#848)", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service);
      const settings = { acceptTests: true, format: FORMAT };
      await service.updateFlow("test", flow.id, { settings });
      expect((await promote(service, flow.id)).flow.settings).toEqual(settings);
      await expect(
        service.updateFlow("test", flow.id, { settings: { acceptTests: "yes" } }),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining("settings.acceptTests is true or false"),
      });
    });

    it("refuses a way to name files that the worker does not know (#608)", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service); // inbound
      const outbound = {
        partnerId: flow.partnerId,
        name: "Invoices",
        direction: "outbound" as const,
        messageType: "INVOIC",
        messageVersion: "D.96A",
        mappings: flow.mappings,
      };
      const refused = (message: string) => ({
        statusCode: 400,
        message: expect.stringContaining(message),
      });
      // An inbound flow names the files of the ERP, and apart, the CONTRLs it sends back.
      for (const fileNames of ["per-message", "as-configured"]) {
        const settings = {
          fileNames,
          acknowledgements: { endpoint: "x", fileNames: "per-message" },
        };
        expect((await service.updateFlow("test", flow.id, { settings })).settings).toEqual(
          settings,
        );
      }
      await expect(
        service.updateFlow("test", flow.id, { settings: { fileNames: "per_message" } }),
      ).rejects.toMatchObject(refused("settings.fileNames is per-message or as-configured"));
      await expect(
        service.updateFlow("test", flow.id, {
          settings: { acknowledgements: { endpoint: "x", fileNames: "as-configured" } },
        }),
      ).rejects.toMatchObject(refused("settings.acknowledgements.fileNames is per-message"));
      // An outbound flow names its interchanges by their reference, or per message.
      for (const fileNames of ["as-configured", true]) {
        await expect(
          service.createFlow("test", { ...outbound, settings: { fileNames } }),
        ).rejects.toMatchObject(refused("settings.fileNames is per-message"));
      }
      const created = await service.createFlow("test", {
        ...outbound,
        settings: { fileNames: "per-message" },
      });
      expect(created.settings).toEqual({ fileNames: "per-message" });
    });

    it("keeps the expected parties of a flow by environment, and refuses a list the worker cannot check", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service);
      const buyer = { function: "BY", identifiers: ["9520000000011"], agency: "9" };
      const parties = { test: [buyer], production: [{ ...buyer, required: false }] };
      const settings = { parties, format: FORMAT };
      const updated = await service.updateFlow("test", flow.id, { settings });
      expect(updated.settings).toEqual(settings);
      for (const [value, problem] of [
        [[buyer], "settings.parties is an object, by environment."],
        [{ staging: [buyer] }, 'settings.parties names "staging", which is not an environment'],
        [{ test: [{ function: "BY", identifiers: [] }] }, "settings.parties.test[0].identifiers"],
      ] as const) {
        await expect(
          service.updateFlow("test", flow.id, { settings: { parties: value } }),
        ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining(problem) });
      }
      // Promotion carries them: production reads its own list.
      const { flow: promoted } = await promote(service, flow.id);
      expect(promoted.settings).toEqual(settings);
    });

    it("refuses an e-invoice format the worker could not write with, and says where", async () => {
      const service = await makeService();
      const { flow, mapping: orders } = await testFlow(service);
      const mapping = await service.createMapping({ name: "invoices in" });
      await service.createVersion(mapping.id, {
        ...mappingDocument(),
        flow: {
          direction: "inbound",
          message: { syntax: "edifact", type: "INVOIC", version: "D.96A" },
          canonical: { documentType: "invoice", schemaVersion: 1 },
        },
      });
      const invoices = [{ mappingId: mapping.id, version: 1 }];
      const format = { formatVersion: 1, format: "einvoice", syntax: "ubl" };
      const save = (mappings: readonly { mappingId: string; version: number }[], f: unknown) =>
        service.updateFlow("test", flow.id, { mappings, settings: { format: f } });
      await expect(save(invoices, format)).resolves.toMatchObject({ settings: { format } });
      // The worker reads in the mapping that it gives an invoice: the promotion shows it the same (#736).
      expect((await service.checkPromotion("test", flow.id)).problems).toEqual([]);
      await expect(
        save(invoices, { ...format, data: { parties: [{ gln: "952" }] } }),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(
          /^settings\.format is not a valid e-invoice format: \/data\/parties\/0\/gln /,
        ),
      });
      // It writes the canonical invoice itself: nothing between the two, and nothing else.
      const order = { mappingId: orders.id, version: 1 };
      for (const chain of [[order], [...invoices, order]]) {
        await expect(save(chain, format)).rejects.toMatchObject({
          statusCode: 400,
          message: expect.stringContaining("has one mapping"),
        });
      }
      // The formats of ERP files are the worker's to check, as before.
      await expect(save([order], { format: "csv" })).resolves.toMatchObject({
        settings: { format: { format: "csv" } },
      });
    });

    it("refuses the promotion when production lacks an endpoint of the flow", async () => {
      const service = await makeService();
      const { flow, productionEndpoint } = await testFlow(service);
      if (productionEndpoint === undefined) throw new Error("no endpoint");
      await service.updateEndpoint("production", productionEndpoint.id, { name: "renamed" });
      const refusal = (await promote(service, flow.id).catch(
        (error: unknown) => error,
      )) as PromotionRefused;
      expect(refusal.report.problems).toEqual([
        'Production has no endpoint named "retailer sftp": create it there first, for the partner "Retailer" (create that partner there too, if it is not).',
      ]);
    });

    it("refuses the promotion of a flow whose CONTRLs go to an endpoint production lacks (#452)", async () => {
      const service = await makeService();
      const { flow, partner, productionPartner } = await testFlow(service);
      const problems = async () =>
        ((await promote(service, flow.id).catch((error: unknown) => error)) as PromotionRefused)
          .report?.problems;
      await service.updateFlow("test", flow.id, {
        acknowledgement: "contrl",
        settings: { format: FORMAT },
      });
      expect(await problems()).toEqual([
        "The flow sends CONTRLs and names no endpoint to send them to (settings.acknowledgements.endpoint).",
      ]);
      await service.createEndpoint("test", {
        partnerId: partner.id,
        name: "retailer-contrl",
        kind: "sftp-remote",
      });
      await service.updateFlow("test", flow.id, {
        settings: { acknowledgements: { endpoint: "retailer-contrl" }, format: FORMAT },
      });
      expect(await problems()).toEqual([
        'Production has no endpoint named "retailer-contrl", where the flow sends its CONTRLs: create it there first.',
      ]);
      await service.createEndpoint("production", {
        partnerId: productionPartner.id,
        name: "retailer-contrl",
        kind: "sftp-remote",
      });
      const { flow: promoted } = await promote(service, flow.id);
      expect(promoted).toMatchObject({
        acknowledgement: "contrl",
        settings: { acknowledgements: { endpoint: "retailer-contrl" }, format: FORMAT },
      });
    });
  });

  describe(`partners per environment ${name}`, () => {
    it("keeps the partners of each environment apart, and refuses a partner of another one", async () => {
      const service = await makeService();
      const test = await service.createPartner("test", { name: "Retailer" });
      const production = await service.createPartner("production", { name: "Retailer" });
      expect((await service.listPartners("test")).map((p) => p.id)).toEqual([test.id]);
      expect((await service.listPartners("production")).map((p) => p.id)).toEqual([production.id]);
      await expect(service.createPartner("test", { name: "Retailer" })).rejects.toMatchObject({
        statusCode: 409,
      });
      await expect(
        service.updatePartner("test", production.id, { active: false }),
      ).rejects.toMatchObject({ statusCode: 404 });
      await expect(
        service.createEndpoint("production", {
          partnerId: test.id,
          name: "x",
          kind: "sftp-remote",
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
      const mapping = await service.createMapping({ name: "m" });
      await service.createVersion(mapping.id, mappingDocument());
      await expect(
        service.createFlow("test", {
          partnerId: production.id,
          name: "f",
          direction: "inbound",
          messageType: "ORDERS",
          messageVersion: "D96A",
          mappings: [{ mappingId: mapping.id, version: 1 }],
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it("carries the partner to production on promotion, or refuses when its identifier is taken there", async () => {
      const service = await makeService();
      const gln = { scheme: "gln" as const, qualifier: "14", value: "3012345678901" };
      const partner = await service.createPartner("test", { name: "Retailer", identifiers: [gln] });
      const mapping = await service.createMapping({ name: "orders in" });
      await service.createVersion(mapping.id, mappingDocument());
      const erp = { name: "erp-in", kind: "local-folder" as const };
      await service.createEndpoint("production", erp);
      const flow = await service.createFlow("test", {
        partnerId: partner.id,
        name: "Orders",
        direction: "inbound",
        messageType: "ORDERS",
        messageVersion: "D96A",
        destinationEndpointId: (await service.createEndpoint("test", erp)).id,
        settings: { format: FORMAT },
        mappings: [{ mappingId: mapping.id, version: 1 }],
      });
      // Another partner of production already has the GLN: copying would make it ambiguous.
      const other = await service.createPartner("production", {
        name: "Other",
        identifiers: [gln],
      });
      const refusal = (await promote(service, flow.id).catch(
        (error: unknown) => error,
      )) as PromotionRefused;
      expect(refusal).toBeInstanceOf(PromotionRefused);
      expect(refusal.report.problems).toEqual([
        'The identifier gln 14 3012345678901 of partner "Retailer" already names partner "Other" in production.',
      ]);
      expect((await service.listPartners("production")).map((p) => p.name)).toEqual(["Other"]);

      await service.updatePartner("production", other.id, { identifiers: [] });
      const { flow: promoted } = await promote(service, flow.id);
      const copies = await service.listPartners("production");
      const copy = copies.find((p) => p.name === "Retailer");
      expect(copy).toMatchObject({ environment: "production", identifiers: [gln] });
      expect(promoted.partnerId).toBe(copy?.id);
      // Promoting again uses the copy, and replaces the production flow.
      const again = await promote(service, flow.id);
      expect(again.flow.id).toBe(promoted.id);
      expect(await service.listPartners("production")).toHaveLength(2);
    });
  });
}

describeConfigurationService("in memory", async (options) => new ConfigurationService(options));

describe("the promotion of a flow whose chain holds a retired version (#452)", () => {
  it("is refused: production runs no retired version", async () => {
    const repository = new InMemoryConfigurationRepository();
    const service = new ConfigurationService({ repository });
    const { flow, mapping, version } = await testFlow(service);
    await repository.addVersion({
      ...version,
      status: "retired",
      promotedAt: new Date("2030-10-15T08:00:00Z"),
    });
    const refusal = (await promote(service, flow.id).catch(
      (error: unknown) => error,
    )) as PromotionRefused;
    expect(refusal.report.problems).toEqual([
      `Mapping "${mapping.name}" version 1 is retired: chain a version that is not.`,
    ]);
  });
});

describe("partners per environment over HTTP (founder decision, 4 December 2026)", () => {
  it("lets an admin of test neither see nor change a partner of production", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const root = (
      await tokens.create({ name: "root", role: "admin", environments: ["test", "production"] })
    ).secret;
    const testAdmin = (await tokens.create({ name: "test admin", role: "admin" })).secret;
    const app = buildApp({ tokens, configuration: new ConfigurationService() });
    const call = (token: string, method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
      app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${token}` },
        ...(payload === undefined ? {} : { payload }),
      });
    const gln = [{ scheme: "gln", qualifier: "14", value: "3012345678901" }];
    const production = (
      await call(root, "POST", "/environments/production/partners", {
        name: "Retailer",
        identifiers: gln,
      })
    ).json();
    const test = (
      await call(testAdmin, "POST", "/environments/test/partners", { name: "Retailer" })
    ).json();

    // Production's partners are refused to it, read or write.
    expect((await call(testAdmin, "GET", "/environments/production/partners")).statusCode).toBe(
      403,
    );
    expect(
      (
        await call(testAdmin, "PATCH", `/environments/production/partners/${production.id}`, {
          identifiers: [],
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await call(testAdmin, "POST", "/environments/production/partners", { name: "X" }))
        .statusCode,
    ).toBe(403);
    // Through test, a partner of production is not there at all.
    expect(
      (
        await call(testAdmin, "PATCH", `/environments/test/partners/${production.id}`, {
          identifiers: [],
        })
      ).statusCode,
    ).toBe(404);
    const seen = (await call(testAdmin, "GET", "/environments/test/partners")).json().items;
    expect(seen.map((p: { id: string }) => p.id)).toEqual([test.id]);

    // Production's identifiers are unchanged.
    const [after] = (await call(root, "GET", "/environments/production/partners")).json().items;
    expect(after.identifiers).toEqual(gln);
  });
});

describe("configuration over HTTP", () => {
  async function setup() {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const admin = (
      await tokens.create({ name: "admin", role: "admin", environments: ["test", "production"] })
    ).secret;
    const viewer = (
      await tokens.create({ name: "viewer", role: "viewer", environments: ["test", "production"] })
    ).secret;
    const configuration = new ConfigurationService();
    const audit = new MemoryAuditLog();
    const app = buildApp({ tokens, configuration, audit });
    const call = (
      method: "GET" | "POST" | "PATCH" | "PUT",
      url: string,
      payload?: object,
      token = admin,
    ) =>
      app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${token}` },
        ...(payload === undefined ? {} : { payload }),
      });
    const actions = async () =>
      (await audit.list({ limit: 100 })).items.map((entry) => `${entry.action} ${entry.outcome}`);
    return { app, call, admin, viewer, configuration, audit, actions };
  }

  it("lets a viewer read the configuration but not change it", async () => {
    const { call, viewer } = await setup();
    expect(
      (await call("GET", "/environments", undefined, viewer))
        .json()
        .items.map((e: { key: string }) => e.key),
    ).toEqual(["test", "production"]);
    expect((await call("GET", "/environments/test/partners", undefined, viewer)).statusCode).toBe(
      200,
    );
    expect(
      (await call("POST", "/environments/test/partners", { name: "X" }, viewer)).statusCode,
    ).toBe(403);
  });

  it("answers one record, or a page of a list, and the whole list as before (#702, #838)", async () => {
    const { call, viewer, configuration } = await setup();
    const { flow, partner, mapping } = await testFlow(configuration);
    for (const name of ["One", "Two", "Three"]) await configuration.createPartner("test", { name });
    const url = "/environments/test/partners";
    const names = (items: { name: string }[]) => items.map(({ name }) => name);
    const whole = (await call("GET", url, undefined, viewer)).json();
    expect(Object.keys(whole)).toEqual(["items"]);
    expect(names(whole.items)).toEqual(["One", "Retailer", "Three", "Two"]);
    const first = (await call("GET", `${url}?limit=3`, undefined, viewer)).json();
    expect(names(first.items)).toEqual(["One", "Retailer", "Three"]);
    const last = (await call("GET", `${url}?limit=3&cursor=${first.nextCursor}`)).json();
    expect(last).toEqual({ items: [whole.items[3]], nextCursor: null });
    expect((await call("GET", `${url}?name=Two`)).json()).toEqual({ items: [whole.items[3]] });
    for (const [at, query] of [
      ["/environments/test/flows", `?partnerId=${partner.id}&limit=1`],
      ["/environments/test/flows", `?endpointId=${flow.sourceEndpointId}&limit=1`],
      ["/environments/test/endpoints", `?partnerId=${partner.id}&limit=1`],
      ["/mappings", "?name=orders%20in&limit=1"],
    ]) {
      const page = (await call("GET", `${at}${query}`)).json();
      expect(page, at).toMatchObject({ items: [{}], nextCursor: null });
      const [item] = page.items;
      const one = await call("GET", `${at}/${item.id}`, undefined, viewer);
      expect([one.statusCode, one.json()], at).toEqual([200, item]);
      const nobody = await call("GET", `${at}/999`, undefined, viewer);
      expect(nobody.statusCode, at).toBe(404);
      expect(nobody.json().detail).toMatch(/^There is no \w+ with this id\.$/);
    }
    expect((await call("GET", `${url}/${partner.id}`, undefined, viewer)).json()).toEqual(
      whole.items[1],
    );
    expect((await call("GET", `/mappings/${mapping.id}`)).json().latestVersion).toBe(1);
    // Of another environment: not found here.
    expect((await call("GET", `/environments/production/flows/${flow.id}`)).statusCode).toBe(404);

    // A cursor is one the api gave.
    const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    for (const made of [
      "x",
      cursor("x"),
      cursor([1, "a"]),
      cursor(["0", "a"]),
      cursor(["1", "a\u0000"]),
      cursor(["1", "\ud800"]),
      cursor(["9".repeat(30), "a"]),
      cursor(["1", ""]),
      cursor(["1", "a", "b"]),
    ]) {
      const refused = await call("GET", `${url}?limit=1&cursor=${made}`);
      expect([refused.statusCode, refused.json().detail], made).toEqual([
        400,
        "cursor: this is not the nextCursor of a page of this list.",
      ]);
    }
    for (const limit of ["0", "101", "-1", "1e1", "a"]) {
      expect((await call("GET", `${url}?limit=${limit}`)).statusCode, limit).toBe(400);
    }
  });

  it("masks the addresses of one endpoint as those of the list (#469)", async () => {
    const { call, viewer, configuration } = await setup();
    const { id } = await configuration.createEndpoint("test", {
      name: "hook",
      kind: "http-webhook",
      settings: { url: "https://erp.example.com/hooks/abc" },
    });
    const url = (answer: { json(): { settings: { url: string } } }) => answer.json().settings.url;
    expect(url(await call("GET", `/environments/test/endpoints/${id}`))).toBe(
      "https://erp.example.com/hooks/abc",
    );
    expect(url(await call("GET", `/environments/test/endpoints/${id}`, undefined, viewer))).toBe(
      "https://erp.example.com/…",
    );
  });

  it("shows and sets the numbers of a partner's interchanges (#784)", async () => {
    const { call, viewer, audit } = await setup();
    const { id } = (
      await call("POST", "/environments/test/partners", { name: "Sample Retail" })
    ).json();
    const url = `/environments/test/partners/${id}/numbering`;
    expect((await call("GET", url, undefined, viewer)).json()).toEqual({
      prefix: "",
      width: 0,
      next: 1,
      nextReference: "1",
      state: "unset",
    });
    const numbering = { prefix: "IC", width: 6, next: 4712 };
    expect((await call("PUT", url, numbering, viewer)).statusCode).toBe(403);
    const set = await call("PUT", url, numbering);
    expect([set.statusCode, set.json()]).toEqual([
      200,
      { ...numbering, nextReference: "IC004712", state: "set" },
    ]);
    const [entry] = (await audit.list({ limit: 1 })).items;
    expect(entry).toMatchObject({
      action: "partner.numbering",
      environment: "test",
      targetId: id,
      details: { name: "Sample Retail", ...numbering },
    });
    for (const wrong of [
      { ...numbering, prefix: "ic" },
      { ...numbering, prefix: "ABCDEFGHI" },
      { ...numbering, width: 15 },
      { ...numbering, next: 0 },
      { ...numbering, next: 100_000_000_000_000 },
      { ...numbering, next: 1_000_000 },
      { width: 6 },
    ]) {
      expect((await call("PUT", url, wrong)).statusCode, JSON.stringify(wrong)).toBe(400);
    }
    expect((await call("GET", url)).json().nextReference).toBe("IC004712");
  });

  it("creates a partner, an endpoint, a mapping version and a flow, then promotes it", async () => {
    const { call, actions } = await setup();
    const partner = (
      await call("POST", "/environments/test/partners", {
        name: "Retailer",
        identifiers: [{ scheme: "gln", qualifier: "14", value: "3012345678901" }],
      })
    ).json();
    expect(partner.environment).toBe("test");
    for (const environment of ["test", "production"]) {
      // Production does not have the partner yet: its endpoint is created without one.
      const created = await call("POST", `/environments/${environment}/endpoints`, {
        ...(environment === "test" ? { partnerId: partner.id } : {}),
        name: "drop",
        kind: "sftp-folder",
        settings: { folder: "/in" },
      });
      expect(created.statusCode).toBe(201);
    }
    const [endpoint] = (await call("GET", "/environments/test/endpoints")).json().items;
    const mapping = (await call("POST", "/mappings", { name: "orders" })).json();
    const version = await call("POST", `/mappings/${mapping.id}/versions`, {
      document: mappingDocument(),
    });
    expect(version.statusCode).toBe(201);
    expect(version.json()).toMatchObject({ version: 1, status: "draft" });
    expect((await call("GET", "/mappings")).json().items[0].latestVersion).toBe(1);

    const flow = await call("POST", "/environments/test/flows", {
      partnerId: partner.id,
      name: "Orders",
      direction: "inbound",
      messageType: "ORDERS",
      messageVersion: "D96A",
      sourceEndpointId: endpoint.id,
      destinationEndpointId: endpoint.id,
      settings: { format: FORMAT },
      mappings: [{ mappingId: mapping.id, version: 1 }],
    });
    expect(flow.statusCode).toBe(201);
    const url = `/environments/test/flows/${flow.json().id}/promotion`;
    // The promotion names the report that was read, and no other.
    expect((await call("POST", url, {})).statusCode).toBe(400);
    const stale = await call("POST", url, { reviewed: "0".repeat(64) });
    expect([stale.statusCode, stale.json().code]).toEqual([409, "PROMOTION_CHANGED"]);
    const reviewed = (await call("POST", `${url}/check`)).json().digest;
    const promoted = await call("POST", url, { reviewed });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json().flow.environment).toBe("production");
    // The partner reached production with the flow: a copy of its own, identifiers included.
    const [copied] = (await call("GET", "/environments/production/partners")).json().items;
    expect(copied).toMatchObject({
      environment: "production",
      name: "Retailer",
      identifiers: partner.identifiers,
    });
    expect(copied.id).not.toBe(partner.id);
    expect(promoted.json().flow.partnerId).toBe(copied.id);
    expect((await call("GET", `/mappings/${mapping.id}/versions/1`)).json().status).toBe(
      "promoted",
    );
    // The promotion in both environments, and the partner it created in production (#696).
    expect(await actions()).toEqual([
      "partner.create success",
      // The endpoint that waited there for the partner (#781).
      "endpoint.update success",
      "flow.promote success",
      "flow.promote success",
      // Asked for with another report.
      "flow.promote refused",
      "flow.create success",
      "mapping-version.create success",
      "mapping.create success",
      "endpoint.create success",
      "endpoint.create success",
      "partner.create success",
    ]);
  });

  it("refuses a promotion whose fixtures fail with 422 and the report", async () => {
    const { call, configuration, audit } = await setup();
    const { flow } = await testFlow(configuration, mappingDocument({ expectedNumber: "other" }));
    const { digest: reviewed } = await configuration.checkPromotion("test", flow.id);
    const response = await call("POST", `/environments/test/flows/${flow.id}/promotion`, {
      reviewed,
    });
    expect(response.statusCode).toBe(422);
    // A refused promotion is in the audit log too, with counts rather than the report.
    expect((await audit.list({ limit: 1 })).items[0]).toMatchObject({
      action: "flow.promote",
      outcome: "refused",
      environment: "test",
      targetId: flow.id,
      details: { problems: 0, failingFixtures: 1, lowConfidenceFields: 0 },
    });
    expect(response.headers["content-type"]).toMatch(/^application\/problem\+json/);
    const fixture = response.json().promotion.mappings[0].fixtures[0];
    expect(fixture).toMatchObject({ name: "one line", passed: false });
  });

  it("answers 400 for a mapping document that does not follow the contract", async () => {
    const { call } = await setup();
    const mapping = (await call("POST", "/mappings", { name: "bad" })).json();
    const response = await call("POST", `/mappings/${mapping.id}/versions`, {
      document: { name: "x" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().detail).toMatch(/contracts\/mapping/);
  });

  it("takes a version as the mapping file in YAML, checked as the JSON body is", async () => {
    const { app, call, admin, viewer, actions } = await setup();
    const mapping = (await call("POST", "/mappings", { name: "orders" })).json();
    const send = (body: string, token = admin) =>
      app.inject({
        method: "POST",
        url: `/mappings/${mapping.id}/versions`,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/yaml" },
        payload: body,
      });
    const created = await send(stringify(mappingDocument()));
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ version: 1, status: "draft" });
    // The same document as the JSON body would have made.
    expect((await call("GET", `/mappings/${mapping.id}/versions/1`)).json().document).toEqual(
      mappingDocument(),
    );
    expect(await actions()).toContain("mapping-version.create success");
    // Checked the same way: a document off the contract is refused.
    const off = await send("name: x\n");
    expect(off.statusCode).toBe(400);
    expect(off.json().detail).toMatch(/contracts\/mapping/);
    // A body that is not YAML: where it is wrong, never what it says (ADR 14).
    const broken = await send("formatVersion: 1\nname: [never-quoted\n");
    expect(broken.statusCode).toBe(400);
    expect(broken.json().detail).toMatch(/line \d+, column \d+/);
    expect(broken.json().detail).not.toContain("never-quoted");
    // Each guard, on a mapping that is otherwise right, refuses it with its own reason.
    const valid = stringify(mappingDocument());
    for (const [defect, reason] of [
      ["name: again\n", /DUPLICATE_KEY/],
      ["---\nname: other\n", /several YAML documents/],
      ["__proto__: {}\n", /may not have/],
      ["constructor:\n  prototype: {}\n", /may not have/],
      [
        `anchor: &a [x, x]\nlots: [${Array.from({ length: 101 }, () => "*a").join(", ")}]\n`,
        /too many aliases/,
      ],
      ["extra: !!binary AAAA\n", /values that JSON cannot/],
      ["extra: .inf\n", /values that JSON cannot/],
      ["extra: !unknown tag\n", /TAG_RESOLVE_FAILED/],
    ] as const) {
      const refused = await send(`${valid}${defect}`);
      expect(refused.statusCode, defect).toBe(400);
      expect(refused.json().detail, defect).toMatch(reason);
    }
    // A hundred copies of a large list, in a body of 100 KB: refused before anything walks them.
    const large = `anchor: &a [${"0,".repeat(50_000)}0]\nlots: [${Array.from({ length: 99 }, () => "*a").join(", ")}]\n`;
    const began = performance.now();
    const refusedLarge = await send(`${valid}${large}`);
    expect(refusedLarge.statusCode).toBe(400);
    expect(refusedLarge.json().detail).toMatch(/more than 5 MiB once its aliases are written out/);
    expect(performance.now() - began).toBeLessThan(5_000);
    // Nested deeper than a request may: said as such, by the reader or by the check of every body.
    for (const levels of [300, 5_000]) {
      const deep = await send(`${valid}deep: ${"[".repeat(levels)}${"]".repeat(levels)}\n`);
      expect(deep.statusCode, `${levels} levels`).toBe(400);
    }
    // A key is what it becomes in the value: the second of these would replace the first.
    const lookup = await send(`${valid}lookups:\n  units:\n    1: a\n    "1": b\n`);
    expect(lookup.json().detail).toMatch(/DUPLICATE_KEY\), at line \d+, column 5/);
    // As many aliases as allowed are read (here refused for the key the contract does not know).
    const allowed = await send(
      `${valid}anchor: &a [x]\nlots: [${Array.from({ length: 99 }, () => "*a").join(", ")}]\n`,
    );
    expect(allowed.json().detail).toMatch(/contracts\/mapping/);
    // An empty body is no document.
    expect((await send("")).statusCode).toBe(400);
    // Only an administrator adds a version, whatever the body.
    expect((await send(stringify(mappingDocument()), viewer)).statusCode).toBe(403);
  });

  it("bounds what checking a mapping costs, in JSON and in YAML alike", async () => {
    const { app, call, admin } = await setup();
    const mapping = (await call("POST", "/mappings", { name: "large" })).json();
    const send = (type: string, body: string) =>
      app.inject({
        method: "POST",
        url: `/mappings/${mapping.id}/versions`,
        headers: { authorization: `Bearer ${admin}`, "content-type": type },
        payload: body,
      });
    const both = async (document: unknown) => [
      await send("application/json", JSON.stringify({ document })),
      await send("application/yaml", JSON.stringify(document)),
    ];
    const many = (n: number, field: unknown) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, field]));
    let nested: unknown = {};
    for (let i = 0; i < 150; i++) nested = { a: nested };
    const started = Date.now();
    for (const [document, reason] of [
      [{ ...mappingDocument(), fields: many(30_000, { expression: "1" }) }, /2000 fields/],
      [
        { ...mappingDocument(), fields: many(30_000, { wrong: 1 }) },
        /contracts\/mapping: \/fields/,
      ],
      [
        { ...mappingDocument(), fields: { a: { expression: `1${" + 1".repeat(10_000)}` } } },
        /more than 1000 characters/,
      ],
    ] as const) {
      for (const response of await both(document)) {
        expect(response.statusCode).toBe(400);
        expect(response.json().detail).toMatch(reason);
      }
    }
    const fixture = { name: "deep", input: { a: nested, b: [[nested]] }, expected: {} };
    for (const response of await both({ ...mappingDocument(), fixtures: [fixture] })) {
      expect(response.statusCode).toBe(201);
    }
    const levels = 100_000;
    const deep = `{"document":{"a":${"[".repeat(levels)}${"]".repeat(levels)}}}`;
    const refused = await send("application/json", deep);
    expect(refused.statusCode).toBe(400);
    expect(JSON.stringify(refused.json().errors)).toMatch(/nests deeper than 200 levels/);
    // A lookup table of 60,000 keys: comparing each with the others took a quarter of a minute.
    const table = Array.from({ length: 60_000 }, (_, i) => `    k${i}: v`).join("\n");
    const large = await send(
      "application/yaml",
      `${stringify(mappingDocument())}lookups:\n  codes:\n${table}\n`,
    );
    expect(large.statusCode).toBe(201);
    expect(Date.now() - started).toBeLessThan(40_000);
    // A file in YAML is a megabyte at most.
    const file = `${stringify(mappingDocument())}# ${"x".repeat(1024 * 1024)}\n`;
    const tooLarge = await send("application/yaml", file);
    expect(tooLarge.statusCode).toBe(413);
    expect(tooLarge.json().detail).toMatch(/at most 1 MiB/);
  }, 90_000);

  it("answers 404 for an unknown environment or partner, and 409 for flows in production", async () => {
    const { call } = await setup();
    // An environment no token has is refused before anything is looked up (#274: fail closed).
    expect((await call("GET", "/environments/staging/flows")).statusCode).toBe(403);
    expect(
      (await call("PATCH", "/environments/test/partners/999", { active: false })).statusCode,
    ).toBe(404);
    const response = await call("POST", "/environments/production/flows", {
      partnerId: "1",
      name: "x",
      direction: "inbound",
      messageType: "ORDERS",
      messageVersion: "D96A",
      mappings: [],
    });
    expect(response.statusCode).toBe(409);
  });
});

describe("fixtures that would harm the api", () => {
  /** A mapping whose fixture makes a regular expression backtrack without end. */
  function runaway() {
    const document = mappingDocument();
    document.fields.number.expression = "$match(documentNumber, /(a+)+$/) ? 'x' : 'y'";
    document.fixtures[0] = {
      name: "backtracking",
      input: order(`${"a".repeat(40)}!`),
      expected: { number: "y", lines: [{ quantity: 2 }] },
    };
    return document;
  }

  it("stop a runaway expression in its worker (TIMEOUT) while the api keeps answering", async () => {
    const fixtures = new PooledFixtureRunner({ timeoutMs: 300 });
    const service = new ConfigurationService({ fixtures });
    const app = buildApp({ configuration: service });
    onTestFinished(() => app.close());
    const { flow } = await testFlow(service, runaway());

    let refused = false;
    const promotion = promote(service, flow.id).catch((error: unknown) => {
      refused = true;
      return error;
    });
    const health = await app.inject("/healthz");
    expect(health.statusCode).toBe(200);
    // While the expression ran: its time was not up.
    expect(refused).toBe(false);

    const refusal = (await promotion) as PromotionRefused;
    expect(refusal).toBeInstanceOf(PromotionRefused);
    expect(refusal.report.mappings[0]?.fixtures[0]?.error).toMatch(/^TIMEOUT/);
  }, 15_000);

  it("end their own process when they fill its memory (OUT_OF_MEMORY), never that of the api", async () => {
    const fixtures = new PooledFixtureRunner({ timeoutMs: 20_000, memoryMb: 24 });
    onTestFinished(() => fixtures.close());
    const document = mappingDocument();
    document.fields.number.expression = "$count($keys($merge([1..999999].{$string($): 1})))";
    expect((await fixtures.run(document))[0]?.error).toMatch(/^OUT_OF_MEMORY/);
    expect((await fixtures.run(mappingDocument()))[0]?.passed).toBe(true);
  }, 60_000);

  it("stop after their time together: those left are failures, never passes", async () => {
    const fixtures = new PooledFixtureRunner({ timeoutMs: 200, budgetMs: 100 });
    onTestFinished(() => fixtures.close());
    const document = runaway();
    const [slow] = document.fixtures;
    const [quick] = mappingDocument().fixtures;
    const results = await fixtures.run({
      ...document,
      fixtures: [slow, { ...quick, name: "left" }],
    });
    expect(results[0]?.error).toMatch(/^TIMEOUT/);
    expect(results[1]).toEqual({
      name: "left",
      passed: false,
      differences: [],
      error: "Not run: the fixtures before it took more than 0.1 seconds.",
    });
  }, 15_000);

  it("refuse more promotions than the runner takes at once with 503", async () => {
    const fixtures = new PooledFixtureRunner({ timeoutMs: 300, maxPending: 1 });
    onTestFinished(() => fixtures.close());
    const slow = fixtures.run(runaway());
    await expect(fixtures.run(mappingDocument())).rejects.toBeInstanceOf(FixturesBusy);
    expect((await slow)[0]?.error).toMatch(/^TIMEOUT/);
    expect(new FixturesBusy().statusCode).toBe(503);
  }, 15_000);

  it("keep a place for the fixtures of a promotion: runs by hand take the others only (#469)", async () => {
    const fixtures = new PooledFixtureRunner({ timeoutMs: 300, maxPending: 2 });
    onTestFinished(() => fixtures.close());
    const document = runaway();
    const input = document.fixtures[0]?.input;
    const slow = fixtures.runInput(document, input);
    await expect(fixtures.runInput(mappingDocument(), input)).rejects.toBeInstanceOf(FixturesBusy);
    // The promotion still has its place.
    const promotion = fixtures.run(mappingDocument());
    expect((await slow).ok).toBe(false);
    expect((await promotion)[0]?.passed).toBe(true);
  }, 15_000);
});

describe("checkPromotion", () => {
  it("answers the report of the gate and changes nothing, passed or not", async () => {
    const service = new ConfigurationService();
    const passing = await testFlow(service);
    const report = await service.checkPromotion("test", passing.flow.id);
    expect(report.passed).toBe(true);
    expect(report.mappings[0]?.fixtures[0]?.passed).toBe(true);
    expect((await service.getVersion(passing.mapping.id, 1)).status).toBe("draft");
    expect(await service.listFlows("production")).toEqual([]);

    const failing = new ConfigurationService();
    const { flow } = await testFlow(failing, mappingDocument({ confidence: "low" }));
    const refused = await failing.checkPromotion("test", flow.id);
    expect(refused).toMatchObject({ passed: false });
    expect(refused.mappings[0]?.lowConfidence).toEqual(["number"]);
  });

  it("is refused for a production flow, and over HTTP for a viewer", async () => {
    const service = new ConfigurationService();
    const { flow } = await testFlow(service);
    await expect(service.checkPromotion("production", flow.id)).rejects.toMatchObject({
      statusCode: 409,
    });
    const tokens = new TokenService(new InMemoryTokenRepository());
    const viewer = (await tokens.create({ name: "v", role: "viewer" })).secret;
    const admin = (
      await tokens.create({ name: "a", role: "admin", environments: ["test", "production"] })
    ).secret;
    // The check reads production: an admin of test alone is refused (#274).
    const testAdmin = (await tokens.create({ name: "t", role: "admin" })).secret;
    const app = buildApp({ tokens, configuration: service });
    onTestFinished(() => app.close());
    const url = `/environments/test/flows/${flow.id}/promotion/check`;
    const asTestAdmin = await app.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${testAdmin}` },
    });
    expect(asTestAdmin.statusCode).toBe(403);
    const asViewer = await app.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${viewer}` },
    });
    expect(asViewer.statusCode).toBe(403);
    const asAdmin = await app.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${admin}` },
    });
    expect(asAdmin.statusCode).toBe(200);
    expect(asAdmin.json().passed).toBe(true);
  });
});

describe("the direction of an archived file, from the configured endpoints", () => {
  it("is outbound for an endpoint of the ERP, inbound for a partner's, and sends the parse job", async () => {
    const configuration = new ConfigurationService();
    const partner = await configuration.createPartner("test", { name: "Retailer" });
    const erp = await configuration.createEndpoint("test", {
      name: "erp out",
      kind: "local-folder",
    });
    const sftp = await configuration.createEndpoint("test", {
      partnerId: partner.id,
      name: "retailer sftp",
      kind: "sftp-remote",
    });
    const archive = new MemoryIntakeArchive();
    const queue = new MemoryProcessingQueue();
    const intake = new IntakeService({ archive, queue, endpoints: configuration });
    const bytes = new TextEncoder().encode("order;1");
    const { sha256, size } = await archive.put(bytes);
    const at = new Date("2026-12-01T02:00:00Z");
    const fromErp = await intake.receiveArchived({
      environment: "test",
      sha256,
      size,
      receivedAt: at,
      idempotencyKey: "erp-1",
      endpointId: erp.id,
    });
    expect(fromErp.message).toMatchObject({ direction: "outbound", partnerId: null });
    const fromPartner = await intake.receiveArchived({
      environment: "test",
      sha256,
      size,
      receivedAt: at,
      idempotencyKey: "sftp-1",
      endpointId: sftp.id,
    });
    expect(fromPartner.message).toMatchObject({ direction: "inbound", partnerId: partner.id });
    expect(queue.sent.map((sent) => sent.job.type)).toEqual(["message.parse", "message.parse"]);
    // An endpoint of production is not one of test.
    expect(await configuration.endpoint("production", erp.id)).toBeUndefined();
    expect(await configuration.endpoint("staging", erp.id)).toBeUndefined();
  });
});

/*
 * The same gate with the fixtures run by the real translator (services/translator), through its REST
 * interface and an archive that the two share: the api runs no mapping itself.
 */
describe("fixtures run in the translator", () => {
  async function translator() {
    const archive = memoryArchive();
    const replica = await startReplica(archive);
    onTestFinished(() => replica.stop());
    const runner = new TranslatorFixtureRunner({ url: replica.base, archive, retryDelayMs: 1 });
    return { archive, replica, runner };
  }

  it("give the results of the local pool, a failed expectation included", async () => {
    const { runner } = await translator();
    expect(await runner.run(mappingDocument())).toEqual([
      { name: "one line", passed: true, differences: [], error: null },
    ]);
    const [failed] = await runner.run(mappingDocument({ expectedNumber: "PO-2" }));
    expect(failed?.passed).toBe(false);
    expect(failed?.differences).toEqual(['number: expected "PO-2", got "PO-1"']);
  });

  it("report a runaway expression as the translator stops it (TIMEOUT), as the local pool does", async () => {
    const { runner } = await translator();
    const document = mappingDocument();
    document.fields.number.expression = "$match(documentNumber, /(a+)+$/) ? 'x' : 'y'";
    document.fixtures[0] = {
      name: "backtracking",
      input: order(`${"a".repeat(40)}!`),
      expected: { number: "y", lines: [{ quantity: 2 }] },
    };
    const [result] = await runner.run(document);
    expect(result?.passed).toBe(false);
    expect(result?.error).toMatch(/^TIMEOUT/);
  }, 15_000);

  it("promote a flow: the translator wrote the output of the fixture, the api mapped nothing", async () => {
    const { archive, runner } = await translator();
    const service = new ConfigurationService({ fixtures: runner });
    const { flow } = await testFlow(service);
    const promoted = await promote(service, flow.id);
    expect(promoted.flow.environment).toBe("production");
    // The output of the mapping is a file of the archive, written by the translator.
    const outputs = [...archive.files.values()].map((bytes) =>
      JSON.parse(new TextDecoder().decode(bytes)),
    );
    expect(outputs).toContainEqual({ number: "PO-1", lines: [{ quantity: 2 }] });
  });

  it("answer 503, with the reason, when the translator is down, and promote nothing", async () => {
    const down = new TranslatorFixtureRunner({
      url: "http://127.0.0.1:1",
      archive: memoryArchive(),
      attempts: 1,
    });
    const tokens = new TokenService(new InMemoryTokenRepository());
    // A promotion writes to production: the token needs both environments (#361).
    const admin = (
      await tokens.create({ name: "admin", role: "admin", environments: ["test", "production"] })
    ).secret;
    const repository = new InMemoryConfigurationRepository();
    const configuration = new ConfigurationService({ repository, fixtures: down });
    const app = buildApp({ tokens, configuration });
    onTestFinished(() => app.close());
    const { flow } = await testFlow(configuration);
    const headers = { authorization: `Bearer ${admin}` };

    // The digest needs no fixture: a check by an api whose fixtures run gives the same.
    const { digest: reviewed } = await new ConfigurationService({
      repository,
      fixtures: { run: async () => [] },
    }).checkPromotion("test", flow.id);
    for (const url of [
      `/environments/test/flows/${flow.id}/promotion`,
      `/environments/test/flows/${flow.id}/promotion/check`,
    ]) {
      const response = await app.inject({
        method: "POST",
        url,
        headers,
        ...(url.endsWith("/check") ? {} : { payload: { reviewed } }),
      });
      expect(response.statusCode, url).toBe(503);
      expect(response.headers["content-type"]).toMatch(/^application\/problem\+json/);
      expect(response.json().detail).toMatch(
        /The translator cannot run the fixtures, so nothing is promoted: it cannot be reached/,
      );
    }
    expect(await configuration.listFlows("production")).toEqual([]);
  });
});

describe("the flows saved before the partner of an endpoint was compared (#679, #781)", () => {
  /** A flow of production and its test flow, and what an earlier version let in beside them. */
  async function before() {
    const repository = new InMemoryConfigurationRepository();
    const service = new ConfigurationService({ repository });
    const { mapping, partner, productionPartner, flow: orders } = await testFlow(service);
    const made = async (environment: string, name: string, partnerId: string | null = null) =>
      service.createEndpoint(environment, { name, kind: "local-folder", partnerId });
    const outbound = async (environment: string, name: string, partnerId: string, source: string) =>
      ({
        ...orders,
        id: await repository.nextId(),
        environment,
        name,
        partnerId,
        direction: "outbound",
        messageType: "DESADV",
        sourceEndpointId: source,
        destinationEndpointId: (await service.listEndpoints(environment)).find(
          ({ name }) => name === "erp-in",
        )?.id,
        settings: { format: FORMAT, envelope: outboundEnvelope },
        mappings: [{ mappingId: mapping.id, version: 1 }],
      }) as Flow;
    return { repository, service, partner, productionPartner, orders, made, outbound };
  }

  it("does not stop the flow that takes the files of an endpoint while another waits for them", async () => {
    const { repository, service, partner, productionPartner, made, outbound } = await before();
    const other = await service.createPartner("production", { name: "Other" });
    const erp = await made("production", "erp");
    const first = await outbound("production", "First", productionPartner.id, erp.id);
    const second = await outbound("production", "Second", other.id, erp.id);
    for (const flow of [first, second]) await repository.saveFlow(flow);
    const set = (flow: Flow, enabled: boolean) =>
      service.updateFlow("production", flow.id, { enabled });
    const taken = {
      statusCode: 409,
      problemCode: "SOURCE_TAKEN",
      message: expect.stringContaining(`Flow ${second.id} (Second) is for the files`),
    };
    await expect(set(first, false)).rejects.toMatchObject(taken);

    // One that a promotion moves to another endpoint says what it leaves.
    const inTest = await made("test", "erp");
    const mine = await outbound("test", "First", partner.id, inTest.id);
    const check = () => service.checkPromotion("test", mine.id);
    await made("production", "erp-first");
    const own = await made("test", "erp-first");
    await repository.saveFlow({ ...mine, sourceEndpointId: own.id });
    expect(await check()).toMatchObject({
      problems: [],
      warnings: [expect.stringMatching(/^The flow "Second" takes the files of the endpoint "erp"/)],
    });

    // The one that never ran stops: nothing changes for the files. Then the first is alone.
    expect((await set(second, false)).enabled).toBe(false);
    expect((await set(first, false)).enabled).toBe(false);

    // With the endpoint turned off, nothing comes in for anyone.
    for (const flow of [first, second]) await repository.saveFlow(flow);
    await service.updateEndpoint("production", erp.id, { enabled: false });
    expect((await set(first, false)).enabled).toBe(false);
  });

  it("neither starts nor promotes a flow that sends to an endpoint of another partner", async () => {
    const { repository, service, partner, made, outbound } = await before();
    const other = { name: "Other" };
    const theirs = [];
    for (const environment of ["test", "production"]) {
      const { id } = await service.createPartner(environment, other);
      theirs.push(await made(environment, "b-out", id));
      await made(environment, "erp");
    }
    const source = (await service.listEndpoints("test")).find(({ name }) => name === "erp");
    const flow = {
      ...(await outbound("test", "Invoices", partner.id, source?.id ?? "")),
      destinationEndpointId: theirs[0]?.id ?? null,
    };
    await repository.saveFlow(flow);
    const report = await service.checkPromotion("test", flow.id);
    expect(report.problems).toEqual([
      'The endpoint "b-out" of test is of the partner "Other", and the flow is for another partner: give the flow an endpoint of its partner, or of the ERP.',
    ]);
    // It can still be changed, and stopped, but not started again.
    await service.updateFlow("test", flow.id, { name: "Renamed" });
    await service.updateFlow("test", flow.id, { enabled: false });
    await expect(service.updateFlow("test", flow.id, { enabled: true })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("(b-out) is of another partner"),
    });
  });

  it("sends no CONTRL to an endpoint of another partner", async () => {
    const { repository, service, partner, productionPartner, orders, made } = await before();
    const ids: string[] = [];
    for (const environment of ["test", "production"]) {
      const { id } = await service.createPartner(environment, { name: "Other" });
      await made(environment, "b-out", id);
      ids.push(id);
    }
    const contrl = (endpoint: string) => ({
      acknowledgement: "contrl" as const,
      settings: { acknowledgements: { endpoint }, format: FORMAT },
    });
    const refused = {
      statusCode: 400,
      message: expect.stringContaining("(b-out) is of another partner"),
    };
    await expect(service.updateFlow("test", orders.id, contrl("b-out"))).rejects.toMatchObject(
      refused,
    );
    // The api lets through the name of an endpoint that is not there yet: the promotion looks.
    await service.updateFlow("test", orders.id, contrl("a-out"));
    const check = async () => (await service.checkPromotion("test", orders.id)).problems;
    const there = await made("production", "a-out", ids[1]);
    expect(await check()).toEqual([
      expect.stringMatching(/^The endpoint "a-out" is of the partner "Other" in production/),
    ]);
    await service.updateEndpoint("production", there.id, { partnerId: productionPartner.id });
    expect(await check()).toEqual([]);
    // An endpoint a flow sends its CONTRLs to does not change hands either.
    const here = await made("test", "a-out", partner.id);
    await expect(
      service.updateEndpoint("test", here.id, { partnerId: ids[0] ?? null }),
    ).rejects.toMatchObject({ statusCode: 409 });
    // Saved before: the promotion says so.
    await repository.saveFlow({ ...orders, ...contrl("b-out") });
    expect(await check()).toEqual([
      expect.stringMatching(/^The endpoint "b-out" of test is of the partner "Other"/),
    ]);
  });
});
