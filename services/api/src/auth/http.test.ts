import { describe, expect, it } from "vitest";
import { buildApp, LIMITS } from "../app.ts";
import type { ZodTypeProvider } from "../zod.ts";
import { InMemoryTokenRepository } from "./repository.ts";
import { ROLES, type Role } from "./roles.ts";
import { TokenService } from "./service.ts";

async function setup() {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const secrets = {} as Record<Role, string>;
  const ids = {} as Record<Role, string>;
  for (const role of ROLES) {
    const created = await tokens.create({ name: role, role });
    secrets[role] = created.secret;
    ids[role] = created.token.id;
  }
  // A route per role inside the authenticated plugin, to test the hook on each of them.
  const app = buildApp({
    tokens,
    v1Routes: (scope) => {
      const api = scope.withTypeProvider<ZodTypeProvider>();
      for (const role of ROLES) {
        api.get(`/test/${role}`, { config: { access: role } }, () => ({ ok: true }));
      }
    },
  });
  const as = (role: Role) => ({ authorization: `Bearer ${secrets[role]}` });
  return { app, tokens, secrets, ids, as };
}

describe("authentication", () => {
  it("answers 401 with WWW-Authenticate when no token is sent", async () => {
    const { app } = await setup();
    const response = await app.inject("/auth/me");
    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe("Bearer");
    expect(response.headers["content-type"]).toMatch(/^application\/problem\+json/);
  });

  it.each([
    ["an unknown scheme", "Basic dXNlcjpwYXNz"],
    ["a malformed token", "Bearer not-a-token"],
    ["an unknown token", `Bearer libredi_ffffffffffffffff_${"a".repeat(43)}`],
  ])("answers 401 to %s", async (_label, authorization) => {
    const { app } = await setup();
    const response = await app.inject({ url: "/auth/me", headers: { authorization } });
    expect(response.statusCode).toBe(401);
  });

  it("refuses an environment that is not one name, whatever the schema of the route", async () => {
    const { app, as } = await setup();
    const get = (query: string) =>
      app.inject({ url: `/test/viewer?${query}`, headers: as("viewer") });
    expect((await get("environment=test")).statusCode).toBe(200);
    expect((await get("environment=production")).statusCode).toBe(403);
    expect((await get("environment=test&environment=production")).statusCode).toBe(403);
  });

  it("lets public routes through without a token", async () => {
    const { app } = await setup();
    expect((await app.inject("/healthz")).statusCode).toBe(200);
    expect((await app.inject("/openapi.json")).statusCode).toBe(200);
  });

  it("checks the token before reading the body", async () => {
    const { app } = await setup();
    const response = await app.inject({ method: "POST", url: "/tokens", payload: "{" });
    expect(response.statusCode).toBe(401);
  });

  it("refuses to start with an authenticated route that has no access rule", async () => {
    const app = buildApp({ v1Routes: (scope) => scope.get("/test/open", () => "x") });
    await expect(app.ready()).rejects.toThrow(/config\.access/);
  });

  it("keeps the public routes out of the authentication", async () => {
    const { app } = await setup();
    const response = await app.inject({
      url: "/readyz",
      headers: { authorization: "Bearer garbage" },
    });
    expect(response.statusCode).toBe(200);
  });
});

describe("rate limit", () => {
  it("counts failed attempts per client address and answers 429, but never limits health", async () => {
    const app = buildApp();
    const attempt = (ip: string) =>
      app.inject({
        url: "/auth/me",
        remoteAddress: ip,
        headers: { authorization: "Bearer wrong" },
      });
    for (let n = 0; n < LIMITS.requestsPerMinute; n++) {
      expect((await attempt("192.0.2.1")).statusCode).toBe(401);
    }
    const limited = await attempt("192.0.2.1");
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(limited.headers["retry-after"]).toBeDefined();
    expect((await attempt("192.0.2.2")).statusCode).toBe(401);
    expect((await app.inject({ url: "/healthz", remoteAddress: "192.0.2.1" })).statusCode).toBe(
      200,
    );
  }, 30_000);
});

