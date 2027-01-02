import { setTimeout as sleep } from "node:timers/promises";
import {
  type ConsumeOptions,
  consume,
  type Delivery,
  type Job,
  type JobTypes,
  type Outcome,
  type SqlClient,
} from "@libredi/queue";
import {
  currentContext,
  errorFields,
  getTracer,
  isSafeId,
  jobMetrics,
  parseTraceparent,
  type Registry,
  runWithContext,
  type StartSpanOptions,
  type TraceContext,
} from "@libredi/service-kit";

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

/** The span of a job: it continues the trace of whoever sent it, with the ids of its message. */
function spanOf(queue: string, job: Job): StartSpanOptions {
  const parent = parseTraceparent(job.traceparent);
  return {
    kind: "consumer",
    attributes: {
      "messaging.destination.name": queue,
      "messaging.operation.type": "process",
      "libredi.job.type": job.type,
      ...(isSafeId(job.messageId) ? { "libredi.message_id": job.messageId } : {}),
    },
    ...(parent === undefined ? {} : { parent }),
    ...(isSafeId(job.messageId) ? { messageId: job.messageId } : {}),
    ...(isSafeId(job.correlationId) ? { correlationId: job.correlationId } : {}),
  };
}

export interface JobCounter {
  /**
   * The handler, timed, in the trace of its job and with the ids of its message, which its log
   * lines and its calls carry; both, and the job's type, are remembered for its outcome.
   */
  handler(handle: Handler): Handler;
  /** Counts what became of a job, and tells `told` of it in the trace of the job. */
  outcome(outcome: Outcome, told?: (outcome: Outcome) => void): void;
  /** Runs `work` in the trace of a job whose handler ran, before its outcome is told. */
  within<T>(msgId: string, work: () => T): T;
}

export function countJobs(queue: string, registry?: Registry): JobCounter {
  const metrics = jobMetrics(registry);
  // The type and the trace of each job whose handler ran, until its outcome is told: a few entries
  // at most, the jobs of one batch of one consumer.
  const ran = new Map<string, { type: string; context: TraceContext | undefined }>();
  const inContext = <T>(context: TraceContext | undefined, work: () => T): T =>
    context === undefined ? work() : runWithContext(context, work);
  return {
    handler: (handle) => async (job, client, delivery) => {
      // The type is one that the queue's JobTypes registered: a bounded label.
      const labels = { queue, type: job.type };
      const enqueued = Date.parse(job.enqueuedAt);
      if (!Number.isNaN(enqueued)) {
        metrics.wait.observe(labels, Math.max(0, (Date.now() - enqueued) / 1000));
      }
      const stop = metrics.duration.startTimer(labels);
      try {
        await getTracer().withSpan(`process ${job.type}`, spanOf(queue, job), () => {
          ran.set(delivery.msgId, { type: job.type, context: currentContext() });
          return handle(job, client, delivery);
        });
      } finally {
        stop();
      }
    },
    outcome: (outcome, told) => {
      const { type, context } = ran.get(outcome.msgId) ?? { type: UNKNOWN, context: undefined };
      ran.delete(outcome.msgId);
      const counted = COUNTED[outcome.result];
      if (counted !== undefined) metrics.jobs.inc({ queue, type, outcome: counted });
      if (told !== undefined) inContext(context, () => told(outcome));
    },
    within: (msgId, work) => inContext(ran.get(msgId)?.context, work),
  };
}

/** `consume` of @libredi/queue, with each job counted, timed and run in its trace. */
export function consumeCounted(
  client: SqlClient,
  types: JobTypes,
  queue: string,
  handler: Handler,
  options: ConsumeOptions,
  registry?: Registry,
): Promise<void> {
  const counter = countJobs(queue, registry);
  const { onDeadLetter } = options;
  return consume(client, types, queue, counter.handler(handler), {
    ...options,
    ...(onDeadLetter === undefined
      ? {}
      : {
          onDeadLetter: (client, letter) =>
            counter.within(letter.id, () => onDeadLetter(client, letter)),
        }),
    onOutcome: (outcome) => counter.outcome(outcome, options.onOutcome),
  });
}

export interface QueueWatchOptions {
  /**
   * The worker's pool of short statements (SHARED_CONNECTIONS of start.ts), as its login role,
   * which may read its queues: the watcher holds no connection of its own.
   */
  readonly database: { query<R>(text: string): Promise<{ rows: R[] }> };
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
 * long the one that has been ready the longest has waited to be taken (the alert
 * LibrediQueueStuck). Since it was ready, not since it was sent: a job tried again every few
 * minutes while the translator is down is old, and waits for no consumer. Runs until the signal
 * aborts, at once when it does; a database that goes away is tried again at the next tick.
 */
export async function watchQueues(options: QueueWatchOptions): Promise<void> {
  const { depth, oldest } = jobMetrics(options.registry);
  for (const queue of options.queues) {
    if (!QUEUE_NAME.test(queue)) throw new Error(`"${queue}" is not a queue name`);
  }
  while (!options.signal.aborted) {
    try {
      for (const queue of options.queues) {
        const { rows } = await options.database.query<{ depth: string; oldest: number }>(
          `SELECT count(*) FILTER (WHERE vt <= clock_timestamp()) AS depth,
              coalesce(extract(epoch FROM clock_timestamp()
                - min(vt) FILTER (WHERE vt <= clock_timestamp())), 0)::float8 AS oldest
            FROM pgmq.q_${queue}`,
        );
        depth.set({ queue }, Number(rows[0]?.depth ?? 0));
        oldest.set({ queue }, Math.max(0, Number(rows[0]?.oldest ?? 0)));
      }
    } catch (error) {
      // Codes and kinds only (ADR 14): the text of a driver's error can quote the statement.
      options.log({
        level: "warn",
        msg: "cannot read the queues for the metrics",
        ...errorFields(error),
      });
    }
    // Aborted in the middle of a tick, or during the wait: ends now, and leaves no listener behind.
    await sleep(options.intervalMs, undefined, { signal: options.signal }).catch(() => undefined);
  }
}
