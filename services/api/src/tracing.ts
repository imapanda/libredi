import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { currentContext } from "@libredi/service-kit";
import type { FastifyInstance, FastifyServerOptions } from "fastify";

/** Accepted values of an incoming X-Request-Id; anything else is replaced by a new id. */
export const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Keeps the caller's request id when it is safe to log, otherwise generates one. */
export function requestIdOf(request: IncomingMessage): string {
  const header = request.headers["x-request-id"];
  return typeof header === "string" && REQUEST_ID.test(header) ? header : randomUUID();
}

export interface TraceContext {
  readonly traceId: string;
  /** Span id of this request, the parent of the calls it makes. */
  readonly spanId: string;
  readonly flags: string;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZEROS = /^0+$/;

/**
 * Trace context of a request (W3C Trace Context, version 00): the trace of a valid incoming
 * `traceparent`, or a new trace. The request always gets a span id of its own.
 */
export function traceContextOf(header: string | string[] | undefined): TraceContext {
  const match = typeof header === "string" ? TRACEPARENT.exec(header.trim()) : null;
  const spanId = randomBytes(8).toString("hex");
  if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
    if (!ZEROS.test(match[1]) && !ZEROS.test(match[2])) {
      return { traceId: match[1], spanId, flags: match[3] };
    }
  }
  return { traceId: randomBytes(16).toString("hex"), spanId, flags: "01" };
}

/** Value of the `traceparent` header for a call made while serving this request. */
export function traceparentOf(context: TraceContext): string {
  return `00-${context.traceId}-${context.spanId}-${context.flags}`;
}

declare module "fastify" {
  interface FastifyRequest {
    /** Trace context to propagate, with traceparentOf, to the calls this request makes. */
    traceContext: TraceContext;
  }
}

/** The trace of each request, decided before its first log line. */
const traces = new WeakMap<IncomingMessage, TraceContext>();

/**
 * The trace of a request is the one its server runs it in (`runService` of service-kit), so that
 * its log lines, its span, its calls and its jobs have the same ids. Without one (a test that
 * injects its requests), it is the trace of its `traceparent`, or a new one.
 */
function traceOf(request: IncomingMessage): TraceContext {
  const known = traces.get(request);
  if (known !== undefined) return known;
  const running = currentContext();
  const trace =
    running === undefined
      ? traceContextOf(request.headers["traceparent"])
      : { traceId: running.traceId, spanId: running.spanId, flags: running.sampled ? "01" : "00" };
  traces.set(request, trace);
  return trace;
}

/**
 * The logger of a request: each of its lines carries the trace, `incoming request` included. Not
 * the message id of the caller's `baggage`: the api gives a message its id, and its lines name
 * that one.
 */
export const requestLogger: NonNullable<FastifyServerOptions["childLoggerFactory"]> = (
  logger,
  bindings,
  options,
  request,
) => {
  const { traceId, spanId } = traceOf(request);
  return logger.child({ ...bindings, traceId, spanId }, options);
};

/** Echoes the request id, and attaches the trace context to the request. */
export function registerTracing(app: FastifyInstance): void {
  app.decorateRequest("traceContext", null as unknown as TraceContext);
  app.addHook("onRequest", async (request, reply) => {
    request.traceContext = traceOf(request.raw);
    reply.header("x-request-id", request.id);
  });
}
