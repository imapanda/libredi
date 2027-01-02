import { readFileSync } from "node:fs";
import { openapi } from "@libredi/contracts/openapi";
import { keyringFrom, sealKeyOf } from "@libredi/secrets";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { As2CertificateService, InMemoryAs2CertificateRepository } from "../configuration/as2.ts";
import { EndpointSecretService } from "../configuration/secrets.ts";
import { ConfigurationService } from "../configuration/service.ts";
import { testCertificate } from "../configuration/test-certificate.ts";
import { SpecificationService } from "../specifications/service.ts";
import { AUDIT_ACTIONS, MemoryAuditLog } from "./log.ts";

/*
 * Every write lands in the audit log. Each operation of the contract that changes or tries
 * something declares its entry (`x-libredi-audit`), or why it has none (`none: ...`); the actions
 * declared are the actions of the log; and each action is shown to be recorded, by the scenario
 * below or by the test of its route.
 */

const METHODS = ["post", "put", "patch", "delete"] as const;

interface Operation {
  readonly operationId: string;
  readonly security?: readonly unknown[];
  readonly "x-libredi-audit"?: string;
}

const contract = openapi as unknown as {
  paths: Record<string, Partial<Record<(typeof METHODS)[number] | "get", Operation>>>;
};

/** What each operation declares it records, by operationId: the writes, and the reads recorded. */
const DECLARED = new Map<string, string | undefined>(
  Object.values(contract.paths).flatMap((item) =>
    [...METHODS, "get" as const].flatMap((method) => {
      const operation = item[method];
      return operation === undefined
        ? []
        : [[operation.operationId, operation["x-libredi-audit"]] as const];
    }),
  ),
);

const WRITES = Object.entries(contract.paths).flatMap(([path, item]) =>
  METHODS.flatMap((method) => {
    const operation = item[method];
    return operation === undefined || operation.security?.length === 0
      ? []
      : [{ route: `${method.toUpperCase()} ${path}`, operation }];
  }),
);

/** The actions a route records that the scenario below cannot run alone, and the test that shows it. */
const SHOWN_ELSEWHERE: Readonly<Record<string, string>> = {
  "endpoint.test": "../connectors/endpoint-test.test.ts",
  "sample.validate": "../samples/samples.test.ts",
  "flow.promote": "../configuration/configuration.test.ts",
  "message.replay": "../messages/replay.test.ts",
  "message.resend-acknowledgement": "../messages/history.test.ts",
  "message.bulk-replay": "../messages/bulk-replay.test.ts",
  "alert.acknowledge": "../alerts/incidents.test.ts",
  "alert-settings.test": "./audit.test.ts",
  "mcp.call": "./audit.test.ts",
  "message.refused": "../messages/partner-limits.test.ts",
};

/** A small mapping (contracts/mapping): an order number, with one fixture. */
const MAPPING = {
  formatVersion: 1,
  name: "Order to ERP",
  version: 1,
  flow: {
    direction: "inbound",
    message: { syntax: "edifact", type: "ORDERS", version: "D.96A" },
    canonical: { documentType: "order", schemaVersion: 1 },
  },
  fields: { number: { expression: "documentNumber", confidence: "high" } },
  fixtures: [{ name: "one", input: { documentNumber: "PO-1" }, expected: { number: "PO-1" } }],
};

