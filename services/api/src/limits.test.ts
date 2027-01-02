import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import {
  type ApiLimits,
  DEFAULT_LIMITS,
  databaseConnectionsFromEnv,
  idleInTransactionTimeoutMs,
  LIMIT_VARIABLES,
  limitsFromEnv,
  MAX_TIMEOUT_MS,
  SLOW_ROUTE_TIMEOUT_MS,
} from "./limits.ts";
import { createApiServer } from "./server.ts";
import type { ZodTypeProvider } from "./zod.ts";

async function setup(limits: Partial<ApiLimits>) {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const first = await tokens.create({ name: "first", role: "viewer" });
  const second = await tokens.create({ name: "second", role: "viewer" });
  const app = buildApp({
    tokens,
    limits,
    v1Routes: (scope) => {
      const api = scope.withTypeProvider<ZodTypeProvider>();
      api.get("/test/quick", { config: { access: "viewer" } }, () => ({ ok: true }));
      // Answers after ?ms milliseconds: a route that is slow on purpose.
      api.get<{ Querystring: { ms: string } }>(
        "/test/slow",
        { config: { access: "viewer" } },
        async (request) => {
          await sleep(Number(request.query.ms));
          return { ok: true };
        },
      );
      api.get<{ Querystring: { ms: string } }>(
        "/test/slow-allowed",
        { config: { access: "viewer", timeoutMs: 1_000 } },
        async (request) => {
          await sleep(Number(request.query.ms));
          return { ok: true };
        },
      );
    },
  });
  const as = (secret: string) => ({ authorization: `Bearer ${secret}` });
  return { app, first: as(first.secret), second: as(second.secret) };
}

describe("limits from the environment", () => {
  it("keeps the defaults when the variables are unset or empty", () => {
    expect(limitsFromEnv({})).toEqual(DEFAULT_LIMITS);
    const empty = Object.fromEntries(Object.keys(LIMIT_VARIABLES).map((name) => [name, ""]));
    expect(limitsFromEnv(empty)).toEqual(DEFAULT_LIMITS);
  });

  it("takes each variable that is set", () => {
    expect(
      limitsFromEnv({
        LIBREDI_API_REQUESTS_PER_MINUTE: "600",
        LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN: "300",
        LIBREDI_API_SERVICE_REQUESTS_PER_MINUTE: "30000",
        LIBREDI_API_HEADERS_TIMEOUT_MS: "5000",
        LIBREDI_API_REQUEST_TIMEOUT_MS: "60000",
        LIBREDI_API_KEEP_ALIVE_TIMEOUT_MS: "65000",
        LIBREDI_API_ROUTE_TIMEOUT_MS: "45000",
      }),
    ).toEqual({
      bodyBytes: DEFAULT_LIMITS.bodyBytes,
      downloadTimeoutMs: DEFAULT_LIMITS.downloadTimeoutMs,
      requestsPerMinute: 600,
      requestsPerMinutePerToken: 300,
      serviceRequestsPerMinute: 30_000,
      headersTimeoutMs: 5_000,
      requestTimeoutMs: 60_000,
      keepAliveTimeoutMs: 65_000,
      routeTimeoutMs: 45_000,
    });
  });

  it.each(["0", "-1", "1.5", "1e3", "ten", " 10", "9007199254740993", "2147483648"])(
    "refuses %j rather than running without a limit, or with a timer that fires at once",
    (value) => {
      expect(() => limitsFromEnv({ LIBREDI_API_ROUTE_TIMEOUT_MS: value })).toThrow(
        /LIBREDI_API_ROUTE_TIMEOUT_MS must be a whole number from 1 to 2147483647/,
      );
    },
  );

  it("sizes the pool of PostgreSQL connections from LIBREDI_API_DATABASE_CONNECTIONS (#557)", () => {
    expect(databaseConnectionsFromEnv({})).toBe(10);
    expect(databaseConnectionsFromEnv({ LIBREDI_API_DATABASE_CONNECTIONS: "" })).toBe(10);
    expect(databaseConnectionsFromEnv({ LIBREDI_API_DATABASE_CONNECTIONS: "4" })).toBe(4);
    expect(databaseConnectionsFromEnv({ LIBREDI_API_DATABASE_CONNECTIONS: "100" })).toBe(100);
    for (const value of ["0", "101", "-1", "1.5", "ten", "010"]) {
      expect(() => databaseConnectionsFromEnv({ LIBREDI_API_DATABASE_CONNECTIONS: value })).toThrow(
        "LIBREDI_API_DATABASE_CONNECTIONS must be a whole number from 1 to 100",
      );
    }
  });

  it("keeps a transaction open longer than the longest route, a promotion running its fixtures", () => {
    expect(idleInTransactionTimeoutMs(DEFAULT_LIMITS)).toBe(2 * SLOW_ROUTE_TIMEOUT_MS);
    expect(idleInTransactionTimeoutMs({ ...DEFAULT_LIMITS, routeTimeoutMs: 600_000 })).toBe(
      1_200_000,
    );
    expect(idleInTransactionTimeoutMs({ ...DEFAULT_LIMITS, routeTimeoutMs: MAX_TIMEOUT_MS })).toBe(
      MAX_TIMEOUT_MS,
    );
  });

  it("refuses a headers timeout longer than the request timeout", () => {
    expect(() =>
      limitsFromEnv({
        LIBREDI_API_HEADERS_TIMEOUT_MS: "20000",
        LIBREDI_API_REQUEST_TIMEOUT_MS: "10000",
      }),
    ).toThrow(/must not be greater than LIBREDI_API_REQUEST_TIMEOUT_MS/);
  });

  it("stops the api at start-up on a wrong limit", async () => {
    await expect(
      createApiServer({ LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN: "lots" }, false),
    ).rejects.toThrow(/LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN/);
  });

  it("gives the HTTP server the configured timeouts", () => {
    const app = buildApp({
      limits: { headersTimeoutMs: 4_000, requestTimeoutMs: 8_000, keepAliveTimeoutMs: 7_000 },
    });
    expect(app.server.headersTimeout).toBe(4_000);
    expect(app.server.requestTimeout).toBe(8_000);
    expect(app.server.keepAliveTimeout).toBe(7_000);
  });
});

