import type { Outcome } from "@libredi/queue";
import { contextFields, type LogLevel, readLogLevel } from "@libredi/service-kit";

export type LogEntry = Record<string, unknown>;

const RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * `write`, for the entries at or above the level of LOG_LEVEL (info by default); an entry without
 * a level is info. Debug lines, which may quote a partner's document, are written only when an
 * operator asks for them (#400, ADR 14).
 */
export function leveled(
  write: (entry: LogEntry) => void,
  env: NodeJS.ProcessEnv = process.env,
): (entry: LogEntry) => void {
  const threshold = RANK[readLogLevel(env)];
  return (entry) => {
    const level = entry["level"];
    const rank = typeof level === "string" && level in RANK ? RANK[level as LogLevel] : RANK.info;
    if (rank >= threshold) write(entry);
  };
}

/**
 * An entry as a line of the log, in the format of every service (docs/observability.md): `time`,
 * `level`, `msg` and `service`, the trace and the message of the job that is running, then the
 * fields of the entry, whose own ids win.
 */
export function logLine(service: string, entry: LogEntry): string {
  const { level = "info", msg, ...fields } = entry;
  const time = new Date().toISOString();
  return JSON.stringify({ time, level, msg, service, ...contextFields(), ...fields });
}

/** The level of what became of a job: a person looks at `error` lines, and at `warn` ones soon. */
const LEVELS: Readonly<Record<Outcome["result"], "debug" | "info" | "warn" | "error">> = {
  done: "debug",
  released: "info",
  retry: "warn",
  lost: "warn",
  dead: "error",
};

/**
 * The log entries of what became of a job: a dead letter at error, a retry and a lost lease at
 * warn (#439), with the kind and the code of the error, never its text, which can quote the file
 * (a price, a GLN). The text goes to a debug entry of its own, and to the dead-letter row. A job
 * given up whose message could not be failed with it has a second error entry: that message says
 * nothing of what happened.
 */
export function outcomeEntries(queue: string, outcome: Outcome): LogEntry[] {
  if (outcome.result === "retry" || outcome.result === "dead") {
    const { msgId } = outcome;
    const { error, hookFailed, ...kind } = { hookFailed: undefined, ...outcome };
    const entries: LogEntry[] = [
      { level: LEVELS[outcome.result], msg: "job", queue, ...kind },
      { level: "debug", msg: "job error", queue, msgId, error },
    ];
    if (hookFailed !== undefined) {
      const { error: text, ...why } = hookFailed;
      entries.push(
        {
          level: "error",
          msg: "a job given up is not recorded on its message",
          queue,
          msgId,
          ...("messageId" in kind ? { messageId: kind.messageId } : {}),
          ...why,
        },
        { level: "debug", msg: "dead-letter hook error", queue, msgId, error: text },
      );
    }
    return entries;
  }
  return [{ level: LEVELS[outcome.result], msg: "job", queue, ...outcome }];
}
