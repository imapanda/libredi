import type { AddressInfo } from "node:net";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { openapi } from "@libredi/contracts/openapi";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp, ShutdownSignal } from "./app.ts";
import { tcpCheck } from "./readiness.ts";
import type { ZodTypeProvider } from "./zod.ts";

const ok = async () => {};
const down = async () => {
  throw new Error("connection refused by 10.0.0.5");
};
const hanging = () => new Promise<void>(() => {});

/** An app with test-only routes, to exercise validation and errors without real endpoints. */
function appWithTestRoutes(readiness = {}) {
  const app = buildApp({ readiness });
  const api = app.withTypeProvider<ZodTypeProvider>();
  api.post(
    "/test/echo",
    {
      schema: {
        body: z.strictObject({ name: z.string().min(1), items: z.array(z.int()) }),
        response: { 200: z.strictObject({ name: z.string() }) },
      },
    },
    (request) => ({ name: request.body.name }),
  );
  api.get("/test/trace", (request) => request.traceContext);
  api.get("/test/crash", () => {
    throw new Error("secret connection string postgres://user:pw@db");
  });
  api.get(
    "/test/leak",
    {
      schema: { response: { 200: z.strictObject({ name: z.string() }) } },
    },
    () => ({ name: "x", password: "hunter2" }) as unknown as { name: string },
  );
  return app;
}

describe("health endpoints", () => {
  it("/healthz answers while the process runs, whatever the dependencies", async () => {
    const app = buildApp({ readiness: { database: down } });
    const response = await app.inject("/healthz");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok", service: "api" });
  });

  it("/readyz is 200 when every check passes", async () => {
    const response = await buildApp({ readiness: { database: ok } }).inject("/readyz");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({
      status: "ready",
      service: "api",
      checks: { database: "ok" },
    });
  });

  it("/readyz is 503 when the database is down, without leaking the reason", async () => {
    const response = await buildApp({ readiness: { database: down, other: ok } }).inject("/readyz");
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      status: "not_ready",
      service: "api",
      checks: { database: "failed", other: "ok" },
    });
    expect(response.body).not.toContain("10.0.0.5");
  });

  it("/readyz fails a check that does not answer in time", async () => {
    const response = await buildApp({ readiness: { database: hanging } }).inject("/readyz");
    expect(response.statusCode).toBe(503);
  }, 5_000);

  it("the TCP database check follows whether the port accepts connections", async () => {
    const listener: NetServer = createNetServer((socket) => socket.end());
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const { port } = listener.address() as AddressInfo;
    const check = tcpCheck("127.0.0.1", port);
    await expect(check(AbortSignal.timeout(1_000))).resolves.toBeUndefined();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await expect(check(AbortSignal.timeout(1_000))).rejects.toThrow();
  });
});

describe("/openapi.json", () => {
  it("serves the contract of contracts/openapi/api.yaml", async () => {
    const response = await buildApp().inject("/openapi.json");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(openapi);
  });
});