describe("requests per token", () => {
  it("limits a token wherever its requests come from, and not the other tokens", async () => {
    const { app, first, second } = await setup({ requestsPerMinutePerToken: 3 });
    const call = (headers: Record<string, string>, remoteAddress: string) =>
      app.inject({ url: "/test/quick", headers, remoteAddress });
    for (const address of ["192.0.2.1", "192.0.2.2", "192.0.2.3"]) {
      expect((await call(first, address)).statusCode).toBe(200);
    }
    // A fourth address, so the limit per address is not the one that answers.
    const limited = await call(first, "192.0.2.4");
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(limited.json()).toMatchObject({
      status: 429,
      detail: expect.stringMatching(/A token may make 3 requests a minute/),
    });
    expect((await call(second, "192.0.2.4")).statusCode).toBe(200);
  });

  it("gives the connectors, which hand over the files of every partner, a limit of their own", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const { secret } = await tokens.create({ name: "connectors", role: "operator" });
    const app = buildApp({
      tokens,
      limits: { requestsPerMinute: 3, requestsPerMinutePerToken: 2, serviceRequestsPerMinute: 6 },
    });
    const send = async (headers: Record<string, string> = {}, url = "/messages/archived") =>
      (
        await app.inject({
          method: url === "/messages/archived" ? "POST" : "GET",
          url,
          headers: { authorization: `Bearer ${secret}`, ...headers },
          ...(url === "/messages/archived" ? { payload: {} } : {}),
        })
      ).statusCode;
    // Past the limits of one client, by address and by token, and up to its own: 400 is the empty
    // body, read after the limits.
    for (let n = 0; n < 6; n++) expect(await send()).toBe(400);
    expect(await send()).toBe(429);
    // Any other route, and the same one from outside (through the proxy), have the usual limits.
    expect(await send({}, "/environments")).toBe(429);
    const outside = { "x-forwarded-for": "203.0.113.7" };
    const other = (await tokens.create({ name: "other", role: "operator" })).secret;
    const from = () => send({ ...outside, authorization: `Bearer ${other}` });
    expect([await from(), await from(), await from()]).toEqual([400, 400, 429]);
    await app.close();
  });

  it("never counts a made-up token: it is refused before it can count", async () => {
    const { app } = await setup({ requestsPerMinutePerToken: 1 });
    const madeUp = { authorization: `Bearer libredi_ffffffffffffffff_${"a".repeat(43)}` };
    for (let n = 0; n < 3; n++) {
      expect((await app.inject({ url: "/test/quick", headers: madeUp })).statusCode).toBe(401);
    }
  });

  it("leaves the public routes alone", async () => {
    const { app } = await setup({ requestsPerMinutePerToken: 1, requestsPerMinute: 1 });
    for (let n = 0; n < 3; n++) {
      expect((await app.inject("/healthz")).statusCode).toBe(200);
    }
  });
});

