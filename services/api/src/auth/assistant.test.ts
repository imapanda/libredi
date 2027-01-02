import { openapi } from "@libredi/contracts/openapi";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { AlertSettingsService } from "../alerts/service.ts";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { MCP_CALLS_PER_MINUTE } from "../audit/mcp.ts";
import { InMemoryTokenRepository } from "./repository.ts";
import { LastAdminToken, TokenService } from "./service.ts";

/*
 * A token made for an AI assistant (ADR 8): what an assistant may do holds for the token, whatever
 * program calls with it, and not only for the calls of the MCP server.
 */

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
interface Operation {
  readonly operationId: string;
  readonly security?: readonly unknown[];
  readonly parameters?: readonly { readonly name: string; readonly in: string }[];
  readonly "x-libredi-assistant"?: boolean;
}
const contract = openapi as unknown as {
  paths: Record<string, Partial<Record<(typeof METHODS)[number], Operation>>>;
};
const OPERATIONS = Object.entries(contract.paths).flatMap(([path, item]) =>
  METHODS.flatMap((method) => {
    const operation = item[method];
    return operation === undefined || operation.security?.length === 0
      ? []
      : [{ method: method.toUpperCase() as "GET", path, operation, id: operation.operationId }];
  }),
);
const ALL = ["test", "production"] as const;

