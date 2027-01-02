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
  canonicalJson,
  checkMappingDocument,
  documentSha256,
  FixturesBusy,
  PooledFixtureRunner,
} from "./mappings.ts";
import { InMemoryConfigurationRepository } from "./repository.ts";
import { ConfigurationService, PromotionRefused } from "./service.ts";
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
    const { flow: promoted } = await service.promoteFlow("test", flow.id);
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
      settings: { envelope: { ...outboundEnvelope, test: true }, fileNames: "per-message" },
    });
    await service.updateFlow("test", flow.id, { name: "Renamed" });
    const { flow: promoted } = await service.promoteFlow("test", flow.id);
    expect(promoted).toMatchObject({ name: "Renamed", environment: "production" });
    expect(promoted.settings).toEqual({ envelope: outboundEnvelope, fileNames: "per-message" });
  });
});

/**
 * A test flow with one mapping and two endpoints, ready to promote. The partner exists in both
 * environments, as two partners with the same name.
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
  }
  const flow = await service.createFlow("test", {
    partnerId: partner.id,
    name: "Orders from the retailer",
    direction: "inbound",
    messageType: "ORDERS",
    messageVersion: "D96A",
    sourceEndpointId: endpoints[0]?.id ?? null,
    mappings: [{ mappingId: mapping.id, version: version.version }],
  });
  return { partner, productionPartner, mapping, version, flow, productionEndpoint: endpoints[1] };
}

/**
 * The behaviour of the configuration, whatever keeps it: in memory here, on PostgreSQL in
 * storage/configuration.test.ts.
 */
