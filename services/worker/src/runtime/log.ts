import type { Outcome } from "@libredi/queue";
import type { Logger } from "@libredi/service-kit";

export type LogEntry = Record<string, unknown>;

/**
 * Writes entries (`{ level, msg, ...fields }`) with a logger of service-kit: an entry without a level
 * is info. Debug entries, which may quote a partner's document, are written only when an operator
 * asks for them (#400, ADR 14).
 */
export function entriesTo(logger: Logger): (entry: LogEntry) => void {
  return ({ level, msg, ...fields }) => {
    const write = level === "debug" || level === "warn" || level === "error" ? level : "info";
    logger[write](typeof msg === "string" ? msg : "", fields);
  };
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
 * (a price, a GLN). The text goes to a debug entry of its own, and to the dead-letter row.
 */
export function outcomeEntries(queue: string, outcome: Outcome): LogEntry[] {
  if (outcome.result === "retry" || outcome.result === "dead") {
    const { error, ...kind } = outcome;
    return [
      { level: LEVELS[outcome.result], msg: "job", queue, ...kind },
      { level: "debug", msg: "job error", queue, msgId: outcome.msgId, error },
    ];
  }
  return [{ level: LEVELS[outcome.result], msg: "job", queue, ...outcome }];
}
