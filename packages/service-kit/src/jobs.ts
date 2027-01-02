import { isSafeId, parseTraceparent } from "./context.ts";
import { createLogger, errorDetails, errorFields, type Logger } from "./log.ts";
import { defaultRegistry, type Registry } from "./metrics.ts";
import { getTracer, type Tracer } from "./tracing.ts";

/** What a consumer knows of a job before it runs it: the queue, and the envelope's trace fields. */
export interface JobInfo {
  /** The pgmq queue the job came from. */
  readonly queue: string;
  /** The job type of the envelope, such as `message.parse`. */
  readonly type: string;
  /** From the envelope: the span of the service that enqueued the job. */
  readonly traceparent?: string | undefined;
  readonly messageId?: string | undefined;
  readonly correlationId?: string | undefined;
  /** From the envelope: when the job was enqueued, to measure how long it waited. */
  readonly enqueuedAt?: string | Date | undefined;
  /**
   * This is the last attempt: if the job fails it goes to the dead-letter queue, and is counted as
   * `dead_lettered`; otherwise a failure is counted as `retried`.
   */
  readonly lastAttempt?: boolean | undefined;
}

export interface JobTrackerOptions {
  readonly service: string;
  readonly registry?: Registry;
  readonly tracer?: Tracer;
  readonly logger?: Logger;
}

export interface JobTracker {
  /**
   * Runs one job, inside a consumer span that continues the trace of the service that enqueued it
   * and with the ids of its message, so that every log line, call and job it makes carries them.
   * Counts it by outcome, times it, times how long it waited in the queue, and logs it. A job that
   * throws is counted as `retried` (`dead_lettered` on its last attempt), logged with its message,
   * and the error goes on.
   */
  track<T>(job: JobInfo, run: () => Promise<T>): Promise<T>;
  /** Tells how many messages wait in a queue; call it from a timer or when the queue is read. */
  setQueueDepth(queue: string, depth: number): void;
  /** Tells how old the oldest message of a queue is, in seconds: a queue that is not drained. */
  setOldestMessageAge(queue: string, seconds: number): void;
}

/** How long a job may wait in a queue is not how long it takes: seconds to minutes. */
const WAIT_BUCKETS = [0.01, 0.05, 0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 900];

/**
 * The metrics of jobs and queues, with the names, labels and buckets that every consumer uses, the
 * Go connectors included (`services/connectors/internal/jobs`): the dashboards and the alerts of
 * infra/observability add them up across services. Registered once per registry.
 */
export function jobMetrics(registry: Registry = defaultRegistry) {
  return {
    jobs: registry.counter(
      "libredi_jobs_total",
      "Jobs processed, by queue, type and outcome: succeeded, retried, deferred (it waits for something that is down, or busy) or dead_lettered.",
      ["queue", "type", "outcome"],
    ),
    duration: registry.histogram(
      "libredi_job_duration_seconds",
      "Time to process a job, by queue and job type.",
      ["queue", "type"],
    ),
    wait: registry.histogram(
      "libredi_job_wait_seconds",
      "Time a job waited in its queue before it was taken, by queue and job type.",
      ["queue", "type"],
      WAIT_BUCKETS,
    ),
    depth: registry.gauge("libredi_queue_depth", "Jobs of a queue that can be taken now.", [
      "queue",
    ]),
    oldest: registry.gauge(
      "libredi_queue_oldest_message_age_seconds",
      "How long the job of a queue that has been ready the longest has waited to be taken; 0 when none is ready.",
      ["queue"],
    ),
  };
}

export function createJobTracker(options: JobTrackerOptions): JobTracker {
  const logger = options.logger ?? createLogger({ service: options.service });
  const { jobs, duration, wait, depth, oldest } = jobMetrics(options.registry);

  return {
    setQueueDepth: (queue, value) => depth.set({ queue }, value),
    setOldestMessageAge: (queue, seconds) => oldest.set({ queue }, seconds),

    track(job, run) {
      const tracer = options.tracer ?? getTracer();
      const labels = { queue: job.queue, type: job.type };
      const parent = parseTraceparent(job.traceparent);
      const enqueued =
        job.enqueuedAt === undefined ? Number.NaN : new Date(job.enqueuedAt).getTime();
      if (!Number.isNaN(enqueued))
        wait.observe(labels, Math.max(0, (Date.now() - enqueued) / 1000));

      return tracer.withSpan(
        `process ${job.type}`,
        {
          kind: "consumer",
          attributes: {
            "messaging.destination.name": job.queue,
            "messaging.operation.type": "process",
            "libredi.job.type": job.type,
            ...(isSafeId(job.messageId) ? { "libredi.message_id": job.messageId } : {}),
          },
          ...(parent === undefined ? {} : { parent }),
          ...(isSafeId(job.messageId) ? { messageId: job.messageId } : {}),
          ...(isSafeId(job.correlationId) ? { correlationId: job.correlationId } : {}),
        },
        async () => {
          const stop = duration.startTimer(labels);
          logger.debug("job started", labels);
          try {
            const result = await run();
            jobs.inc({ ...labels, outcome: "succeeded" });
            logger.info("job done", { ...labels, durationMs: Math.round(stop() * 1000) });
            return result;
          } catch (error) {
            jobs.inc({
              ...labels,
              outcome: job.lastAttempt === true ? "dead_lettered" : "retried",
            });
            logger.error("job failed", {
              ...labels,
              durationMs: Math.round(stop() * 1000),
              ...errorFields(error),
            });
            // The text of the error can quote the file: only at the level that is turned on for a bug.
            logger.debug("job failure detail", { ...labels, ...errorDetails(error) });
            throw error;
          }
        },
      );
    },
  };
}
