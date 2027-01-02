import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { MemoryAuditLog } from "./log.ts";
import { MCP_CALLS_PER_MINUTE } from "./mcp.ts";

async function setup() {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const admin = (
    await tokens.create({ name: "root", role: "admin", environments: ["test", "production"] })
  ).secret;
  const viewer = (
    await tokens.create({ name: "assistant", role: "viewer", environments: ["test", "production"] })
  ).secret;
  const audit = new MemoryAuditLog();
  const app = buildApp({ tokens, audit });
  const call = (
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    url: string,
    payload?: object,
    token = admin,
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, ...headers },
      ...(payload === undefined ? {} : { payload }),
    });
  const entries = async (query = "") => (await call("GET", `/audit${query}`)).json();
  return { app, call, viewer, audit, entries, tokens };
}

describe("the audit log", () => {
  it("records who created and revoked a token, never its secret", async () => {
    const { call, entries } = await setup();
    const created = await call("POST", "/tokens", {
      name: "erp job",
      role: "operator",
      environments: ["test", "production"],
    });
    const { token, secret } = created.json();
    await call("DELETE", `/tokens/${token.id}`);

    const page = await entries();
    expect(JSON.stringify(page)).not.toContain(secret);
    expect(page.items.map((entry: { action: string }) => entry.action)).toEqual([
      "token.revoke",
      "token.create",
    ]);
    expect(page.items[1]).toMatchObject({
      tokenName: "root",
      role: "admin",
      via: "api",
      action: "token.create",
      environment: null,
      targetType: "token",
      targetId: token.id,
      outcome: "success",
      details: { name: "erp job", role: "operator" },
    });
    expect(Date.parse(page.items[1].at)).not.toBeNaN();
    expect(page.nextCursor).toBeNull();
  });

  it("keeps the names of changed fields, not their values, and the environment", async () => {
    const { call, entries } = await setup();
    const endpoint = (
      await call("POST", "/environments/test/endpoints", {
        name: "partner sftp",
        kind: "sftp-remote",
        partnerId: null,
        settings: { host: "sftp.example.com", password: { env: "SFTP_PASSWORD" } },
      })
    ).json();
    await call("PATCH", `/environments/test/endpoints/${endpoint.id}`, {
      settings: { host: "other.example.com" },
      enabled: false,
    });
    const page = await entries();
    expect(JSON.stringify(page)).not.toContain("example.com");
    expect(JSON.stringify(page)).not.toContain("SFTP_PASSWORD");
    expect(page.items[0]).toMatchObject({
      action: "endpoint.update",
      environment: "test",
      targetId: endpoint.id,
      details: { name: "partner sftp", fields: ["enabled", "settings"] },
    });
    expect(page.items[1]).toMatchObject({
      action: "endpoint.create",
      details: { name: "partner sftp", kind: "sftp-remote" },
    });
  });

  it("records alert settings and test alerts without addresses", async () => {
    const { call, entries } = await setup();
    await call(
      "PUT",
      "/environments/production/alert-settings",
      {
        failed: true,
        stuckAfterMinutes: 30,
        acknowledgementWithinMinutes: null,
        consoleUrl: "https://libredi.example.com",
        channels: [
          { type: "email", to: ["ops@example.com"], endpoint: "alerts-mail" },
          { type: "webhook", url: "https://hooks.example.com/x", endpoint: "alerts-hook" },
        ],
      },
      undefined,
      { "libredi-client": "console" },
    );
    await call("POST", "/environments/production/alert-settings/test");
    const page = await entries();
    const text = JSON.stringify(page);
    // No address and no webhook URL: the endpoints that send the alerts and the console's host.
    expect(text).not.toContain("ops@example.com");
    expect(text).not.toContain("hooks.example.com");
    expect(page.items[1]).toMatchObject({
      action: "alert-settings.save",
      via: "console",
      environment: "production",
      details: {
        emailChannels: 1,
        webhookChannels: 1,
        stuckAfterMinutes: 30,
        endpoints: ["alerts-mail", "alerts-hook"],
        consoleHost: "libredi.example.com",
      },
    });
    expect(page.items[0]).toMatchObject({
      action: "alert-settings.test",
      via: "api",
      details: { channels: 2 },
    });
  });

  it("is read by administrators only, a page at a time, with filters", async () => {
    const { call, viewer, entries } = await setup();
    expect((await call("GET", "/audit", undefined, viewer)).statusCode).toBe(403);
    for (const name of ["a", "b", "c"]) {
      await call("POST", "/environments/test/partners", { name, identifiers: [] });
    }
    await call("POST", "/environments/production/endpoints", {
      name: "erp",
      kind: "local-folder",
      partnerId: null,
      settings: {},
    });

    const first = await entries("?action=partner.create&limit=2");
    expect(first.items.map((e: { details: { name: string } }) => e.details.name)).toEqual([
      "c",
      "b",
    ]);
    const second = await entries(`?action=partner.create&limit=2&cursor=${first.nextCursor}`);
    expect(second.items.map((e: { details: { name: string } }) => e.details.name)).toEqual(["a"]);
    expect(second.nextCursor).toBeNull();

    expect((await entries("?environment=production")).items).toHaveLength(1);
    expect((await entries("?via=mcp")).items).toEqual([]);
    expect((await call("GET", "/audit?cursor=nope")).statusCode).toBe(400);
    expect((await call("GET", "/audit?action=token.delete")).statusCode).toBe(400);
  });

  it("cannot be written to: there is no write route, for any role", async () => {
    const { call, viewer, entries } = await setup();
    const body = { tool: "list_messages", arguments: {}, outcome: "success" };
    expect((await call("POST", "/audit/mcp-tool-calls", body, viewer)).statusCode).toBe(404);
    expect((await call("POST", "/audit", body, viewer)).statusCode).toBe(404);
    expect((await call("POST", "/audit", body)).statusCode).toBe(404);
    expect((await entries()).items).toEqual([]);
  });

  it("records each call the MCP server makes, under the caller's token, with short parameters", async () => {
    const { call, viewer, entries } = await setup();
    const mcp = { "libredi-client": "mcp", "libredi-mcp-tool": "list_messages" };
    await call("GET", "/messages?environment=test&limit=5", undefined, viewer, mcp);
    await call("GET", "/messages?environment=test", undefined, viewer);
    await call("GET", "/audit", undefined, viewer, { "libredi-client": "mcp" });

    const page = await entries("?via=mcp");
    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toMatchObject({
      action: "mcp.call",
      tokenName: "assistant",
      targetType: "route",
      targetId: "GET /audit",
      outcome: "refused",
      details: { tool: null, status: 403 },
    });
    expect(page.items[1]).toMatchObject({
      tokenName: "assistant",
      role: "viewer",
      via: "mcp",
      action: "mcp.call",
      environment: "test",
      targetId: "GET /messages",
      outcome: "success",
      details: {
        tool: "list_messages",
        status: 200,
        query: { environment: "test", limit: "5" },
        params: {},
      },
    });
  });

  it("records a call refused for its environment under the token's, not the one it named", async () => {
    const { call, audit, tokens } = await setup();
    const testOnly = (await tokens.create({ name: "test assistant", role: "viewer" })).secret;
    const productionAdmin = (
      await tokens.create({ name: "production admin", role: "admin", environments: ["production"] })
    ).secret;
    const mcp = { "libredi-client": "mcp" };
    const refused = await call(
      "GET",
      "/environments/production/partners",
      undefined,
      testOnly,
      mcp,
    );
    expect(refused.statusCode).toBe(403);
    const query = await call("GET", "/messages?environment=production", undefined, testOnly, mcp);
    expect(query.statusCode).toBe(403);
    const recorded = (await audit.list({ limit: 10 })).items.filter(
      (entry) => entry.action === "mcp.call",
    );
    expect(recorded.map((entry) => [entry.environment, entry.outcome])).toEqual([
      ["test", "refused"],
      ["test", "refused"],
    ]);
    // An admin of production reads nothing the test token did.
    const seen = (await call("GET", "/audit?via=mcp", undefined, productionAdmin)).json();
    expect(seen.items).toEqual([]);
    // A token of several environments that names another one, or none, is recorded under none;
    // one it has, under that one.
    const both = (
      await tokens.create({ name: "both", role: "viewer", environments: ["test", "production"] })
    ).secret;
    expect(
      (await call("GET", "/environments/staging/partners", undefined, both, mcp)).statusCode,
    ).toBe(403);
    expect((await call("GET", "/audit", undefined, both, mcp)).statusCode).toBe(403);
    expect(
      (await call("GET", "/environments/production/partners", undefined, both, mcp)).statusCode,
    ).toBe(200);
    const ofBoth = (await audit.list({ limit: 10 })).items.filter(
      (entry) => entry.tokenName === "both",
    );
    expect(ofBoth.map((entry) => [entry.environment, entry.targetId])).toEqual([
      ["production", "GET /environments/:environment/partners"],
      [null, "GET /audit"],
      [null, "GET /environments/:environment/partners"],
    ]);
  });

  it("refuses what an assistant would change in production, whatever its token, and records it", async () => {
    const { call, audit } = await setup();
    const mcp = { "libredi-client": "mcp", "libredi-mcp-tool": "create_partner" };
    // An admin of production: without the MCP server in between, these are allowed.
    const partner = { name: "Sample Retail" };
    const refused = await call(
      "POST",
      "/environments/production/partners",
      partner,
      undefined,
      mcp,
    );
    expect(refused.statusCode).toBe(403);
    expect(refused.json().detail).toMatch(/An assistant changes nothing in production/);
    for (const [method, url, whose] of [
      ["PUT", "/environments/production/alert-settings"],
      ["POST", "/environments/production/alert-settings/test"],
      ["PATCH", "/environments/production/endpoints/1"],
      ["POST", "/environments/production/messages/replays"],
      ["DELETE", "/environments/production/specifications/1"],
      // From test, and into production: the promotion is a person's.
      ["POST", "/environments/test/flows/1/promotion", "person"],
      ["POST", "/messages?environment=production&partnerId=1"],
    ] as const) {
      const answer = await call(method, url, {}, undefined, mcp);
      expect(answer.statusCode, `${method} ${url}`).toBe(403);
      expect(answer.json().detail, `${method} ${url}`).toMatch(
        whose === "person" ? /This is a person's to do/ : /changes nothing in production/,
      );
    }
    // Refused before the request is read, and recorded as refused, with the tool.
    const recorded = (await audit.list({ limit: 20 })).items;
    expect(recorded.every((entry) => entry.action === "mcp.call")).toBe(true);
    expect(recorded).toHaveLength(8);
    expect(recorded.at(-1)).toMatchObject({
      environment: "production",
      outcome: "refused",
      details: { tool: "create_partner", status: 403 },
    });
    // Production is read, test is changed, and a person changes production.
    const read = await call("GET", "/environments/production/partners", undefined, undefined, mcp);
    expect(read.statusCode).toBe(200);
    const test = await call("POST", "/environments/test/partners", partner, undefined, mcp);
    expect(test.statusCode).toBe(201);
    // The check of a promotion changes nothing: refused for the flow that is not there.
    const check = "/environments/test/flows/1/promotion/check";
    expect((await call("POST", check, undefined, undefined, mcp)).statusCode).toBe(404);
    // An environment named in the body counts as one of the path; this route is a service's.
    const archived = {
      environment: "production",
      archiveSha256: "a".repeat(64),
      size: 10,
      receivedAt: "2030-10-15T08:00:00.000Z",
      idempotencyKey: "one",
      partnerId: "1",
    };
    const body = await call("POST", "/messages/archived", archived, undefined, mcp);
    expect(body.statusCode).toBe(403);
    expect(body.json().detail).toMatch(/This is a person's to do/);
    const person = await call("POST", "/environments/production/partners", partner);
    expect(person.statusCode).toBe(201);
  });

  it("allows a token a limited number of calls through MCP, apart from its other calls", async () => {
    const { call, viewer, entries } = await setup();
    const mcp = { "libredi-client": "mcp" };
    for (let n = 0; n < MCP_CALLS_PER_MINUTE; n++) {
      expect(
        (await call("GET", "/environments/test/partners", undefined, viewer, mcp)).statusCode,
        `call ${n + 1}`,
      ).toBe(200);
    }
    expect(
      (await call("GET", "/environments/test/partners", undefined, viewer, mcp)).statusCode,
    ).toBe(429);
    expect((await call("GET", "/environments/test/partners", undefined, viewer)).statusCode).toBe(
      200,
    );
    // Another token has its own budget.
    expect(
      (await call("GET", "/environments/test/partners", undefined, undefined, mcp)).statusCode,
    ).toBe(200);
    // The refused call is not an entry: the log holds the allowed calls only.
    let count = 0;
    let cursor: string | null = null;
    do {
      const page = await entries(`?via=mcp&limit=100${cursor === null ? "" : `&cursor=${cursor}`}`);
      count += page.items.length;
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(count).toBe(MCP_CALLS_PER_MINUTE + 1);
  });

  it("keeps MCP calls apart from changes, so that a flood of reads never pushes a change out", async () => {
    const log = new MemoryAuditLog({ capacity: 2, mcpCapacity: 2 });
    const entry = (action: "partner.create" | "mcp.call", id: string) =>
      log.record({
        tokenId: "t",
        tokenName: "t",
        role: "viewer",
        via: "mcp",
        action,
        environment: null,
        targetType: "x",
        targetId: id,
        outcome: "success",
        details: {},
      });
    await entry("partner.create", "change");
    for (const id of ["1", "2", "3"]) await entry("mcp.call", id);
    const page = await log.list({ limit: 10 });
    expect(page.items.map((item) => item.targetId)).toEqual(["3", "2", "change"]);
  });

  it("keeps the most recent entries only, past its capacity", async () => {
    const log = new MemoryAuditLog({ capacity: 2 });
    for (const id of ["1", "2", "3"]) {
      await log.record({
        tokenId: "t",
        tokenName: "t",
        role: "admin",
        via: "api",
        action: "partner.create",
        environment: null,
        targetType: "partner",
        targetId: id,
        outcome: "success",
        details: {},
      });
    }
    const page = await log.list({ limit: 10 });
    expect(page.items.map((entry) => entry.targetId)).toEqual(["3", "2"]);
  });

  it("shows a token the entries of its environments only, and those without one (#274)", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const root = (
      await tokens.create({ name: "root", role: "admin", environments: ["test", "production"] })
    ).secret;
    const testAdmin = (await tokens.create({ name: "test admin", role: "admin" })).secret;
    const app = buildApp({ tokens, audit: new MemoryAuditLog() });
    const as = (token: string, method: "GET" | "POST", url: string, payload?: object) =>
      app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${token}` },
        ...(payload === undefined ? {} : { payload }),
      });
    for (const environment of ["test", "production"]) {
      await as(root, "POST", `/environments/${environment}/endpoints`, {
        name: `${environment} drop`,
        kind: "local-folder",
        partnerId: null,
        settings: {},
      });
    }
    await as(root, "POST", "/environments/production/partners", {
      name: "Retailer",
      identifiers: [],
    });
    // Mappings belong to no environment: every admin sees their entries.
    await as(root, "POST", "/mappings", { name: "orders" });
    const seen = (await as(testAdmin, "GET", "/audit"))
      .json()
      .items.map(
        (entry: { action: string; environment: string | null }) =>
          `${entry.action} ${entry.environment}`,
      );
    expect(seen).toEqual(["mapping.create null", "endpoint.create test"]);
    expect((await as(root, "GET", "/audit")).json().items).toHaveLength(4);
  });

  it("shows the entries of a token, and MCP reads by id, only to whom covers them (#149)", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const root = (
      await tokens.create({ name: "root", role: "admin", environments: ["test", "production"] })
    ).secret;
    const testAdmin = (await tokens.create({ name: "test admin", role: "admin" })).secret;
    const app = buildApp({ tokens, audit: new MemoryAuditLog() });
    const as = (token: string, method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
      app.inject({
        method,
        url,
        headers: {
          authorization: `Bearer ${token}`,
          ...(url.startsWith("/messages/") ? { "libredi-client": "mcp" } : {}),
        },
        ...(payload === undefined ? {} : { payload }),
      });
    const made = async (environments: string[]) =>
      (
        await as(root, "POST", "/tokens", {
          name: `reader ${environments}`,
          role: "viewer",
          environments,
        })
      ).json().token.id as string;
    const production = await made(["production"]);
    await made(["test"]);
    await as(root, "DELETE", `/tokens/${production}`);
    // A read by id through the MCP server names no environment: the message could be anywhere.
    await as(root, "GET", "/messages/01900000-0000-7000-8000-000000000001");

    const seen = (token: string) =>
      as(token, "GET", "/audit").then((response) =>
        response
          .json()
          .items.map(
            (entry: { action: string; details: { environments?: string[] } }) =>
              `${entry.action} ${entry.details.environments ?? "-"}`,
          ),
      );
    expect(await seen(testAdmin)).toEqual(["token.create test"]);
    expect(await seen(root)).toEqual([
      "mcp.call -",
      "token.revoke production",
      "token.create test",
      "token.create production",
    ]);
  });

  it("reads the environments of a token's entry only, as the database does (#149)", async () => {
    const log = new MemoryAuditLog();
    const entry = {
      tokenId: "t",
      tokenName: "t",
      role: "admin" as const,
      via: "api" as const,
      environment: null,
      targetType: "mapping",
      targetId: "1",
      outcome: "success" as const,
      details: { environments: ["production"] },
    };
    await log.record({ ...entry, action: "mapping.create" });
    await log.record({ ...entry, action: "token.create", targetType: "token" });
    const seen = await log.list({ visibleEnvironments: ["test"], limit: 10 });
    // Only a token's entry names who may read it; another, of no environment, is everyone's.
    expect(seen.items.map((item) => item.action)).toEqual(["mapping.create"]);
  });
});
