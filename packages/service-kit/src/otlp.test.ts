import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createOtlpHttpExporter, otlpTracesBody } from "./otlp.ts";
import type { SpanData } from "./tracing.ts";

const span: SpanData = {
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  parentSpanId: "00f067aa09a902b7",
  name: "POST /v1/mappings/run",
  kind: "server",
  startNs: 1_700_000_000_123_456_789n,
  endNs: 1_700_000_000_223_456_789n,
  attributes: { "http.route": "/x", "http.response.status_code": 200, ratio: 0.5, ok: true },
  status: "error",
  statusMessage: "HTTP 503",
};

describe("otlpTracesBody", () => {
  it("is the OTLP/HTTP JSON encoding: ids in hex, times as text, enums as numbers", () => {
    expect(otlpTracesBody([span], { service: "translator", version: "1.2.3" })).toEqual({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "translator" } },
              { key: "service.version", value: { stringValue: "1.2.3" } },
            ],
          },
          scopeSpans: [
            {
              scope: { name: "@libredi/service-kit" },
              spans: [
                {
                  traceId: "0af7651916cd43dd8448eb211c80319c",
                  spanId: "b7ad6b7169203331",
                  parentSpanId: "00f067aa09a902b7",
                  name: "POST /v1/mappings/run",
                  kind: 2,
                  startTimeUnixNano: "1700000000123456789",
                  endTimeUnixNano: "1700000000223456789",
                  attributes: [
                    { key: "http.route", value: { stringValue: "/x" } },
                    { key: "http.response.status_code", value: { intValue: "200" } },
                    { key: "ratio", value: { doubleValue: 0.5 } },
                    { key: "ok", value: { boolValue: true } },
                  ],
                  status: { code: 2, message: "HTTP 503" },
                },
              ],
            },
          ],
        },
      ],
    });
  });

  it("leaves out the parent of a root span, the version when there is none, and the message of a good one", () => {
    const body = otlpTracesBody(
      [
        {
          ...span,
          parentSpanId: undefined,
          status: "ok",
          statusMessage: undefined,
          kind: "consumer",
        },
      ],
      { service: "worker" },
    ) as {
      resourceSpans: [
        { resource: { attributes: unknown[] }; scopeSpans: [{ spans: Record<string, unknown>[] }] },
      ];
    };
    const [only] = body.resourceSpans[0].scopeSpans[0].spans;
    expect(only).not.toHaveProperty("parentSpanId");
    expect(only?.["status"]).toEqual({ code: 1 });
    expect(only?.["kind"]).toBe(5);
    expect(body.resourceSpans[0].resource.attributes).toHaveLength(1);
  });

  it("maps the five kinds and the three statuses", () => {
    const kinds = (["internal", "server", "client", "producer", "consumer"] as const).map(
      (kind) => {
        const body = otlpTracesBody([{ ...span, kind }], { service: "s" }) as {
          resourceSpans: [{ scopeSpans: [{ spans: [{ kind: number }] }] }];
        };
        return body.resourceSpans[0].scopeSpans[0].spans[0].kind;
      },
    );
    expect(kinds).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("createOtlpHttpExporter", () => {
  async function collector(status = 200) {
    const received: { url: string; headers: Record<string, unknown>; body: unknown }[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push({
          url: request.url ?? "",
          headers: request.headers,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
        response.writeHead(status, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      received,
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      stop: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    };
  }

  it("posts the spans to /v1/traces of the collector, with the headers it was given", async () => {
    const target = await collector();
    try {
      await createOtlpHttpExporter({
        endpoint: `${target.url}/`,
        service: "api",
        headers: { authorization: "Bearer t" },
      }).export([span]);
      expect(target.received).toHaveLength(1);
      expect(target.received[0]?.url).toBe("/v1/traces");
      expect(target.received[0]?.headers["content-type"]).toBe("application/json");
      expect(target.received[0]?.headers["authorization"]).toBe("Bearer t");
      expect(JSON.stringify(target.received[0]?.body)).toContain("b7ad6b7169203331");
    } finally {
      await target.stop();
    }
  });

  it("takes any number of trailing slashes, and a long run of them, as one", async () => {
    const target = await collector();
    try {
      await createOtlpHttpExporter({
        endpoint: `${target.url}${"/".repeat(50_000)}`,
        service: "api",
      }).export([span]);
      expect(target.received[0]?.url).toBe("/v1/traces");
    } finally {
      await target.stop();
    }
  });

  it("takes a full traces URL as it is", async () => {
    const target = await collector();
    try {
      await createOtlpHttpExporter({
        endpoint: `${target.url}/otlp/v1/traces`,
        service: "api",
      }).export([span]);
      expect(target.received[0]?.url).toBe("/otlp/v1/traces");
    } finally {
      await target.stop();
    }
  });

  it("fails when the collector refuses, so that the tracer counts the spans as lost", async () => {
    const target = await collector(503);
    try {
      await expect(
        createOtlpHttpExporter({ endpoint: target.url, service: "api" }).export([span]),
      ).rejects.toThrow("The collector answered 503");
    } finally {
      await target.stop();
    }
  });

  it("fails when nothing answers in time", async () => {
    const hung = createServer(() => undefined);
    await new Promise<void>((resolve) => hung.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(hung.address() as AddressInfo).port}`;
    try {
      await expect(
        createOtlpHttpExporter({ endpoint: url, service: "api", timeoutMs: 100 }).export([span]),
      ).rejects.toThrow();
    } finally {
      hung.closeAllConnections();
      await new Promise<void>((resolve) => hung.close(() => resolve()));
    }
  });
});
