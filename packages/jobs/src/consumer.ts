import type { ClaimedJob, JobQueue } from "./queue.ts";

/** What the consumer needs of a logger: the `Logger` of `@libredi/service-kit` has it. */
export interface ConsumerLogger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** What the consumer needs of a tracker: the `JobTracker` of `@libredi/service-kit` has it. */
export interface ConsumerTracker {
  track<T>(
    job: {
      readonly queue: string;
      readonly type: string;
      readonly traceparent?: string;
      readonly messageId?: string;
      readonly correlationId?: string;
      readonly enqueuedAt?: string | Date;
      readonly lastAttempt?: boolean;
    },
    run: () => Promise<T>,
  ): Promise<T>;
}

/** One JSON line on the standard output, as the logs of the services are. */
const consoleLogger: ConsumerLogger = {
  info: (msg, fields) =>
    console.info(JSON.stringify({ time: new Date().toISOString(), level: "info", msg, ...fields })),
  warn: (msg, fields) =>
    console.info(JSON.stringify({ time: new Date().toISOString(), level: "warn", msg, ...fields })),
  error: (msg, fields) =>
    console.info(
      JSON.stringify({ time: new Date().toISOString(), level: "error", msg, ...fields }),
    ),
};

const errorFields = (error: unknown): Record<string, unknown> => ({
  error: error instanceof Error ? error.message : String(error),
});

/** Throw it from a handler for a job that will never work, so that it is not retried: it is dead-lettered. */
export class PermanentJobError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PermanentJobError";
  }
}

/** What a handler is told about its run. */
export interface JobContext {
  /**
   * Aborted when the consumer takes the job back: it was told to stop and the grace period ran out,
   * or the lease was lost to another replica. A handler that can stops what it is doing.
   */
  readonly signal: AbortSignal;
  /** Which claim of the job this is. After a crash or a failure it is more than 1. */
  readonly attempt: number;
  /** A failure now dead-letters the job. */
  readonly lastAttempt: boolean;
}

export type JobHandler = (job: ClaimedJob, context: JobContext) => Promise<void>;

export interface ConsumerOptions {
  readonly queue: JobQueue;
  /** The queues to take jobs from, in order of priority. */
  readonly queues: readonly string[];
  readonly handler: JobHandler;
  /** Jobs run at the same time. Default 4. */
  readonly concurrency?: number;
  /** How long a claim lasts without being renewed, in milliseconds. Default 30 000. */
  readonly leaseMs?: number;
  /**
   * How often the lease of a running job is renewed, in milliseconds. Default a third of the lease.
   * It must be shorter than the lease; 0 turns the renewal off, and a job that outlasts its lease is
   * then taken by another replica.
   */
  readonly heartbeatMs?: number;
  /**
   * The longest a job may run, in milliseconds. The lease is renewed for as long as the handler
   * runs, so a handler that hangs would hold its job forever: after this long the handler is aborted
   * and the job is treated as failed (tried again, or given up on). 0 turns it off. Default 300 000.
   */
  readonly timeoutMs?: number;
  /** How long to wait before asking again when no job was ready, in milliseconds. Default 500. */
  readonly pollMs?: number;
  /** The claim after which a failing job is dead-lettered. A job that kills its worker counts too. Default 5. */
  readonly maxAttempts?: number;
  /** Milliseconds before a failed job is tried again, from the number of the attempt that failed. Default: exponential with full jitter, 1 s to 60 s. */
  readonly backoff?: (attempt: number) => number;
  /** Counts, times, traces and logs each job (`createJobTracker` of service-kit). */
  readonly tracker?: ConsumerTracker;
  readonly logger?: ConsumerLogger;
  readonly random?: () => number;
}

export interface StopOptions {
  /** How long to let the jobs that run finish before giving them back, in milliseconds. Default 8 000, under the 10 s that a service has to stop. */
  readonly graceMs?: number;
}

export interface StopReport {
  /** Jobs that were done, or given back by their own failure, within the grace period. */
  readonly finished: number;
  /** Jobs that were still running when it ran out and were given back, ready at once, to another replica. */
  readonly released: number;
}

export interface Consumer {
  /** Starts taking jobs. Returns at once. */
  start(): void;
  /**
   * Stops taking jobs, lets the ones that run finish for `graceMs`, then aborts the others and gives
   * them back so that another replica takes them now and not when their lease runs out.
   */
  stop(options?: StopOptions): Promise<StopReport>;
  /** Jobs that run now. */
  readonly running: number;
}

/** Exponential with full jitter: up to 1 s after the first failure, 2 s after the second, ... 60 s at most. */
export function exponentialBackoff(random: () => number = Math.random) {
  return (attempt: number): number =>
    Math.floor(random() * Math.min(60_000, 1000 * 2 ** (attempt - 1)));
}

