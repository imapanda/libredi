import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

/**
 * Where a piece of work stands in a trace, and which message it works on. It follows the work
 * through every `await` (AsyncLocalStorage), so that logs, spans and calls to other services made
 * for a message all carry the same identifiers without passing them around.
 */
export interface TraceContext {
  /** W3C trace id: 32 lower-case hexadecimal digits. */
  readonly traceId: string;
  /** The span that is running: 16 hexadecimal digits. */
  readonly spanId: string;
  /** Whether the trace is recorded and exported (the sampled flag of W3C Trace Context). */
  readonly sampled: boolean;
  /** The Libredi message the work is for: the same in every service the message goes through. */
  readonly messageId?: string;
  /** Groups the jobs of one flow run. */
  readonly correlationId?: string;
}

const storage = new AsyncLocalStorage<TraceContext>();

/** The context of the work that is running, if it has one. */
export const currentContext = (): TraceContext | undefined => storage.getStore();

/** Runs `fn` with `context` as the current one, for it and for everything it starts. */
export function runWithContext<T>(context: TraceContext, fn: () => T): T {
  return storage.run(context, fn);
}

const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const isZero = (id: string): boolean => /^0+$/.test(id);

export function newTraceId(): string {
  let id = hex(16);
  while (isZero(id)) id = hex(16);
  return id;
}

export function newSpanId(): string {
  let id = hex(8);
  while (isZero(id)) id = hex(8);
  return id;
}

/** What a `traceparent` header says. */
export interface RemoteParent {
  readonly traceId: string;
  readonly spanId: string;
  readonly sampled: boolean;
}

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

/**
 * Reads a W3C `traceparent` header. Anything that is not valid, version ff, an all-zero id,
 * upper-case digits, extra fields in version 00, is no parent: the work starts a trace of its own.
 */
export function parseTraceparent(header: string | undefined): RemoteParent | undefined {
  const match = header === undefined ? null : TRACEPARENT.exec(header.trim());
  if (match === null) return undefined;
  const [, version, traceId, spanId, flags, rest] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
    string | undefined,
  ];
  if (version === "ff" || (version === "00" && rest !== undefined)) return undefined;
  if (isZero(traceId) || isZero(spanId)) return undefined;
  return { traceId, spanId, sampled: (Number.parseInt(flags, 16) & 1) === 1 };
}

export function formatTraceparent(context: Pick<TraceContext, "traceId" | "spanId" | "sampled">) {
  return `00-${context.traceId}-${context.spanId}-${context.sampled ? "01" : "00"}`;
}

/** What may be a message or correlation id: a UUID, or any short token; never free text. */
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
export const isSafeId = (value: unknown): value is string =>
  typeof value === "string" && SAFE_ID.test(value);

const MESSAGE_KEY = "libredi.message_id";
const CORRELATION_KEY = "libredi.correlation_id";

/** The ids of a W3C `baggage` header that Libredi uses; the rest of the header is ignored. */
export function parseBaggage(header: string | undefined): {
  messageId?: string;
  correlationId?: string;
} {
  const found: { messageId?: string; correlationId?: string } = {};
  for (const member of (header ?? "").split(",")) {
    const [pair] = member.split(";", 1);
    const equals = pair?.indexOf("=") ?? -1;
    if (pair === undefined || equals < 1) continue;
    const key = pair.slice(0, equals).trim();
    let value: string;
    try {
      value = decodeURIComponent(pair.slice(equals + 1).trim());
    } catch {
      continue;
    }
    if (!isSafeId(value)) continue;
    if (key === MESSAGE_KEY) found.messageId = value;
    if (key === CORRELATION_KEY) found.correlationId = value;
  }
  return found;
}

/** The headers that make another service continue this trace and work for the same message. */
export function propagationHeaders(
  context: TraceContext | undefined = currentContext(),
): Record<string, string> {
  if (context === undefined) return {};
  const baggage = [
    context.messageId === undefined ? undefined : `${MESSAGE_KEY}=${context.messageId}`,
    context.correlationId === undefined ? undefined : `${CORRELATION_KEY}=${context.correlationId}`,
  ].filter((member) => member !== undefined);
  return {
    traceparent: formatTraceparent(context),
    ...(baggage.length === 0 ? {} : { baggage: baggage.join(",") }),
  };
}

/** What an incoming request says about the trace and the message it belongs to. */
export function remoteContextOf(headers: IncomingHttpHeaders): {
  parent: RemoteParent | undefined;
  messageId?: string;
  correlationId?: string;
} {
  const one = (value: string | string[] | undefined): string | undefined =>
    Array.isArray(value) ? value.join(",") : value;
  return {
    parent: parseTraceparent(one(headers["traceparent"])),
    ...parseBaggage(one(headers["baggage"])),
  };
}

/**
 * The fields to put in a job or a call that continues the current work: its `traceparent` and the
 * ids of the message (the names of contracts/jobs/job-envelope.schema.json).
 */
export function traceFields(context: TraceContext | undefined = currentContext()): {
  traceparent?: string;
  messageId?: string;
  correlationId?: string;
} {
  if (context === undefined) return {};
  return {
    traceparent: formatTraceparent(context),
    ...(context.messageId === undefined ? {} : { messageId: context.messageId }),
    ...(context.correlationId === undefined ? {} : { correlationId: context.correlationId }),
  };
}
