import { currentContext, type TraceContext } from "./context.ts";
import { describeError } from "./error-info.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

/** The fields of a line that a call cannot set. */
const RESERVED = new Set([
  "time",
  "level",
  "msg",
  "service",
  "traceId",
  "spanId",
  "messageId",
  "correlationId",
]);

const RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface LoggerOptions {
  readonly service: string;
  /** Least level written. Default: LOG_LEVEL, then info. */
  readonly level?: LogLevel;
}

/** The level that LOG_LEVEL asks for; a wrong value is info, since a logger must never stop a service. */
export function readLogLevel(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const raw = env["LOG_LEVEL"]?.toLowerCase();
  return raw === "debug" || raw === "info" || raw === "warn" || raw === "error" ? raw : "info";
}

/**
 * What a log line says about an error at any level: its name, its code and its position, which tell
 * what kind of failure it was and say nothing of the document. The text of an error is left out,
 * because the errors of the engine quote values of the file (a price, a GLN, a name), so it can hold
 * data of a partner: see {@link errorDetails}.
 */
export function errorFields(error: unknown): Record<string, unknown> {
  const { name, code, position } = describeError(error);
  return {
    errorName: name,
    ...(code === undefined ? {} : { errorCode: code }),
    ...(position === undefined ? {} : { errorPosition: position }),
  };
}

/**
 * The text and the stack of an error, for a line written at the debug level, which an operator turns
 * on to find a bug (`LOG_LEVEL=debug`). **They can hold data of a partner**, quoted by the engine from
 * the file it failed on: a debug log is customer data and is kept as such.
 */
export function errorDetails(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return { error: error.message, ...(error.stack ? { stack: error.stack } : {}) };
  }
  return { error: String(error) };
}

/**
 * The ids that a log line carries: those of the work that is running, if it has a trace context.
 * A service that writes its lines without {@link createLogger} adds them itself.
 */
export function contextFields(
  context: TraceContext | undefined = currentContext(),
): Record<string, string> {
  if (context === undefined) return {};
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    ...(context.messageId === undefined ? {} : { messageId: context.messageId }),
    ...(context.correlationId === undefined ? {} : { correlationId: context.correlationId }),
  };
}

/**
 * Structured logs: one JSON object per line on the standard output, which a container runtime
 * collects. The fields of a call come after the standard ones and cannot replace them; when the
 * work has a trace context, the line carries its `traceId`, `spanId`, `messageId` and
 * `correlationId`, which is what lets a message be followed across services.
 */
export function createLogger(options: LoggerOptions): Logger {
  const threshold = RANK[options.level ?? readLogLevel()];
  const write = (level: LogLevel, msg: string, fields: Record<string, unknown> = {}): void => {
    if (RANK[level] < threshold) return;
    console.info(
      JSON.stringify({
        time: new Date().toISOString(),
        level,
        msg,
        service: options.service,
        ...contextFields(),
        ...Object.fromEntries(Object.entries(fields).filter(([key]) => !RESERVED.has(key))),
      }),
    );
  };
  return {
    debug: (msg, fields) => write("debug", msg, fields),
    info: (msg, fields) => write("info", msg, fields),
    warn: (msg, fields) => write("warn", msg, fields),
    error: (msg, fields) => write("error", msg, fields),
  };
}