interface Running {
  readonly job: ClaimedJob;
  readonly controller: AbortController;
  readonly done: Promise<void>;
  /** The consumer gave the job back, or lost it: nothing more is done to it. */
  abandoned: boolean;
}

/** The fields of a job envelope that tell how to follow the job; anything else about it is not read. */
function envelopeOf(message: unknown): {
  type: string;
  traceparent?: string;
  messageId?: string;
  correlationId?: string;
  enqueuedAt?: string;
} {
  const fields = (typeof message === "object" && message !== null ? message : {}) as Record<
    string,
    unknown
  >;
  const text = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;
  return {
    type: text(fields["type"]) ?? "unknown",
    ...(text(fields["traceparent"]) === undefined
      ? {}
      : { traceparent: text(fields["traceparent"]) as string }),
    ...(text(fields["messageId"]) === undefined
      ? {}
      : { messageId: text(fields["messageId"]) as string }),
    ...(text(fields["correlationId"]) === undefined
      ? {}
      : { correlationId: text(fields["correlationId"]) as string }),
    ...(text(fields["enqueuedAt"]) === undefined
      ? {}
      : { enqueuedAt: text(fields["enqueuedAt"]) as string }),
  };
}

export function createConsumer(options: ConsumerOptions): Consumer {
  const { queue, queues, handler } = options;
  const concurrency = options.concurrency ?? 4;
  const leaseMs = options.leaseMs ?? 30_000;
  const heartbeatMs = options.heartbeatMs ?? Math.floor(leaseMs / 3);
  const timeoutMs = options.timeoutMs ?? 300_000;
  const pollMs = options.pollMs ?? 500;
  const maxAttempts = options.maxAttempts ?? 5;
  const backoff = options.backoff ?? exponentialBackoff(options.random);
  const logger = options.logger ?? consoleLogger;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`concurrency must be at least 1, not ${concurrency}`);
  }
  if (!(leaseMs > 0)) throw new RangeError(`leaseMs must be positive, not ${leaseMs}`);
  if (heartbeatMs < 0 || (heartbeatMs > 0 && heartbeatMs >= leaseMs)) {
    throw new RangeError(
      `heartbeatMs must be 0, or shorter than the lease of ${leaseMs} ms, not ${heartbeatMs}`,
    );
  }
  if (!(timeoutMs >= 0)) throw new RangeError(`timeoutMs must be 0 or more, not ${timeoutMs}`);
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`maxAttempts must be at least 1, not ${maxAttempts}`);
  }

  const running = new Set<Running>();
  let stopping = false;
  let looping: Promise<void> | undefined;
  let wake: (() => void) | undefined;

  const wakeUp = (): void => {
    wake?.();
  };

  /** Gives the job back or gives up on it after a failure, unless the consumer no longer holds it. */
  async function fail(entry: Running, error: unknown): Promise<void> {
    const { job } = entry;
    if (entry.abandoned) return;
    const permanent = error instanceof PermanentJobError;
    try {
      if (permanent || job.attempt >= maxAttempts) {
        const reason = permanent
          ? String(error)
          : `${job.attempt} attempts, the last failed: ${String(error)}`;
        if (await queue.deadLetter(job, reason)) {
          logger.error("job given up on", {
            queue: job.queue,
            id: job.id,
            attempt: job.attempt,
            reason,
          });
        }
      } else {
        const delayMs = backoff(job.attempt);
        if (await queue.release(job, { delayMs })) {
          logger.warn("job will be tried again", {
            queue: job.queue,
            id: job.id,
            attempt: job.attempt,
            delayMs,
          });
        }
      }
    } catch (queueError) {
      // The queue does not answer: the lease runs out and the job comes back by itself.
      logger.error("could not give the failed job back", {
        queue: job.queue,
        id: job.id,
        ...errorFields(queueError),
      });
    }
  }

  function launch(job: ClaimedJob): void {
    const controller = new AbortController();
    const lastAttempt = job.attempt >= maxAttempts;
    const envelope = envelopeOf(job.message);
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    const entry: Running = { job, controller, abandoned: false, done: Promise.resolve() };
    const work = async (): Promise<void> => {
      // A job that was claimed more times than allowed, without a failure ever being reported, has
      // killed its worker each time: it is given up on without running it once more.
      if (job.attempt > maxAttempts) {
        const reason = `claimed ${job.attempt} times and never finished: it keeps stopping its worker`;
        if (await queue.deadLetter(job, reason)) {
          logger.error("job given up on", {
            queue: job.queue,
            id: job.id,
            attempt: job.attempt,
            reason,
          });
        }
        return;
      }
      if (heartbeatMs > 0) {
        heartbeat = setInterval(() => {
          queue.extend(job, leaseMs).then(
            (kept) => {
              if (!kept && !entry.abandoned) {
                entry.abandoned = true;
                logger.warn("lease lost: another replica has the job", {
                  queue: job.queue,
                  id: job.id,
                  attempt: job.attempt,
                });
                controller.abort(new Error("The lease on the job was lost."));
              }
            },
            (error: unknown) => {
              logger.warn("could not renew the lease", {
                queue: job.queue,
                id: job.id,
                ...errorFields(error),
              });
            },
          );
        }, heartbeatMs);
        heartbeat.unref();
      }
      const handle = (): Promise<void> =>
        handler(job, { signal: controller.signal, attempt: job.attempt, lastAttempt });
      // A handler that never answers loses the race: the job is failed, and what the handler does
      // afterwards is dropped.
      let limit: ReturnType<typeof setTimeout> | undefined;
      const run = (): Promise<void> =>
        timeoutMs === 0
          ? handle()
          : Promise.race([
              handle(),
              new Promise<never>((_, reject) => {
                limit = setTimeout(() => {
                  controller.abort(new Error("The job took too long."));
                  reject(new Error(`The job took longer than ${timeoutMs} ms.`));
                }, timeoutMs);
                limit.unref();
              }),
            ]);
      try {
        await (options.tracker === undefined
          ? run()
          : options.tracker.track(
              { queue: job.queue, ...envelope, enqueuedAt: job.enqueuedAt, lastAttempt },
              run,
            ));
        if (!entry.abandoned) {
          if (!(await queue.complete(job))) {
            logger.warn("the job finished after its lease was lost: it may run again", {
              queue: job.queue,
              id: job.id,
            });
          }
        }
      } catch (error) {
        await fail(entry, error);
      } finally {
        clearInterval(heartbeat);
        clearTimeout(limit);
      }
    };
    const done = work()
      .catch((error: unknown) => {
        logger.error("a job could not be settled", {
          queue: job.queue,
          id: job.id,
          ...errorFields(error),
        });
      })
      .finally(() => {
        running.delete(entry);
        wakeUp();
      });
    (entry as { done: Promise<void> }).done = done;
    running.add(entry);
  }

  async function loop(): Promise<void> {
    while (!stopping) {
      let claimed = 0;
      for (const name of queues) {
        const free = concurrency - running.size;
        if (free <= 0 || stopping) break;
        try {
          const jobs = await queue.claim(name, { limit: free, leaseMs });
          // A stop that came while the queue was answering: these jobs go straight back.
          if (stopping) {
            for (const job of jobs) await queue.release(job).catch(() => false);
            break;
          }
          for (const job of jobs) launch(job);
          claimed += jobs.length;
        } catch (error) {
          logger.error("could not take jobs", { queue: name, ...errorFields(error) });
        }
      }
      // Busy, or just served: ask again when a job ends. Idle: after the poll interval.
      if (stopping) break;
      const full = running.size >= concurrency;
      await new Promise<void>((resolve) => {
        const timer =
          full || claimed === 0 ? setTimeout(resolve, full ? 2 ** 30 : pollMs) : undefined;
        timer?.unref();
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
        if (claimed > 0 && !full) resolve();
      });
      wake = undefined;
    }
  }

  return {
    get running() {
      return running.size;
    },

    start() {
      if (looping !== undefined || stopping) return;
      looping = loop();
    },

    async stop(stopOptions = {}) {
      const graceMs = stopOptions.graceMs ?? 8000;
      stopping = true;
      wakeUp();
      await looping;
      const before = running.size;
      const started = [...running];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<"expired">((resolve) => {
        timer = setTimeout(() => resolve("expired"), graceMs);
      });
      const outcome = await Promise.race([
        Promise.all(started.map((entry) => entry.done)).then(() => "finished" as const),
        expired,
      ]);
      clearTimeout(timer);
      if (outcome === "finished") return { finished: before, released: 0 };

      // The grace period is over: take back what is still running, so that another replica has it now.
      const stragglers = started.filter((entry) => running.has(entry));
      await Promise.all(
        stragglers.map(async (entry) => {
          entry.abandoned = true;
          entry.controller.abort(new Error("The consumer is stopping."));
          try {
            await queue.release(entry.job);
          } catch (error) {
            logger.error("could not give the job back", {
              queue: entry.job.queue,
              id: entry.job.id,
              ...errorFields(error),
            });
          }
        }),
      );
      logger.warn("jobs given back at shutdown", { released: stragglers.length });
      return { finished: before - stragglers.length, released: stragglers.length };
    },
  };
}
