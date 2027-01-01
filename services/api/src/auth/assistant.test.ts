import { openapi } from "@libredi/contracts/openapi";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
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
      if (answer.statusCode === 403) refused.push(id);
      if ((answer.statusCode === 403) === may) wrong.push(`${id}: ${answer.statusCode}`);
      if ((await call(person, method, url)).statusCode === 403) wrong.push(`${id}: a person`);
    }
    expect(wrong).toEqual([]);
    // Said here too, so that one more is a decision.
    expect(refused.sort()).toEqual([
      "createToken",
      "deleteEndpointSecret",
      "promoteFlow",
      "receiveArchivedMessage",
      "revokeToken",
      "rotateToken",
      "setEndpointSecret",
    ]);
  });

  it("changes nothing in production, and each of its calls is in the audit log", async () => {
    const partner = { name: "Sample Retail" };
    const before = (await log.list({ limit: 100, action: "mcp.call" })).items.length;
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
    const { items } = await log.list({ limit: 100, action: "mcp.call" });
    expect(items.length === 100 || items.length === before + 2).toBe(true);
    expect(items.slice(0, 2)).toMatchObject([
      { via: "api", outcome: "success", environment: "test", details: { tool: null, status: 201 } },
      { via: "api", outcome: "refused", environment: "production", details: { status: 403 } },
    ]);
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
    expect((await tokens.revoke(token.id))?.revokedAt).not.toBeNull();
    expect(await tokens.hasActiveAdmin()).toBe(true);
  });

  it("leaves no active administrator when it is the only one", async () => {
    const tokens = setup();
    await tokens.create({ name: "assistant", role: "admin", assistant: true });
    expect(await tokens.hasActiveAdmin()).toBe(false);
  });
});