describe("the counters of the limits", () => {
  it("are for 5,000 addresses at most: a flood of addresses takes no more memory than that", async () => {
    const { app } = await setup({ requestsPerMinute: 1 });
    const from = (client: string) =>
      app.inject({ url: "/auth/me", headers: { "x-forwarded-for": client } });
    expect((await from("192.0.2.1")).statusCode).toBe(401);
    expect((await from("192.0.2.1")).statusCode).toBe(429);
    for (let n = 0; n < 5_000; n++) await from(`10.9.${n >> 8}.${n & 255}`);
    // Forgotten, and counted again from zero (docs/operations.md, "Limits and several replicas").
    expect((await from("192.0.2.1")).statusCode).toBe(401);
  });
});

describe("requests per address, through a service on the private network", () => {
  it("counts each client a service forwards on its own: one client at its limit stops no other", async () => {
    // As the MCP server calls the api: from its container's private address, with the address of
    // its client in X-Forwarded-For, the first call of a request checking the token.
    const { app, first } = await setup({ requestsPerMinute: 3 });
    const from = (client: string, headers: Record<string, string>) =>
      app.inject({
        url: "/auth/me",
        remoteAddress: "172.20.0.5",
        headers: { ...headers, "x-forwarded-for": client },
      });
    const madeUp = { authorization: `Bearer libredi_ffffffffffffffff_${"a".repeat(43)}` };
    for (let n = 0; n < 3; n++) {
      expect((await from("203.0.113.7", madeUp)).statusCode).toBe(401);
    }
    const limited = await from("203.0.113.7", madeUp);
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    // Another client of the same service, with a real token, is not concerned.
    expect((await from("198.51.100.9", first)).statusCode).toBe(200);
  });
});

describe("the forwarders the api believes (LIBREDI_TRUSTED_FORWARDERS)", () => {
  it("counts a client by the address a named forwarder gives, and any other peer by its own", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const app = buildApp({
      tokens,
      limits: { requestsPerMinute: 2 },
      trustForwarder: (address) => address === "172.20.0.5",
    });
    const call = (peer: string, client: string) =>
      app.inject({
        url: "/auth/me",
        remoteAddress: peer,
        headers: { "x-forwarded-for": client },
      });
    // Through the proxy: three clients, each under its limit.
    for (const client of ["203.0.113.1", "203.0.113.2", "203.0.113.3"]) {
      expect((await call("172.20.0.5", client)).statusCode).toBe(401);
    }
    // Another service of the private network that says other addresses is counted as itself.
    expect((await call("172.20.0.9", "203.0.113.4")).statusCode).toBe(401);
    expect((await call("172.20.0.9", "203.0.113.5")).statusCode).toBe(401);
    expect((await call("172.20.0.9", "203.0.113.6")).statusCode).toBe(429);
  });
});

describe("route timeouts", () => {
  it("answers 503 and closes the connection when a route takes longer than its time", async () => {
    const { app, first } = await setup({ routeTimeoutMs: 50 });
    const response = await app.inject({ url: "/test/slow?ms=400", headers: first });
    expect(response.statusCode).toBe(503);
    expect(response.headers["connection"]).toBe("close");
    expect(response.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(response.json()).toMatchObject({
      status: 503,
      detail: expect.stringMatching(/took more than 0\.05 seconds.*check before you retry/),
    });
    // The late answer of the handler is dropped; the api keeps answering.
    await sleep(450);
    expect((await app.inject({ url: "/test/quick", headers: first })).statusCode).toBe(200);
  });

  it("lets a quick route answer, and a route with a longer time of its own take it", async () => {
    const { app, first } = await setup({ routeTimeoutMs: 50 });
    expect((await app.inject({ url: "/test/slow?ms=1", headers: first })).statusCode).toBe(200);
    const slow = await app.inject({ url: "/test/slow-allowed?ms=200", headers: first });
    expect(slow.statusCode).toBe(200);
    expect(slow.json()).toEqual({ ok: true });
  });

  it("gives the promotion, its check and a mapping run more time than the default", async () => {
    const routes: { url: string; timeoutMs: number | undefined }[] = [];
    const app = buildApp({
      onRoute: (route) => {
        routes.push({ url: route.url, timeoutMs: route.config?.timeoutMs });
      },
    });
    await app.ready();
    const slow = routes.filter((route) => route.timeoutMs !== undefined).map((route) => route.url);
    expect(slow.sort()).toEqual([
      "/environments/:environment/flows/:id/promotion",
      "/environments/:environment/flows/:id/promotion/check",
      "/environments/:environment/mappings/:id/versions/:version/run",
    ]);
    for (const route of routes.filter((route) => route.timeoutMs !== undefined)) {
      expect(route.timeoutMs).toBeGreaterThan(DEFAULT_LIMITS.routeTimeoutMs);
    }
  });
});