describe("the audit log covers every write (#149)", () => {
  it.each(WRITES)("$route declares its entry, or why it has none", ({ operation }) => {
    const declared = operation["x-libredi-audit"];
    expect(declared, "x-libredi-audit: an action, or none: why").toBeDefined();
    if (declared?.startsWith("none") === true) {
      expect(declared).toMatch(/^none: .{10,}/);
    } else {
      expect(AUDIT_ACTIONS).toContain(declared);
    }
  });

  it("has actions that the database takes (0005_audit_log.sql)", () => {
    for (const action of AUDIT_ACTIONS) expect(action).toMatch(/^[a-z][a-z-]*\.[a-z][a-z-]*$/);
  });

  it("has no action that no operation records, but the MCP calls", () => {
    // A write, or a read that is recorded too (`specification.read`).
    const declared = new Set(DECLARED.values());
    for (const action of AUDIT_ACTIONS) {
      // An MCP call, and a file refused by its partner's limits (noted once a minute, #398), are
      // recorded by no single operation.
      if (action !== "mcp.call" && action !== "message.refused") {
        expect(declared, action).toContain(action);
      }
    }
  });

  it("records each change of the configuration, tokens and alert settings", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const root = (
      await tokens.create({ name: "root", role: "admin", environments: ["test", "production"] })
    ).secret;
    const log = new MemoryAuditLog();
    const configuration = new ConfigurationService();
    // The public key of a fictitious private key, for tests only: what the api seals to.
    const sealKey = sealKeyOf(
      keyringFrom(
        `test-1:${Buffer.from(Array.from({ length: 32 }, (_, i) => i + 7)).toString("base64")}`,
      ),
    );
    const app = buildApp({
      tokens,
      audit: log,
      configuration,
      endpointSecrets: new EndpointSecretService({ configuration, sealKey }),
      as2Certificates: new As2CertificateService({
        configuration,
        repository: new InMemoryAs2CertificateRepository(),
        sealKey,
      }),
      specifications: new SpecificationService({ configuration }),
    });
    const recorded = new Set<string>();
    /** Calls an operation, and checks that the log gained the one entry it declares. */
    const call = async (
      operationId: string,
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
      url: string,
      body?: object,
      headers: Record<string, string> = {},
    ) => {
      const before = (await log.list({ limit: 1000 })).items.length;
      const response = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${root}`, ...headers },
        ...(body === undefined ? {} : { payload: body as never }),
      });
      expect(response.statusCode, `${method} ${url}: ${response.body}`).toBeLessThan(300);
      const after = (await log.list({ limit: 1000 })).items;
      expect(after.length, operationId).toBe(before + 1);
      expect(after[0]?.action, operationId).toBe(DECLARED.get(operationId));
      recorded.add(String(after[0]?.action));
      return response.body === "" ? {} : response.json();
    };

    const partner = await call("createPartner", "POST", "/environments/test/partners", {
      name: "Retailer",
      identifiers: [],
    });
    await call("updatePartner", "PATCH", `/environments/test/partners/${partner.id}`, {
      name: "Retailer SA",
    });
    await call(
      "setPartnerNumbering",
      "PUT",
      `/environments/test/partners/${partner.id}/numbering`,
      {
        prefix: "IC",
        width: 6,
        next: 4712,
      },
    );
    const endpoint = await call("createEndpoint", "POST", "/environments/test/endpoints", {
      partnerId: partner.id,
      name: "drop",
      kind: "sftp-folder",
      settings: { folder: "/in" },
    });
    await call("updateEndpoint", "PATCH", `/environments/test/endpoints/${endpoint.id}`, {
      enabled: false,
    });
    const remote = await call("createEndpoint", "POST", "/environments/test/endpoints", {
      partnerId: partner.id,
      name: "retailer sftp",
      kind: "sftp-remote",
      settings: { host: "sftp.example.com", user: "edi", password: { stored: "password" } },
    });
    const secret = `/environments/test/endpoints/${remote.id}/secrets/password`;
    await call("setEndpointSecret", "PUT", secret, { value: "Fict1tious-p4ssword" });
    await call("deleteEndpointSecret", "DELETE", secret);
    const certificates = "/environments/test/as2-certificates";
    const input = (serial: number) => ({
      as2Id: "ACME",
      certificate: testCertificate({ serial }).certificate,
    });
    const first = await call("addAs2Certificate", "POST", certificates, input(1));
    const next = await call("addAs2Certificate", "POST", certificates, input(2));
    await call("promoteAs2Certificate", "POST", `${certificates}/${next.id}/promotion`);
    await call("deleteAs2Certificate", "DELETE", `${certificates}/${first.id}`);
    const mapping = await call("createMapping", "POST", "/mappings", { name: "orders" });
    await call("createMappingVersion", "POST", `/mappings/${mapping.id}/versions`, {
      document: MAPPING,
    });
    await call(
      "runMappingVersion",
      "POST",
      `/environments/test/mappings/${mapping.id}/versions/1/run`,
      { input: { documentNumber: "PO-2" } },
    );
    const flow = await call("createFlow", "POST", "/environments/test/flows", {
      partnerId: partner.id,
      name: "Orders",
      direction: "inbound",
      messageType: "ORDERS",
      messageVersion: "D96A",
      sourceEndpointId: endpoint.id,
      mappings: [{ mappingId: mapping.id, version: 1 }],
    });
    await call("updateFlow", "PATCH", `/environments/test/flows/${flow.id}`, { enabled: false });
    const created = await call("createToken", "POST", "/tokens", { name: "erp", role: "operator" });
    const rotated = await call("rotateToken", "POST", `/tokens/${created.token.id}/rotation`, {
      graceHours: 0,
    });
    await call("revokeToken", "DELETE", `/tokens/${rotated.token.id}`);
    await call(
      "receiveMessage",
      "POST",
      `/messages?environment=test&partnerId=${partner.id}&fileName=order.edi`,
      Buffer.from("UNA:+.? 'UNB+UNOC:3+A+B+261211:2300+1'"),
      { "content-type": "application/octet-stream" },
    );
    const specification = await call(
      "ingestSpecification",
      "POST",
      "/environments/test/specifications",
      {
        partnerId: partner.id,
        name: "Retailer guide",
        kind: "specification",
        content: "Fictitious guide: ORDERS D.96A",
      },
    );
    const kept = `/environments/test/specifications/${specification.id}`;
    await call("getSpecification", "GET", kept);
    await call("deleteSpecification", "DELETE", kept);
    await call("saveAlertSettings", "PUT", "/environments/test/alert-settings", {
      failed: true,
      stuckAfterMinutes: 60,
      acknowledgementWithinMinutes: null,
      consoleUrl: "https://libredi.example.com",
      channels: [{ type: "email", to: ["edi-team@example.com"], endpoint: "alerts-mail" }],
    });

    for (const action of AUDIT_ACTIONS) {
      if (action in SHOWN_ELSEWHERE) continue;
      expect(recorded, action).toContain(action);
    }
  });

  it.each(Object.entries(SHOWN_ELSEWHERE))("%s is shown to be recorded by %s", (action, file) => {
    // An assertion of an entry, not the name alone: `action: "flow.promote"`.
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    expect(source).toMatch(new RegExp(`action:\\s*"${action.replaceAll(".", "\\.")}"`));
  });
});
