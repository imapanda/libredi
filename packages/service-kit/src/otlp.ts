import type { AttributeValue, SpanData, SpanExporter, SpanKind } from "./tracing.ts";

export interface OtlpExporterOptions {
  /** The collector: `http://collector:4318` (the path /v1/traces is added), or the full URL. */
  readonly endpoint: string;
  /** Reported as `service.name`. */
  readonly service: string;
  /** Reported as `service.version`. */
  readonly version?: string;
  /** Sent with every request, for a collector that wants a token. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Longest wait for the collector, in milliseconds. Default 5000. */
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

const KIND: Readonly<Record<SpanKind, number>> = {
  internal: 1,
  server: 2,
  client: 3,
  producer: 4,
  consumer: 5,
};
const STATUS = { unset: 0, ok: 1, error: 2 } as const;

/** An OTLP/JSON attribute. A whole number is an `intValue`, written as text as protobuf JSON does. */
function attribute(key: string, value: AttributeValue) {
  if (typeof value === "string") return { key, value: { stringValue: value } };
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  return Number.isInteger(value)
    ? { key, value: { intValue: String(value) } }
    : { key, value: { doubleValue: value } };
}

/**
 * The request body of OTLP/HTTP with JSON encoding (`POST /v1/traces`): trace and span ids are
 * hexadecimal strings, times are nanoseconds since the epoch written as text.
 */
export function otlpTracesBody(
  spans: readonly SpanData[],
  resource: { service: string; version?: string | undefined },
): unknown {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            attribute("service.name", resource.service),
            ...(resource.version === undefined
              ? []
              : [attribute("service.version", resource.version)]),
          ],
        },
        scopeSpans: [
          {
            scope: { name: "@libredi/service-kit" },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
              name: span.name,
              kind: KIND[span.kind],
              startTimeUnixNano: String(span.startNs),
              endTimeUnixNano: String(span.endNs),
              attributes: Object.entries(span.attributes).map(([key, value]) =>
                attribute(key, value),
              ),
              status: {
                code: STATUS[span.status],
                ...(span.statusMessage === undefined ? {} : { message: span.statusMessage }),
              },
            })),
          },
        ],
      },
    ],
  };
}

export function createOtlpHttpExporter(options: OtlpExporterOptions): SpanExporter {
  // The trailing slashes are cut by hand: a regular expression on a value of the environment can be slow.
  let end = options.endpoint.length;
  while (end > 0 && options.endpoint[end - 1] === "/") end -= 1;
  const base = options.endpoint.slice(0, end);
  const url = base.endsWith("/v1/traces") ? base : `${base}/v1/traces`;
  const send = options.fetch ?? fetch;
  return {
    async export(spans) {
      const response = await send(url, {
        method: "POST",
        headers: { ...options.headers, "content-type": "application/json" },
        body: JSON.stringify(
          otlpTracesBody(spans, { service: options.service, version: options.version }),
        ),
        signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
      });
      // The body is not needed; reading it lets the connection be reused.
      await response.arrayBuffer().catch(() => undefined);
      if (!response.ok) {
        throw new Error(`The collector answered ${response.status}`);
      }
    },
  };
}