export function describeConfigurationService(
  name: string,
  makeService: () => Promise<ConfigurationService>,
) {
  describe(`ConfigurationService ${name}`, () => {
    it("numbers the versions of a mapping", async () => {
      const service = await makeService();
      const mapping = await service.createMapping({ name: "m" });
      expect((await service.createVersion(mapping.id, mappingDocument())).version).toBe(1);
      expect((await service.createVersion(mapping.id, mappingDocument())).version).toBe(2);
      expect(await service.latestVersion(mapping.id)).toBe(2);
    });

    it("finds no partner or endpoint for an id that can name no row (#480)", async () => {
      const service = await makeService();
      const partner = await service.createPartner("test", { name: "Sample Retail" });
      expect(await service.partner("test", partner.id)).toBe(true);
      // Past a bigint, or the same number written another way: no query, no 500, and never the
      // partner under a second string (the intake locks and counts a partner by its id).
      for (const id of ["99999999999999999999", "9223372036854775808", `0${partner.id}`, "0", ""]) {
        expect(await service.partner("test", id), id).toBe(false);
        expect(await service.endpoint("test", id), id).toBeUndefined();
      }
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
      expect(keys((await service.listVersions(mapping.id))[0]?.document)).toEqual(written);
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

    it("refuses to create or change a flow in production", async () => {
      const service = await makeService();
      const { flow, partner } = await testFlow(service);
      const input = { ...flow, partnerId: partner.id };
      await expect(service.createFlow("production", input)).rejects.toMatchObject({
        statusCode: 409,
      });
      await expect(
        service.updateFlow("production", flow.id, { enabled: false }),
      ).rejects.toMatchObject({
        statusCode: 409,
      });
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
      const { flow: promoted, report } = await service.promoteFlow("test", flow.id);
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
      const again = await service.promoteFlow("test", flow.id);
      expect(again.flow.id).toBe(promoted.id);
      expect((await service.listFlows("production"))[0]?.name).toBe("Orders, renamed");
    });

    it.each([
      ["a fixture fails", { expectedNumber: "PO-2" }],
      ["a field has low confidence", { confidence: "low" as const }],
    ])("refuses the promotion when %s, and changes nothing", async (_label, options) => {
      const service = await makeService();
      const { flow, mapping } = await testFlow(service, mappingDocument(options));
      const refusal = await service.promoteFlow("test", flow.id).catch((error: unknown) => error);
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
      const refusal = (await service
        .promoteFlow("test", flow.id)
        .catch((error: unknown) => error)) as PromotionRefused;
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
      const updated = await service.updateFlow("test", flow.id, { settings: { overrides } });
      expect(updated.settings).toEqual({ overrides });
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
      expect((await service.promoteFlow("test", flow.id)).flow.settings).toEqual({ overrides });
    });

    it("takes the setting that lets test files into production, as true or false only (#848)", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service);
      const settings = { acceptTests: true };
      await service.updateFlow("test", flow.id, { settings });
      expect((await service.promoteFlow("test", flow.id)).flow.settings).toEqual(settings);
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
      const updated = await service.updateFlow("test", flow.id, { settings: { parties } });
      expect(updated.settings).toEqual({ parties });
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
      const { flow: promoted } = await service.promoteFlow("test", flow.id);
      expect(promoted.settings).toEqual({ parties });
    });

    it("refuses a flow whose ERP files no delivery would take, naming the setting and the rule (#637)", async () => {
      const service = await makeService();
      const { flow } = await testFlow(service);
      const json = (outputName: unknown) => ({ format: { format: "json" }, outputName });
      const csv = { format: { format: "csv", files: [{ name: "orders.csv" }, { name: "a/b" }] } };
      for (const [settings, problem] of [
        [json("orders: daily.json"), "settings.outputName cannot name a file that is delivered"],
        [csv, "settings.format.files[1].name cannot name a file that is delivered"],
      ] as const) {
        const refusal = { statusCode: 400, message: expect.stringContaining(problem) };
        await expect(service.updateFlow("test", flow.id, { settings })).rejects.toMatchObject(
          refusal,
        );
        await expect(
          service.createFlow("test", { ...flow, messageType: "ORDCHG", settings }),
        ).rejects.toMatchObject(refusal);
      }
      const saved = await service.updateFlow("test", flow.id, { settings: json("orders.json") });
      expect(saved.settings).toEqual(json("orders.json"));
    });

    it("lets a flow saved before the rule be renamed or turned off, not turned on or promoted (#637)", async () => {
      const repository = new InMemoryConfigurationRepository();
      const service = new ConfigurationService({ repository });
      const { flow } = await testFlow(service);
      const settings = { format: { format: "json" }, outputName: "orders: daily.json" };
      await repository.saveFlow({ ...flow, settings });
      const refusal = expect.stringContaining("settings.outputName cannot name a file");
      expect((await service.checkPromotion("test", flow.id)).problems).toEqual([refusal]);
      // Nor one whose fileNames the worker does not know (#608): each of the two is said.
      await repository.saveFlow({ ...flow, settings: { ...settings, fileNames: "per_message" } });
      expect((await service.checkPromotion("test", flow.id)).problems).toEqual([
        expect.stringContaining("settings.fileNames is per-message or as-configured"),
        refusal,
      ]);
      await repository.saveFlow({ ...flow, settings });
      await service.updateFlow("test", flow.id, { name: "renamed", enabled: true });
      await service.updateFlow("test", flow.id, { enabled: false });
      await expect(service.updateFlow("test", flow.id, { enabled: true })).rejects.toMatchObject({
        statusCode: 400,
        message: refusal,
      });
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
      const refusal = (await service
        .promoteFlow("test", flow.id)
        .catch((error: unknown) => error)) as PromotionRefused;
      expect(refusal.report.problems).toEqual([
        'Production has no endpoint named "retailer sftp": create it there first.',
      ]);
    });

    it("refuses the promotion of a flow whose CONTRLs go to an endpoint production lacks (#452)", async () => {
      const service = await makeService();
      const { flow, partner, productionPartner } = await testFlow(service);
      const problems = async () =>
        (
          (await service
            .promoteFlow("test", flow.id)
            .catch((error: unknown) => error)) as PromotionRefused
        ).report?.problems;
      await service.updateFlow("test", flow.id, { acknowledgement: "contrl", settings: {} });
      expect(await problems()).toEqual([
        "The flow sends CONTRLs and names no endpoint to send them to (settings.acknowledgements.endpoint).",
      ]);
      await service.createEndpoint("test", {
        partnerId: partner.id,
        name: "retailer-contrl",
        kind: "sftp-remote",
      });
      await service.updateFlow("test", flow.id, {
        settings: { acknowledgements: { endpoint: "retailer-contrl" } },
      });
      expect(await problems()).toEqual([
        'Production has no endpoint named "retailer-contrl", where the flow sends its CONTRLs: create it there first.',
      ]);
      await service.createEndpoint("production", {
        partnerId: productionPartner.id,
        name: "retailer-contrl",
        kind: "sftp-remote",
      });
      const { flow: promoted } = await service.promoteFlow("test", flow.id);
      expect(promoted).toMatchObject({
        acknowledgement: "contrl",
        settings: { acknowledgements: { endpoint: "retailer-contrl" } },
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
      const flow = await service.createFlow("test", {
        partnerId: partner.id,
        name: "Orders",
        direction: "inbound",
        messageType: "ORDERS",
        messageVersion: "D96A",
        mappings: [{ mappingId: mapping.id, version: 1 }],
      });
      // Another partner of production already has the GLN: copying would make it ambiguous.
      const other = await service.createPartner("production", {
        name: "Other",
        identifiers: [gln],
      });
      const refusal = (await service
        .promoteFlow("test", flow.id)
        .catch((error: unknown) => error)) as PromotionRefused;
      expect(refusal).toBeInstanceOf(PromotionRefused);
      expect(refusal.report.problems).toEqual([
        'The identifier gln 14 3012345678901 of partner "Retailer" already names partner "Other" in production.',
      ]);
      expect((await service.listPartners("production")).map((p) => p.name)).toEqual(["Other"]);

      await service.updatePartner("production", other.id, { identifiers: [] });
      const { flow: promoted } = await service.promoteFlow("test", flow.id);
      const copies = await service.listPartners("production");
      const copy = copies.find((p) => p.name === "Retailer");
      expect(copy).toMatchObject({ environment: "production", identifiers: [gln] });
      expect(promoted.partnerId).toBe(copy?.id);
      // Promoting again uses the copy, and replaces the production flow.
      const again = await service.promoteFlow("test", flow.id);
      expect(again.flow.id).toBe(promoted.id);
      expect(await service.listPartners("production")).toHaveLength(2);
    });
  });
}

describeConfigurationService("in memory", async () => new ConfigurationService());

describe("the promotion of a flow whose chain holds a retired version (#452)", () => {
  it("is refused: production runs no retired version", async () => {
    const repository = new InMemoryConfigurationRepository();
    const service = new ConfigurationService({ repository });
    const { flow, mapping, version } = await testFlow(service);
    await repository.saveVersion({
      ...version,
      status: "retired",
      promotedAt: new Date("2030-10-15T08:00:00Z"),
    });
    const refusal = (await service
      .promoteFlow("test", flow.id)
      .catch((error: unknown) => error)) as PromotionRefused;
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
      mappings: [{ mappingId: mapping.id, version: 1 }],
    });
    expect(flow.statusCode).toBe(201);
    const promoted = await call("POST", `/environments/test/flows/${flow.json().id}/promotion`);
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
    expect(await actions()).toEqual([
      "flow.promote success",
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
    const response = await call("POST", `/environments/test/flows/${flow.id}/promotion`);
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
    expect(refused.json().detail).toMatch(/nests more than 200/);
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

    const promotion = service.promoteFlow("test", flow.id).catch((error: unknown) => error);
    const started = Date.now();
    const health = await app.inject("/healthz");
    expect(health.statusCode).toBe(200);
    expect(Date.now() - started).toBeLessThan(250);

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
    const promoted = await service.promoteFlow("test", flow.id);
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
    const configuration = new ConfigurationService({ fixtures: down });
    const app = buildApp({ tokens, configuration });
    onTestFinished(() => app.close());
    const { flow } = await testFlow(configuration);
    const headers = { authorization: `Bearer ${admin}` };

    for (const url of [
      `/environments/test/flows/${flow.id}/promotion`,
      `/environments/test/flows/${flow.id}/promotion/check`,
    ]) {
      const response = await app.inject({ method: "POST", url, headers });
      expect(response.statusCode, url).toBe(503);
      expect(response.headers["content-type"]).toMatch(/^application\/problem\+json/);
      expect(response.json().detail).toMatch(
        /The translator cannot run the fixtures, so nothing is promoted: it cannot be reached/,
      );
    }
    expect(await configuration.listFlows("production")).toEqual([]);
  });
});
