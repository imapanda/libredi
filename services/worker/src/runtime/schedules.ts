import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";

/*
 * The recurring jobs of worker.schedules (#89, #420). Every replica calls
 * worker.run_due_schedules now and then; the function takes the due schedules that no other
 * replica holds, sends the job of each to its queue and moves it on, in one statement. However many
 * replicas run, each period of a schedule gives one job, and no replica is a leader to lose.
 */

export type Log = (entry: Record<string, unknown>) => void;

export interface SchedulerOptions {
  /** Opens a connection as the worker's login role. */
  readonly connect: () => Promise<pg.Client>;
  readonly log: Log;
  readonly signal: AbortSignal;
  /** How often to look, before a jitter of up to a fifth, so that replicas do not all ask at once. */
  readonly intervalMs: number;
}

/** Runs until the signal aborts; resolves then. A database that goes away is tried again. */
export async function runScheduler(options: SchedulerOptions): Promise<void> {
  const { log, signal } = options;
  let client: pg.Client | undefined;
  try {
    while (!signal.aborted) {
      try {
        if (client === undefined) {
          client = await options.connect();
          // An idle connection the server closes must not crash the process: the next query fails
          // and the loop connects again.
          client.on("error", (error) =>
            log({ level: "warn", msg: "the scheduler's connection failed", error: String(error) }),
          );
        }
        const { rows } = await client.query<{ schedule: string; job_id: string }>(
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
        log({ level: "warn", msg: "cannot run the schedules; trying again", error: String(error) });
        await client?.end().catch(() => undefined);
        client = undefined;
      }
      const jitter = Math.random() * options.intervalMs * 0.2;
      await sleep(options.intervalMs + jitter, undefined, { signal }).catch(() => undefined);
    }
  } finally {
    await client?.end().catch(() => undefined);
  }
}
