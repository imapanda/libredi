import {
  type ConsumeOptions,
  consume,
  type Delivery,
  type Job,
  type JobTypes,
  type Outcome,
  type SqlClient,
} from "@libredi/queue";
import { jobMetrics, type Registry } from "@libredi/service-kit";

/*
 * The metrics of the jobs the worker takes (#453): `libredi_jobs_total`,
 * `libredi_job_duration_seconds` and `libredi_job_wait_seconds`, with the names and labels of
 * @libredi/service-kit and of the Go connectors, which the alerts LibrediJobsFailing and
 * LibrediJobsDeadLettered read. The outcome is the queue's (`consume` decides it once the
 * transaction of the job has ended), not the handler's: a handler that returns can still lose its
 * lease, and one that throws a PermanentError is dead-lettered at its first attempt.
 */

type Handler = (job: Job, client: SqlClient, delivery: Delivery) => Promise<void>;

/** The outcomes that are counted, by the names of the metrics; `released` and `lost` are not. */
const COUNTED: Partial<Record<Outcome["result"], string>> = {
  done: "succeeded",
  retry: "retried",
  dead: "dead_lettered",
};

/** A job dead-lettered before its handler ran (unreadable, or read too often) has no known type. */
const UNKNOWN = "unknown";

export interface JobCounter {
  /** The handler, timed, and its job's type remembered for its outcome. */
  handler(handle: Handler): Handler;
  /** Counts what became of a job. */
  outcome(outcome: Outcome): void;
}

export function countJobs(queue: string, registry?: Registry): JobCounter {
  const metrics = jobMetrics(registry);
  // The type of each job whose handler ran, until its outcome is told: a few entries at most, the
  // jobs of one batch of one consumer.
  const types = new Map<string, string>();
  return {
    handler: (handle) => async (job, client, delivery) => {
      // The type is one that the queue's JobTypes registered: a bounded label.
      const labels = { queue, type: job.type };
      types.set(delivery.msgId, job.type);
      const enqueued = Date.parse(job.enqueuedAt);
      if (!Number.isNaN(enqueued)) {
        metrics.wait.observe(labels, Math.max(0, (Date.now() - enqueued) / 1000));
      }
      const stop = metrics.duration.startTimer(labels);
      try {
        await handle(job, client, delivery);
      } finally {
        stop();
      }
    },
    outcome: (outcome) => {
      const type = types.get(outcome.msgId) ?? UNKNOWN;
      types.delete(outcome.msgId);
      const counted = COUNTED[outcome.result];
      if (counted !== undefined) metrics.jobs.inc({ queue, type, outcome: counted });
    },
  };
}

/** `consume` of @libredi/queue, with each job counted and timed. */
export function consumeCounted(
  client: SqlClient,
  types: JobTypes,
  queue: string,
  handler: Handler,
  options: ConsumeOptions,
  registry?: Registry,
): Promise<void> {
  const counter = countJobs(queue, registry);
  const told = options.onOutcome;
  return consume(client, types, queue, counter.handler(handler), {
    ...options,
    onOutcome: (outcome) => {
      counter.outcome(outcome);
      told?.(outcome);
    },
  });
}

/** A connection the watcher can open again: pg.Client, or a fake in tests. */
export interface QueueClient {
  query<R>(sql: string): Promise<{ rows: R[] }>;
  end(): Promise<void>;
  on?(event: "error", listener: (error: Error) => void): unknown;
}

export interface QueueWatchOptions {
  /** Opens a connection as the worker's login role, which may read its queues. */
  readonly connect: () => Promise<QueueClient>;
  /** The queues of the worker: names of the code, never of input. */
  readonly queues: readonly string[];
  readonly intervalMs: number;
  readonly signal: AbortSignal;
  readonly log: (entry: Record<string, unknown>) => void;
  readonly registry?: Registry;
}

const QUEUE_NAME = /^[a-z_][a-z0-9_]{0,46}$/;

/**
 * Sets `libredi_queue_depth` and `libredi_queue_oldest_message_age_seconds` of the worker's queues
 * every `intervalMs`, as the Go connectors do for theirs: the jobs that can be taken now, and how
 * long the oldest of them has waited (the alert LibrediQueueStuck). Runs until the signal aborts; a
 * database that goes away is tried again at the next tick.
 */
export async function watchQueues(options: QueueWatchOptions): Promise<void> {
  const { depth, oldest } = jobMetrics(options.registry);
  for (const queue of options.queues) {
    if (!QUEUE_NAME.test(queue)) throw new Error(`"${queue}" is not a queue name`);
  }
  let client: QueueClient | undefined;
  try {
    while (!options.signal.aborted) {
      try {
        if (client === undefined) {
          client = await options.connect();
          // An idle connection that the server closes must not stop the process.
          client.on?.("error", () => {});
        }
        for (const queue of options.queues) {
          const { rows } = await client.query<{ depth: string; oldest: number }>(
            `SELECT count(*) FILTER (WHERE vt <= clock_timestamp()) AS depth,
                coalesce(extract(epoch FROM clock_timestamp()
                  - min(enqueued_at) FILTER (WHERE vt <= clock_timestamp())), 0)::float8 AS oldest
              FROM pgmq.q_${queue}`,
          );
          depth.set({ queue }, Number(rows[0]?.depth ?? 0));
          oldest.set({ queue }, Math.max(0, Number(rows[0]?.oldest ?? 0)));
        }
      } catch (error) {
        options.log({
          level: "warn",
          msg: "cannot read the queues for the metrics",
          error: String(error),
        });
        await client?.end().catch(() => undefined);
        client = undefined;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, options.intervalMs);
        options.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  } finally {
    await client?.end().catch(() => undefined);
  }
}
