import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentContext, type TraceContext } from "./context.ts";
import { METRICS_CONTENT_TYPE, Registry } from "./metrics.ts";
import {
  countFromZero,
  createMetricsServer,
  instrumentServer,
  nameRoute,
  readMetricsPort,
  startObservability,
  tracerFromEnv,
} from "./observe.ts";
import { memoryExporter } from "./testing.ts";
import { Tracer } from "./tracing.ts";

const PARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A service with a few routes, instrumented the way `startService` does it. */
function service(options: { routes?: string[] } = {}) {
  const registry = new Registry();
  const exporter = memoryExporter();
  const tracer = new Tracer({ exporter, delayMs: 60_000 });
  const seen: (TraceContext | undefined)[] = [];
  const server = createServer(async (request, response) => {
    seen.push(currentContext());
    await Promise.resolve();
    seen.push(currentContext());
    if (request.url === "/boom") {
      response.writeHead(503).end("busy");
    } else if (request.url === "/hold") {
      // Never answered: the client leaves.
    } else {
      response
        .writeHead(request.url === "/healthz" || request.url === "/v1/run" ? 200 : 404)
        .end("x");
    }
  });
  instrumentServer(server, { registry, tracer, routes: options.routes ?? ["/v1/run", "/boom"] });
  return { registry, exporter, tracer, seen, server };
}

describe("countFromZero", () => {
  it("starts an answer at 0, and leaves the count of one already given", async () => {
    const registry = new Registry();
    const server = createServer((_request, response) => response.end("x"));
    instrumentServer(server, { registry, routes: ["/files"] });
    const answer = { method: "GET", route: "/files", status: "200" };
    const counted = (count: number) =>
      `libredi_http_requests_total{method="GET",route="/files",status="200"} ${count}\n`;
    countFromZero(answer, registry);
    expect(registry.render()).toContain(counted(0));
    await (await fetch(`${await listen(server)}/files`)).text();
    await vi.waitFor(() => expect(registry.render()).toContain(counted(1)));
    countFromZero(answer, registry);
    expect(registry.render()).toContain(counted(1));
  });
});

describe("nameRoute", () => {
  it("labels the request and names its span by the pattern a service gives", async () => {
    const registry = new Registry();
    const exporter = memoryExporter();
    const tracer = new Tracer({ exporter, delayMs: 60_000 });
    const server = createServer((request, response) => {
      if (request.url?.startsWith("/messages/")) nameRoute(request, "/messages/:id");
      response.end("x");
    });
    instrumentServer(server, { registry, tracer });
    const base = await listen(server);
    await (await fetch(`${base}/messages/42`)).text();
    await (await fetch(`${base}/elsewhere/42`)).text();
    await vi.waitFor(() => expect(registry.render()).toContain('route="other",status="200"} 1'));
    expect(registry.render()).toContain(
      'libredi_http_requests_total{method="GET",route="/messages/:id",status="200"} 1',
    );
    expect(registry.render()).not.toContain('42"');
    await tracer.flush();
    expect(exporter.spans.map((span) => span.attributes["http.route"])).toEqual([
      "/messages/:id",
      "other",
    ]);
  });
});