describe("roles", () => {
  const cases = ROLES.flatMap((granted) =>
    ROLES.map(
      (required) => [granted, required, ROLES.indexOf(granted) >= ROLES.indexOf(required)] as const,
    ),
  );

  it.each(cases)("a %s token on a %s route: allowed %s", async (granted, required, allowed) => {
    const { app, as } = await setup();
    const response = await app.inject({ url: `/test/${required}`, headers: as(granted) });
    expect(response.statusCode).toBe(allowed ? 200 : 403);
  });

  it.each([
    ["GET", "/tokens"],
    ["POST", "/tokens"],
    ["DELETE", "/tokens/0123456789abcdef"],
  ] as const)("%s %s needs the admin role", async (method, url) => {
    const { app, as } = await setup();
    for (const role of ["viewer", "operator"] as const) {
      const response = await app.inject({
        method,
        url,
        headers: as(role),
        ...(method === "POST" ? { payload: { name: "x", role: "viewer" } } : {}),
      });
      expect(response.statusCode).toBe(403);
      expect(response.json().detail).toMatch(/admin role/);
    }
  });
});

describe("token endpoints", () => {
  it("/auth/me describes the caller's token", async () => {
    const { app, as, ids } = await setup();
    const response = await app.inject({ url: "/auth/me", headers: as("operator") });
    expect(response.json()).toMatchObject({ id: ids.operator, role: "operator", revokedAt: null });
  });

  it("creates a token whose secret is shown once and works at once", async () => {
    const { app, as } = await setup();
    const created = await app.inject({
      method: "POST",
      url: "/tokens",
      headers: as("admin"),
      payload: { name: "erp import", role: "operator", expiresInDays: 30 },
    });
    expect(created.statusCode).toBe(201);
    expect(created.headers["cache-control"]).toBe("no-store");
    const { token, secret } = created.json();
    expect(token).toMatchObject({ name: "erp import", role: "operator" });

    const me = await app.inject({
      url: "/auth/me",
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(me.json().id).toBe(token.id);

    const list = await app.inject({ url: "/tokens", headers: as("admin") });
    expect(list.json().items.map((item: { id: string }) => item.id)).toContain(token.id);
    expect(list.body).not.toContain(secret.slice(-43));
    expect(list.body).not.toMatch(/secretHash|[0-9a-f]{64}/);
  });

  it("validates the new token", async () => {
    const { app, as } = await setup();
    const response = await app.inject({
      method: "POST",
      url: "/tokens",
      headers: as("admin"),
      payload: { name: "", role: "root" },
    });
    expect(response.statusCode).toBe(400);
  });

  it("refuses to revoke the last active admin token with 409", async () => {
    const { app, as, ids } = await setup();
    const response = await app.inject({
      method: "DELETE",
      url: `/tokens/${ids.admin}`,
      headers: as("admin"),
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().detail).toMatch(/last active admin token/);
    expect((await app.inject({ url: "/auth/me", headers: as("admin") })).statusCode).toBe(200);
  });

  it("returns the expiry of a created token, 90 days by default", async () => {
    const { app, as } = await setup();
    const created = await app.inject({
      method: "POST",
      url: "/tokens",
      headers: as("admin"),
      payload: { name: "default", role: "viewer" },
    });
    const { createdAt, expiresAt } = created.json().token;
    expect(Date.parse(expiresAt) - Date.parse(createdAt)).toBe(90 * 24 * 60 * 60 * 1000);
  });

  it("revokes a token, which then gets 401", async () => {
    const { app, as, ids } = await setup();
    const revoked = await app.inject({
      method: "DELETE",
      url: `/tokens/${ids.viewer}`,
      headers: as("admin"),
    });
    expect(revoked.statusCode).toBe(204);
    expect((await app.inject({ url: "/auth/me", headers: as("viewer") })).statusCode).toBe(401);

    const again = await app.inject({
      method: "DELETE",
      url: `/tokens/${ids.viewer}`,
      headers: as("admin"),
    });
    expect(again.statusCode).toBe(204);
    const missing = await app.inject({
      method: "DELETE",
      url: "/tokens/ffff",
      headers: as("admin"),
    });
    expect(missing.statusCode).toBe(404);
  });
});
