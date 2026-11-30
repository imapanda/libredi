import { currentContext } from "./context.ts";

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

/** An `Error` as the fields that tell what happened, for a log line; the stack stays in the log. */
export function errorFields(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      error: error.message,
      errorName: error.name,
      ...(error.stack ? { stack: error.stack } : {}),
    };
  }
  return { error: String(error) };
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
    const context = currentContext();
    console.info(
      JSON.stringify({
        time: new Date().toISOString(),
        level,
        msg,
        service: options.service,
        ...(context === undefined
          ? {}
          : {
              traceId: context.traceId,
              spanId: context.spanId,
              ...(context.messageId === undefined ? {} : { messageId: context.messageId }),
              ...(context.correlationId === undefined
                ? {}
                : { correlationId: context.correlationId }),
            }),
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
