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
  // Every job that waits is read again every few minutes: `deferralNotice` says it once a minute.
  deferred: "debug",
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
  if (outcome.result === "retry" || outcome.result === "deferred" || outcome.result === "dead") {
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

/** How often the jobs that wait for the same thing are told. */
const NOTICE_MS = 60_000;

/**
 * Tells that jobs wait for something that is down, at warn: at once for the first, then once a minute
 * at most for each kind of error, with how many jobs were put back since the line before. Thousands
 * of messages may wait for hours, each read again every few minutes.
 */
export function deferralNotice(
  log: (entry: LogEntry) => void,
  now: () => number = () => performance.now(),
): (queue: string, outcome: Outcome) => void {
  const told = new Map<string, { at: number; jobs: number }>();
  return (queue, outcome) => {
    if (outcome.result !== "deferred") return;
    const { errorName, errorCode } = outcome;
    const key = `${queue} ${errorName} ${errorCode ?? ""}`;
    const last = told.get(key) ?? { at: Number.NEGATIVE_INFINITY, jobs: 0 };
    last.jobs += 1;
    told.set(key, last);
    if (now() - last.at < NOTICE_MS) return;
    log({
      level: "warn",
      msg: "jobs wait for something that cannot serve them now: nothing is lost, and they go on once it can (docs/failure-modes.md)",
      queue,
      errorName,
      ...(errorCode === undefined ? {} : { errorCode }),
      jobs: last.jobs,
    });
    last.at = now();
    last.jobs = 0;
  };
}