describe("instrumentServer", () => {
  it("counts the requests by method, route and status, and labels any unknown path other", async () => {
    const { registry, server } = service();
    const base = await listen(server);
    await fetch(`${base}/v1/run`, { method: "POST" });
    await fetch(`${base}/v1/run`);
    await fetch(`${base}/boom`);
    await fetch(`${base}/healthz`);
    await fetch(`${base}/users/12345`);
    await fetch(`${base}/users/67890?x=1`);
    const text = registry.render();
    expect(text).toContain(
      'libredi_http_requests_total{method="POST",route="/v1/run",status="200"} 1\n',
    );
    expect(text).toContain(
      'libredi_http_requests_total{method="GET",route="/v1/run",status="200"} 1\n',
    );
    expect(text).toContain(
      'libredi_http_requests_total{method="GET",route="/boom",status="503"} 1\n',
    );
    expect(text).toContain(
      'libredi_http_requests_total{method="GET",route="/healthz",status="200"} 1\n',
    );
    // What a client sends never becomes a label.
    expect(text).toContain(
      'libredi_http_requests_total{method="GET",route="other",status="404"} 2\n',
    );
    expect(text).not.toContain("12345");
    expect(text).toContain(
      'libredi_http_request_duration_seconds_count{method="GET",route="other"} 2\n',
    );
    expect(text).toContain("libredi_http_requests_in_flight 0\n");
  });

  it("labels a method that is not a standard one as other, so that a client cannot make labels", async () => {
    const { registry, server } = service();
    const base = await listen(server);
    for (const method of ["PURGE", "LINK", "SEARCH"]) {
      await new Promise<void>((resolve, reject) => {
        const request = httpRequest(`${base}/v1/run`, { method }, (response) => {
          response.resume();
          response.once("end", () => resolve());
        });
        request.once("error", reject);
        request.end();
      });
    }
    await fetch(`${base}/v1/run`, { method: "OPTIONS" });
    const text = registry.render();
    expect(text).toContain(
      'libredi_http_requests_total{method="other",route="/v1/run",status="200"} 3\n',
    );
    expect(text).toContain(
      'libredi_http_requests_total{method="OPTIONS",route="/v1/run",status="200"} 1\n',
    );
    for (const method of ["PURGE", "LINK", "SEARCH"]) expect(text).not.toContain(method);
  });

  it("runs the service's handlers inside the context of the request, across awaits", async () => {
    const { server, seen } = service();
    const base = await listen(server);
    await fetch(`${base}/v1/run`);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBeDefined();
    expect(seen[1]).toEqual(seen[0]);
    expect(currentContext()).toBeUndefined();
  });

  it("continues the trace and the message of the caller, and records a server span", async () => {
    const { server, seen, tracer, exporter } = service();
    const base = await listen(server);
    await fetch(`${base}/v1/run`, {
      headers: {
        traceparent: PARENT,
        baggage: "libredi.message_id=m-1,libredi.correlation_id=c-1",
      },
    });
    expect(seen[0]).toMatchObject({
      traceId: "0af7651916cd43dd8448eb211c80319c",
      sampled: true,
      messageId: "m-1",
      correlationId: "c-1",
    });
    await tracer.flush();
    expect(exporter.spans).toHaveLength(1);
    expect(exporter.spans[0]).toMatchObject({
      name: "GET /v1/run",
      kind: "server",
      traceId: "0af7651916cd43dd8448eb211c80319c",
      parentSpanId: "b7ad6b7169203331",
      attributes: {
        "http.request.method": "GET",
        "http.route": "/v1/run",
        "http.response.status_code": 200,
      },
      status: "unset",
    });
    expect(exporter.spans[0]?.spanId).toBe(seen[0]?.spanId);
  });

  it("starts a trace of its own when the header is not valid, and does not trace a health check", async () => {
    const { server, seen, tracer, exporter } = service();
    const base = await listen(server);
    await fetch(`${base}/v1/run`, {
      headers: { traceparent: "garbage", baggage: "libredi.message_id=bad id" },
    });
    await fetch(`${base}/healthz`, { headers: { traceparent: PARENT } });
    expect(seen[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(seen[0]?.traceId).not.toBe("0af7651916cd43dd8448eb211c80319c");
    expect(seen[0]).not.toHaveProperty("messageId");
    expect(seen[2]).toBeUndefined();
    await tracer.flush();
    expect(exporter.spans.map((span) => span.name)).toEqual(["GET /v1/run"]);
  });

  it("marks the span of a server error as failed", async () => {
    const { server, tracer, exporter } = service();
    const base = await listen(server);
    await fetch(`${base}/boom`);
    await fetch(`${base}/v1/run`);
    await tracer.flush();
    expect(
      exporter.spans.map((span) => [
        span.attributes["http.route"],
        span.status,
        span.statusMessage,
      ]),
    ).toEqual([
      ["/boom", "error", "HTTP 503"],
      ["/v1/run", "unset", undefined],
    ]);
  });

  it("counts a request that the client gave up on as aborted, and ends its span", async () => {
    const { server, registry, tracer, exporter } = service({ routes: ["/hold"] });
    const base = await listen(server);
    const closed = new Promise<void>((resolve) =>
      server.once("request", (_request, response) => response.once("close", () => resolve())),
    );
    const client = httpRequest(`${base}/hold`);
    client.on("error", () => undefined);
    client.end();
    // The handler has the request: now the client leaves.
    await new Promise<void>((resolve) => server.once("request", () => resolve()));
    client.destroy();
    await closed;
    expect(registry.render()).toContain(
      'libredi_http_requests_total{method="GET",route="/hold",status="aborted"} 1\n',
    );
    expect(registry.render()).toContain("libredi_http_requests_in_flight 0\n");
    await tracer.flush();
    expect(exporter.spans[0]).toMatchObject({ status: "error", statusMessage: "HTTP aborted" });
  });

  it("works for the listeners that were on the server before, all of them", async () => {
    const registry = new Registry();
    const server = createServer();
    const calls: string[] = [];
    server.on("request", (_request, response) => {
      calls.push("first");
      response.end("ok");
    });
    server.on("request", () => calls.push("second"));
    instrumentServer(server, { registry, tracer: new Tracer() });
    await fetch(`${await listen(server)}/x`);
    expect(calls).toEqual(["first", "second"]);
  });
});

describe("createMetricsServer", () => {
  it("serves the metrics of its registry at /metrics, and only there", async () => {
    const registry = new Registry();
    registry.counter("served_total", "Served.").inc();
    const base = await listen(createMetricsServer(registry));
    const response = await fetch(`${base}/metrics?x=1`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(METRICS_CONTENT_TYPE);
    expect(await response.text()).toBe(registry.render());
    const head = await fetch(`${base}/metrics`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/healthz`)).status).toBe(404);
    const post = await fetch(`${base}/metrics`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });
});

describe("readMetricsPort", () => {
  it("is none when METRICS_PORT is not set, and refuses a wrong one", () => {
    expect(readMetricsPort({})).toBeUndefined();
    expect(readMetricsPort({ METRICS_PORT: "" })).toBeUndefined();
    expect(readMetricsPort({ METRICS_PORT: "9464" })).toBe(9464);
    for (const bad of ["0", "65536", "-1", "9464x", "http", "1.5"]) {
      expect(() => readMetricsPort({ METRICS_PORT: bad }), bad).toThrow(
        /METRICS_PORT must be an integer/,
      );
    }
  });
});

describe("tracerFromEnv", () => {
  async function collector() {
    const received: { headers: Record<string, unknown>; body: string }[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push({ headers: request.headers, body: Buffer.concat(chunks).toString("utf8") });
        response.writeHead(200).end("{}");
      });
    });
    return { received, url: await listen(server) };
  }

  it("keeps no span without an endpoint, or when the SDK is disabled", async () => {
    const target = await collector();
    for (const env of [
      {},
      { OTEL_SDK_DISABLED: "true", OTEL_EXPORTER_OTLP_ENDPOINT: target.url },
    ]) {
      const tracer = tracerFromEnv("api", env);
      tracer.startSpan("x").end();
      await tracer.flush();
    }
    expect(target.received).toEqual([]);
  });

  it("sends the spans to the collector of the environment, named and authorised as it says", async () => {
    const target = await collector();
    const tracer = tracerFromEnv("api", {
      OTEL_EXPORTER_OTLP_ENDPOINT: target.url,
      OTEL_SERVICE_NAME: "libredi-api",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer abc, x-tenant=t1",
    });
    tracer.startSpan("x").end();
    await tracer.flush();
    expect(target.received).toHaveLength(1);
    expect(target.received[0]?.body).toContain('"stringValue":"libredi-api"');
    expect(target.received[0]?.headers["authorization"]).toBe("Bearer abc");
    expect(target.received[0]?.headers["x-tenant"]).toBe("t1");
  });

  it("names the service itself when OTEL_SERVICE_NAME is not set, and prefers the traces endpoint", async () => {
    const target = await collector();
    const tracer = tracerFromEnv("translator", {
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${target.url}/v1/traces`,
    });
    tracer.startSpan("x").end();
    await tracer.flush();
    expect(target.received[0]?.body).toContain('"stringValue":"translator"');
  });

  it("records the share of traces that OTEL_TRACES_SAMPLER_ARG says", async () => {
    const target = await collector();
    const tracer = tracerFromEnv("api", {
      OTEL_EXPORTER_OTLP_ENDPOINT: target.url,
      OTEL_TRACES_SAMPLER_ARG: "0",
    });
    tracer.startSpan("x").end();
    await tracer.flush();
    expect(target.received).toEqual([]);
  });

  it("stops the service at start, not later, for a setting it cannot honour", () => {
    expect(() => tracerFromEnv("api", { OTEL_TRACES_SAMPLER_ARG: "2" })).toThrow(
      /OTEL_TRACES_SAMPLER_ARG/,
    );
    expect(() => tracerFromEnv("api", { OTEL_TRACES_SAMPLER_ARG: "half" })).toThrow(
      /OTEL_TRACES_SAMPLER_ARG/,
    );
    expect(() => tracerFromEnv("api", { OTEL_EXPORTER_OTLP_ENDPOINT: "collector:4318" })).toThrow(
      /http or https URL/,
    );
    expect(() =>
      tracerFromEnv("api", {
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318",
        OTEL_EXPORTER_OTLP_PROTOCOL: "grpc",
      }),
    ).toThrow(/http\/json/);
    // Nothing to honour when nothing is asked for.
    expect(() => tracerFromEnv("api", { OTEL_EXPORTER_OTLP_PROTOCOL: "grpc" })).not.toThrow();
  });
});

describe("startObservability", () => {
  async function freePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  }

  it("serves the metrics on METRICS_PORT, with the process metrics, until stopped", async () => {
    const port = await freePort();
    const registry = new Registry();
    const observability = await startObservability("api", { METRICS_PORT: String(port) }, registry);
    const response = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("process_resident_memory_bytes");
    await observability.stop();
    await expect(fetch(`http://127.0.0.1:${port}/metrics`)).rejects.toThrow();
  });

  it("starts no server when METRICS_PORT is not set", async () => {
    const observability = await startObservability("api", {}, new Registry());
    await expect(observability.stop()).resolves.toBeUndefined();
  });

  it("says so, and goes on, when the metrics port is taken", async () => {
    const lines: Record<string, unknown>[] = [];
    vi.spyOn(console, "info").mockImplementation((line: string) => {
      lines.push(JSON.parse(line) as Record<string, unknown>);
    });
    const taken = createServer();
    servers.push(taken);
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const { port } = taken.address() as AddressInfo;
    const observability = await startObservability(
      "api",
      { METRICS_PORT: String(port) },
      new Registry(),
    );
    expect(lines.find((line) => line["msg"] === "the metrics server did not start")).toMatchObject({
      level: "error",
      service: "api",
      metricsPort: port,
    });
    await observability.stop();
  });

  it("does not wait longer than it was told for a collector that does not answer", async () => {
    const hung = createServer(() => undefined);
    const url = await listen(hung);
    const observability = await startObservability(
      "api",
      { OTEL_EXPORTER_OTLP_ENDPOINT: url },
      new Registry(),
      100,
    );
    observability.tracer.startSpan("x").end();
    const started = Date.now();
    await observability.stop();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("refuses to start with a wrong setting", async () => {
    await expect(
      startObservability("api", { METRICS_PORT: "nope" }, new Registry()),
    ).rejects.toThrow(/METRICS_PORT/);
    await expect(
      startObservability("api", { OTEL_TRACES_SAMPLER_ARG: "x" }, new Registry()),
    ).rejects.toThrow(/OTEL_TRACES_SAMPLER_ARG/);
  });
});