describe("request ids and trace context", () => {
  const app = appWithTestRoutes();
  afterAll(() => app.close());

  it("keeps a valid X-Request-Id and sends it back", async () => {
    const response = await app.inject({ url: "/healthz", headers: { "x-request-id": "abc-123" } });
    expect(response.headers["x-request-id"]).toBe("abc-123");
  });

  it("replaces an X-Request-Id that is unsafe to log", async () => {
    const response = await app.inject({
      url: "/healthz",
      headers: { "x-request-id": "bad\u0007id with spaces" },
    });
    expect(response.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("continues the trace of a valid traceparent with a new span", async () => {
    const traceparent = "00-12345678901234567890123456789012-1234567890123456-01";
    const response = await app.inject({ url: "/test/trace", headers: { traceparent } });
    const context = response.json();
    expect(context.traceId).toBe("12345678901234567890123456789012");
    expect(context.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(context.spanId).not.toBe("1234567890123456");
    expect(context.flags).toBe("01");
  });

  it.each([
    ["malformed", "garbage"],
    ["an all-zero trace id", "00-00000000000000000000000000000000-1234567890123456-01"],
    ["an upper-case trace id", "00-1234567890ABCDEF1234567890ABCDEF-1234567890123456-01"],
  ])("starts a new trace when traceparent is %s", async (_label, traceparent) => {
    const response = await app.inject({ url: "/test/trace", headers: { traceparent } });
    const context = response.json();
    expect(context.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(context.traceId).not.toBe(traceparent.split("-")[1]?.toLowerCase());
  });
});

describe("problem details (RFC 9457)", () => {
  const app = appWithTestRoutes();
  afterAll(() => app.close());

  it("answers an unknown route with 404", async () => {
    const response = await app.inject({ url: "/missing", headers: { "x-request-id": "r-404" } });
    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toBe("application/problem+json; charset=utf-8");
    expect(response.json()).toEqual({
      type: "about:blank",
      title: "Not Found",
      status: 404,
      requestId: "r-404",
    });
  });

  it("lists each invalid part of the body with a JSON Pointer", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/test/echo",
      payload: { name: "", items: [1, "two"] },
    });
    expect(response.statusCode).toBe(400);
    const problem = response.json();
    expect(problem.title).toBe("Bad Request");
    expect(problem.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ location: "body", path: "/name" }),
        expect.objectContaining({ location: "body", path: "/items/1" }),
      ]),
    );
  });

  it("refuses malformed JSON and oversized bodies with a problem", async () => {
    const malformed = await app.inject({
      method: "POST",
      url: "/test/echo",
      headers: { "content-type": "application/json" },
      payload: "{",
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.headers["content-type"]).toMatch(/^application\/problem\+json/);

    const large = await app.inject({
      method: "POST",
      url: "/test/echo",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ name: "x".repeat(2 * 1024 * 1024), items: [] }),
    });
    expect(large.statusCode).toBe(413);
    expect(large.json().title).toBe("Payload Too Large");
  });

  it("hides the details of a server error", async () => {
    const response = await app.inject("/test/crash");
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("postgres://");
    expect(response.json().detail).toMatch(/request id/);
  });

  it("refuses to send a reply that does not match its schema", async () => {
    const response = await app.inject("/test/leak");
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("hunter2");
  });

  it("validates a valid body and types the handler from the schema", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/test/echo",
      payload: { name: "partner", items: [1, 2] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ name: "partner" });
  });
});

describe("shutdown", () => {
  it("refuses new API requests with 503 and Connection: close once shutdown begins", async () => {
    const shutdown = new ShutdownSignal();
    const app = buildApp({
      shutdown,
      readiness: { database: ok },
      v1Routes: (scope) =>
        scope.get("/test/work", { config: { access: "viewer" } }, () => ({ ok: true })),
    });
    // Without a token: refused by the authentication, until shutdown refuses everything first.
    expect((await app.inject("/test/work")).statusCode).toBe(401);
    expect((await app.inject("/readyz")).statusCode).toBe(200);

    shutdown.begin();
    const refused = await app.inject("/test/work");
    expect(refused.statusCode).toBe(503);
    expect(refused.headers["connection"]).toBe("close");
    expect(refused.headers["content-type"]).toMatch(/^application\/problem\+json/);

    const readiness = await app.inject("/readyz");
    expect(readiness.statusCode).toBe(503);
    expect(readiness.json()).toMatchObject({ status: "not_ready" });
    // Liveness stays up: the process is draining, not broken.
    expect((await app.inject("/healthz")).statusCode).toBe(200);
  });

  it("runs the close hooks, where pools are released", async () => {
    const app = buildApp();
    let closed = false;
    app.addHook("onClose", async () => {
      closed = true;
    });
    await app.ready();
    await app.close();
    expect(closed).toBe(true);
  });
});
