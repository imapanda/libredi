import { readFileSync } from "node:fs";
import { openapi } from "@libredi/contracts/openapi";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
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
  paths: Record<string, Partial<Record<(typeof METHODS)[number], Operation>>>;
};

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
  "alert-settings.test": "./audit.test.ts",
  "mcp.call": "./audit.test.ts",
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

  it("has no action that no operation records, but the MCP calls", () => {
    const declared = new Set(WRITES.map(({ operation }) => operation["x-libredi-audit"]));
    for (const action of AUDIT_ACTIONS) {
      if (action !== "mcp.call") expect(declared, action).toContain(action);
    }
  });

  it("records each change of the configuration, tokens and alert settings", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const root = (
      await tokens.create({ name: "root", role: "admin", environments: ["test", "production"] })
    ).secret;
    const log = new MemoryAuditLog();
    const app = buildApp({ tokens, audit: log });
    const call = async (
      method: "POST" | "PATCH" | "PUT" | "DELETE",
      url: string,
      body?: object,
    ) => {
      const response = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${root}` },
        ...(body === undefined ? {} : { payload: body }),
      });
      expect(response.statusCode, `${method} ${url}: ${response.body}`).toBeLessThan(300);
      return response.body === "" ? {} : response.json();
    };

    const partner = await call("POST", "/environments/test/partners", {
      name: "Retailer",
      identifiers: [],
    });
    await call("PATCH", `/environments/test/partners/${partner.id}`, { name: "Retailer SA" });
    const endpoint = await call("POST", "/environments/test/endpoints", {
      partnerId: partner.id,
      name: "drop",
      kind: "sftp-folder",
      settings: { folder: "/in" },
    });
    await call("PATCH", `/environments/test/endpoints/${endpoint.id}`, { enabled: false });
    const mapping = await call("POST", "/mappings", { name: "orders" });
    await call("POST", `/mappings/${mapping.id}/versions`, { document: MAPPING });
    await call("POST", `/environments/test/mappings/${mapping.id}/versions/1/run`, {
      input: { documentNumber: "PO-2" },
    });
    const flow = await call("POST", "/environments/test/flows", {
      partnerId: partner.id,
      name: "Orders",
      direction: "inbound",
      messageType: "ORDERS",
      messageVersion: "D96A",
      sourceEndpointId: endpoint.id,
      mappings: [{ mappingId: mapping.id, version: 1 }],
    });
    await call("PATCH", `/environments/test/flows/${flow.id}`, { enabled: false });
    const created = await call("POST", "/tokens", { name: "erp", role: "operator" });
    await call("DELETE", `/tokens/${created.token.id}`);
    await call("PUT", "/environments/test/alert-settings", {
      failed: true,
      stuckAfterMinutes: 60,
      acknowledgementWithinMinutes: null,
      consoleUrl: "https://libredi.example.com",
      channels: [{ type: "email", to: ["edi-team@example.com"] }],
    });

    const recorded = new Set((await log.list({ limit: 100 })).items.map((entry) => entry.action));
    for (const action of AUDIT_ACTIONS) {
      if (action in SHOWN_ELSEWHERE) continue;
      expect(recorded, action).toContain(action);
    }
  });

  it.each(Object.entries(SHOWN_ELSEWHERE))("%s is shown to be recorded by %s", (action, file) => {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    expect(source).toContain(`"${action}"`);
  });
});