describe("a token made for an assistant", () => {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const log = new MemoryAuditLog();
  const allowed = new Map<string, boolean>();
  const app = buildApp({
    tokens,
    audit: log,
    onRoute: (route) => {
      for (const method of [route.method].flat()) {
        allowed.set(`${method} ${route.url}`, route.config?.assistant === true);
      }
    },
  });
  let person: string;
  let assistant: string;
  const call = (secret: string, method: "GET", url: string, payload?: object) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${secret}` },
      ...(payload === undefined ? {} : { payload }),
    });
  beforeAll(async () => {
    const admin = { role: "admin", environments: ALL } as const;
    person = (await tokens.create({ name: "person", ...admin })).secret;
    assistant = (await tokens.create({ name: "assistant", ...admin, assistant: true })).secret;
  });

  it("may call the operations the contract gives an assistant, and no other that changes something", async () => {
    const wrong: string[] = [];
    const refused: string[] = [];
    for (const { method, path, operation, id } of OPERATIONS) {
      const writes = method !== ("GET" as string);
      const may = !writes || operation["x-libredi-assistant"] === true;
      const route = `${method} ${path.replace(/\{(\w+)\}/g, ":$1")}`;
      if (writes && allowed.get(route) !== may)
        wrong.push(`${id}: the route and the contract differ`);
      const inQuery = operation.parameters?.some(
        (p) => p.name === "environment" && p.in === "query",
      );
      const url = `${path.replace("{environment}", "test").replace(/\{\w+\}/g, "x")}${inQuery === true ? "?environment=test" : ""}`;
      // No body: a call that is let in stops at its validation or at what is not there.
      const answer = await call(assistant, method, url);
      if (answer.statusCode === 403) {
        refused.push(id);
        if (!/This is a person's to do/.test(answer.json().detail)) wrong.push(`${id}: why`);
      }
      if ((answer.statusCode === 403) === may) wrong.push(`${id}: ${answer.statusCode}`);
      if ((await call(person, method, url)).statusCode === 403) wrong.push(`${id}: a person`);
    }
    expect(wrong).toEqual([]);
    // Said here too, so that one more is a decision.
    expect(refused.sort()).toEqual([
      "addAs2Certificate",
      "createToken",
      "deleteAs2Certificate",
      "deleteEndpointSecret",
      "promoteAs2Certificate",
      "promoteFlow",
      "receiveArchivedMessage",
      "resendAcknowledgement",
      "revokeToken",
      "rotateToken",
      "setEndpointSecret",
    ]);
  });

  it("changes nothing in production, and each of its calls is in the audit log", async () => {
    const partner = { name: "Sample Retail" };
    const refused = await call(
      assistant,
      "POST" as "GET",
      "/environments/production/partners",
      partner,
    );
    expect(refused.statusCode).toBe(403);
    expect(refused.json().detail).toMatch(/An assistant changes nothing in production/);
    const made = await call(assistant, "POST" as "GET", "/environments/test/partners", partner);
    expect(made.statusCode).toBe(201);
    const { items } = await log.list({ limit: 2, action: "mcp.call" });
    expect(items).toMatchObject([
      { via: "api", outcome: "success", environment: "test", details: { tool: null, status: 201 } },
      { via: "api", outcome: "refused", environment: "production", details: { status: 403 } },
    ]);
    // The change itself says whose it is, whatever the caller calls itself.
    const created = (await log.list({ limit: 1, action: "partner.create" })).items;
    expect(created).toMatchObject([{ tokenName: "assistant", details: { assistant: true } }]);
    const posing = await app.inject({
      method: "POST",
      url: "/environments/test/partners",
      headers: { authorization: `Bearer ${assistant}`, "libredi-client": "console" },
      payload: { name: "Posing" },
    });
    expect(posing.statusCode).toBe(201);
    const [posed] = (await log.list({ limit: 1, action: "partner.create" })).items;
    expect(posed).toMatchObject({ via: "api", details: { assistant: true } });
    await call(person, "POST" as "GET", "/environments/test/partners", { name: "A person's" });
    const [own] = (await log.list({ limit: 1, action: "partner.create" })).items;
    expect(own?.details).not.toHaveProperty("assistant");
    // A route there is not is not a person's: it is not there.
    expect((await call(assistant, "POST" as "GET", "/nowhere", {})).statusCode).toBe(404);
  });

  it("is refused a production named in a body only, and counted for its direct calls", async () => {
    const fresh = new TokenService(new InMemoryTokenRepository());
    const other = buildApp({
      tokens: fresh,
      v1Routes: (scope) => {
        const config = { access: "viewer", assistant: true } as const;
        scope.post("/test/body", { config }, () => ({ ok: true }));
      },
    });
    const both = { role: "viewer", environments: ALL } as const;
    const { secret } = await fresh.create({ name: "assistant", ...both, assistant: true });
    const post = (environment: string) =>
      other.inject({
        method: "POST",
        url: "/test/body",
        headers: { authorization: `Bearer ${secret}` },
        payload: { environment },
      });
    expect((await post("test")).statusCode).toBe(200);
    const refused = await post("production");
    expect(refused.statusCode).toBe(403);
    expect(refused.json().detail).toMatch(/changes nothing in production/);
    for (let n = 2; n < MCP_CALLS_PER_MINUTE; n++) await post("test");
    expect((await post("test")).statusCode).toBe(429);
  });

  it("names no secret of the connectors, and leaves the first alert settings to a person", async () => {
    const endpoint = { name: "erp", kind: "sftp-remote" };
    const at = "/environments/test/endpoints";
    for (const reference of [{ env: "SFTP_PASSWORD" }, { FILE: "/run/secrets/x" }]) {
      const settings = { host: "sftp.example.com", auth: [{ password: reference }] };
      const refused = await call(assistant, "POST" as "GET", at, { ...endpoint, settings });
      expect(refused.statusCode).toBe(403);
      expect(refused.json().detail).toContain('"auth.0.password"');
    }
    const settings = { host: "sftp.example.com", password: { stored: "password" } };
    const made = await call(assistant, "POST" as "GET", at, { ...endpoint, settings });
    expect(made.statusCode).toBe(201);
    const url = `${at}/${made.json().id}`;
    const named = { settings: { password: { env: "SFTP_PASSWORD" } } };
    expect((await call(assistant, "PATCH" as "GET", url, named)).statusCode).toBe(403);
    expect((await call(person, "PATCH" as "GET", url, named)).statusCode).toBe(200);

    const alerts = {
      failed: true,
      stuckAfterMinutes: null,
      acknowledgementWithinMinutes: null,
      consoleUrl: "https://edi.example.com",
      channels: [],
    };
    const save = (secret: string, body: object) =>
      call(secret, "PUT" as "GET", "/environments/test/alert-settings", body);
    // Nor with the address there is by default, until a person saved one.
    const byDefault = (await call(assistant, "GET", "/environments/test/alert-settings")).json();
    expect(byDefault.savedAt).toBeNull();
    for (const consoleUrl of [alerts.consoleUrl, byDefault.consoleUrl]) {
      expect((await save(assistant, { ...alerts, consoleUrl })).statusCode).toBe(403);
    }
    expect((await save(person, alerts)).statusCode).toBe(200);
    expect((await save(assistant, { ...alerts, stuckAfterMinutes: 30 })).statusCode).toBe(200);
    const elsewhere = { ...alerts, consoleUrl: "https://other.example.com" };
    expect((await save(assistant, elsewhere)).statusCode).toBe(403);
  });
});

describe("the life of a token made for an assistant", () => {
  const setup = () => new TokenService(new InMemoryTokenRepository());

  it("is asked for when it is created, and kept by a rotation", async () => {
    const tokens = setup();
    expect((await tokens.create({ name: "a", role: "viewer" })).token.assistant).toBe(false);
    const { token } = await tokens.create({ name: "b", role: "operator", assistant: true });
    expect(token.assistant).toBe(true);
    const rotated = await tokens.rotate(token.id, undefined, { graceHours: 1 });
    expect(rotated?.token.assistant).toBe(true);
  });

  it("is no administrator's: it never stands for the last one, nor for the first", async () => {
    const tokens = setup();
    const bootstrap = `libredi_0123456789abcdef_${"b".repeat(43)}`;
    await tokens.registerBootstrap(bootstrap);
    const verified = await tokens.verify(bootstrap);
    const by = verified.ok ? verified.token : undefined;
    const admin = { role: "admin", environments: ALL } as const;
    const { token } = await tokens.create({ name: "assistant", ...admin, assistant: true }, by);
    // The bootstrap token still works: nobody else could create a token.
    expect((await tokens.verify(bootstrap)).ok).toBe(true);
    const person = await tokens.create({ name: "person", ...admin }, by);
    expect((await tokens.verify(bootstrap)).ok).toBe(false);
    await expect(tokens.revoke(person.token.id)).rejects.toThrow(LastAdminToken);
    expect((await tokens.revoke(token.id))?.token.revokedAt).not.toBeNull();
    expect(await tokens.hasActiveAdmin()).toBe(true);
  });

  it("leaves no active administrator when it is the only one", async () => {
    const tokens = setup();
    await tokens.create({ name: "assistant", role: "admin", assistant: true });
    expect(await tokens.hasActiveAdmin()).toBe(false);
  });
});

describe("the addresses a token made for an assistant reads (#149)", () => {
  const URL_ = "https://hooks.example.com/services/very-secret";
  const setup = async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const app = buildApp({ tokens });
    const all = { role: "admin", environments: ALL } as const;
    const person = (await tokens.create({ name: "person", ...all })).secret;
    const assistant = (await tokens.create({ name: "assistant", ...all, assistant: true })).secret;
    const call = (secret: string, method: string, url: string, payload?: object) =>
      app.inject({
        method: method as "GET",
        url,
        headers: { authorization: `Bearer ${secret}` },
        ...(payload === undefined ? {} : { payload }),
      });
    return { person, assistant, call };
  };

  it("say where an endpoint goes, in both environments, and are kept when given back", async () => {
    const { person, assistant, call } = await setup();
    const hook = { name: "hook", kind: "http-webhook", settings: { url: URL_ } };
    for (const environment of ALL) {
      const at = `/environments/${environment}/endpoints`;
      const made = await call(person, "POST", at, hook);
      expect(made.json().settings.url).toBe(URL_);
      const read = (await call(assistant, "GET", at)).json().items[0];
      expect(read.settings.url).toBe("https://hooks.example.com/…");
      const alone = await call(assistant, "GET", `${at}/${read.id}`);
      expect(alone.json().settings).toEqual(read.settings);
      if (environment === "production") continue;
      const settings = { ...read.settings, timeoutSeconds: 20 };
      const changed = await call(assistant, "PATCH", `${at}/${read.id}`, { settings });
      expect(changed.statusCode).toBe(200);
      expect(changed.json().settings.url).toBe("https://hooks.example.com/…");
      // Elsewhere, it would go to whoever the assistant chose.
      const moved = { url: "https://other.example.com/in", header: read.settings.url };
      for (const [method, url, body] of [
        ["PATCH", `${at}/${read.id}`, { settings: moved }],
        ["POST", at, { ...hook, name: "other", settings: moved }],
      ] as const) {
        const refused = await call(assistant, method, url, body);
        expect(refused.statusCode).toBe(400);
        expect(refused.json().detail).toMatch(/is masked/);
      }
      const kept = (await call(person, "GET", at)).json().items[0];
      expect(kept.settings).toEqual({ url: URL_, timeoutSeconds: 20 });
    }
  });

  it("say where an alert goes, and tell two webhooks of one host apart", async () => {
    const { person, assistant, call } = await setup();
    const hooks = ["one", "two"].map((path) => ({
      type: "webhook",
      url: `https://hooks.example.com/${path}`,
      endpoint: "alerts-hook",
    }));
    const settings = {
      failed: true,
      stuckAfterMinutes: null,
      acknowledgementWithinMinutes: null,
      consoleUrl: "https://edi.example.com",
      channels: hooks,
    };
    for (const environment of ALL) {
      const at = `/environments/${environment}/alert-settings`;
      expect((await call(person, "PUT", at, settings)).json().channels).toEqual(hooks);
      const read = (await call(assistant, "GET", at)).json();
      const urls = read.channels.map((channel: { url: string }) => channel.url);
      for (const url of urls)
        expect(url).toMatch(/^https:\/\/hooks\.example\.com\/…#[0-9a-f]{12}$/);
      expect(new Set(urls).size).toBe(2);
      if (environment === "production") continue;
      const { environment: _, savedAt: __, ...given } = read;
      // The first removed: the second keeps its own address.
      const left = { ...given, channels: [read.channels[1]] };
      const saved = await call(assistant, "PUT", at, left);
      expect(saved.statusCode).toBe(200);
      expect(saved.json().channels).toEqual([read.channels[1]]);
      expect((await call(person, "GET", at)).json().channels).toEqual([hooks[1]]);
      const strange = { ...hooks[0], url: "https://hooks.example.com/…#0123456789ab" };
      const refused = await call(assistant, "PUT", at, { ...given, channels: [strange] });
      expect(refused.statusCode).toBe(400);
    }
  });

  it("are not saved over what a person saves meanwhile", async () => {
    const { person, assistant, call } = await setup();
    const at = "/environments/test/alert-settings";
    const settings = {
      failed: true,
      stuckAfterMinutes: null,
      acknowledgementWithinMinutes: null,
      consoleUrl: "https://edi.example.com",
      channels: [],
    };
    expect((await call(person, "PUT", at, settings)).statusCode).toBe(200);
    const view = AlertSettingsService.prototype.view;
    const spy = vi.spyOn(AlertSettingsService.prototype, "view");
    spy.mockImplementationOnce(async function (this: AlertSettingsService, environment) {
      const read = await view.call(this, environment);
      // Saves are told apart by their time, in milliseconds.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await call(person, "PUT", at, { ...settings, stuckAfterMinutes: 45 });
      return read;
    });
    const late = await call(assistant, "PUT", at, { ...settings, failed: false });
    spy.mockRestore();
    expect(late.statusCode).toBe(409);
    expect((await call(person, "GET", at)).json()).toMatchObject({
      failed: true,
      stuckAfterMinutes: 45,
    });
  });

  it("do not count who the token is among its calls", async () => {
    const { assistant, call } = await setup();
    for (let n = 0; n <= MCP_CALLS_PER_MINUTE; n++) await call(assistant, "GET", "/auth/me");
    expect((await call(assistant, "GET", "/environments")).statusCode).toBe(200);
    const log = await call(assistant, "GET", "/audit?action=mcp.call");
    expect(log.json().items).toMatchObject([{ targetId: "GET /environments" }]);
  });
});
