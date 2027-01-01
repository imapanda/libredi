import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { currentContext, nameRoute } from "@libredi/service-kit";
import type { FastifyInstance } from "fastify";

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
 * `traceparent`, or a new trace. The request always gets a span id of its own. For an api that
 * service-kit does not run (a test): one that it runs has the context that service-kit gave it.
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

/** The context service-kit runs the request in: its span, its logs and its jobs then say one trace. */
function running(): TraceContext | undefined {
  const context = currentContext();
  return context === undefined
    ? undefined
    : {
        traceId: context.traceId,
        spanId: context.spanId,
        flags: context.sampled ? "01" : "00",
      };
}

/**
 * Echoes the request id, attaches the trace context to the request and its logs, and names the route
 * for the metrics: its pattern, as declared, never the path a client sends.
 */
export function registerTracing(app: FastifyInstance): void {
  app.decorateRequest("traceContext", null as unknown as TraceContext);
  app.addHook("onRequest", async (request, reply) => {
    const context = running();
    request.traceContext = context ?? traceContextOf(request.headers["traceparent"]);
    // The lines of a request that service-kit runs have the trace already (pinoOptions).
    if (context === undefined) {
      request.log = request.log.child({ traceId: request.traceContext.traceId });
    }
    if (request.routeOptions.url !== undefined) nameRoute(request.raw, request.routeOptions.url);
    reply.header("x-request-id", request.id);
  });
}
