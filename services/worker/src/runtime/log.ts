import type { Outcome } from "@libredi/queue";
import { type LogLevel, readLogLevel } from "@libredi/service-kit";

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
 * The log entries of what became of a job: at info for a retry or a dead letter, with the kind and
 * the code of the error, never its text, which can quote the file (a price, a GLN). The text goes to
 * a debug entry of its own, and to the dead-letter row.
 */
export function outcomeEntries(queue: string, outcome: Outcome): LogEntry[] {
  if (outcome.result === "retry" || outcome.result === "dead") {
    const { error, ...kind } = outcome;
    return [
      { level: "info", msg: "job", queue, ...kind },
      { level: "debug", msg: "job error", queue, msgId: outcome.msgId, error },
    ];
  }
  return [{ level: outcome.result === "done" ? "debug" : "info", msg: "job", queue, ...outcome }];
}
