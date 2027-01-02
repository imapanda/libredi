import { setTimeout as sleep } from "node:timers/promises";
import { errorDetails, errorFields } from "@libredi/service-kit";
import type pg from "pg";

/*
 * The recurring jobs of worker.schedules (#89, #420). Every replica calls
 * worker.run_due_schedules now and then; the function takes the due schedules that no other
 * replica holds, sends the job of each to its queue and moves it on, in one statement. However many
 * replicas run, each period of a schedule gives one job, and no replica is a leader to lose.
 */

export type Log = (entry: Record<string, unknown>) => void;

export interface SchedulerOptions {
  /**
   * Where to run worker.run_due_schedules: the replica's shared pool, whose connection is borrowed
   * for that statement only (docs/operations.md#connections).
   */
  readonly database: Pick<pg.Pool, "query">;
  readonly log: Log;
  readonly signal: AbortSignal;
  /** How often to look, before a jitter of up to a fifth, so that replicas do not all ask at once. */
  readonly intervalMs: number;
}

/** Runs until the signal aborts; resolves then. A database that goes away is tried again. */
export async function runScheduler(options: SchedulerOptions): Promise<void> {
  const { log, signal } = options;
  while (!signal.aborted) {
    try {
      const { rows } = await options.database.query<{ schedule: string; job_id: string }>(
        "SELECT schedule, job_id FROM worker.run_due_schedules()",
      );
      for (const row of rows) {
        log({
          level: "debug",
          msg: "scheduled job sent",
          schedule: row.schedule,
          jobId: row.job_id,
        });
      }
    } catch (error) {
      log({ level: "warn", msg: "cannot run the schedules; trying again", ...errorFields(error) });
      log({ level: "debug", msg: "cannot run the schedules", ...errorDetails(error) });
    }
    const jitter = Math.random() * options.intervalMs * 0.2;
    await sleep(options.intervalMs + jitter, undefined, { signal }).catch(() => undefined);
  }
}
