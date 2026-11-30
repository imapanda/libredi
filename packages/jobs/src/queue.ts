/*
 * The queue that jobs go through, as the consumers see it. It has the semantics of a pgmq queue
 * (ADR 10, section 3): a job that is read is hidden for a while, a lease, and shows again if nobody
 * finishes it in time. So a replica that dies loses nothing: its jobs come back and another replica
 * takes them. Delivery is at least once, and a handler must be safe to run twice.
 *
 * `createMemoryQueue` implements it for tests and for a single process. The PostgreSQL
 * implementation comes with the schema of milestone 3, and must pass `queueContract`.
 */

/** Names one claim of a job. `attempt` is the number of times the job was claimed, this time included. */
export interface Claim {
  readonly queue: string;
  readonly id: string;
  /**
   * Fences the claim: when a lease runs out and another replica claims the job, `attempt` goes up,
   * and the first holder can no longer extend, complete, release or dead-letter it. With pgmq this is
   * its `read_ct`, in the `where` of each statement.
   */
  readonly attempt: number;
}

export interface ClaimedJob<T = unknown> extends Claim {
  /** The envelope of the job (contracts/jobs/job-envelope.schema.json). */
  readonly message: T;
  /** When the job was sent. */
  readonly enqueuedAt: Date;
  /** When the lease ends, if it is not extended. */
  readonly leaseEndsAt: Date;
}

export interface QueueStats {
  /** Jobs ready to be claimed now. */
  readonly depth: number;
  /** Jobs claimed, whose lease has not run out. */
  readonly inFlight: number;
  /** Age in seconds of the oldest job that is ready; 0 when none is. */
  readonly oldestAgeSeconds: number;
  /** Jobs that were given up on. */
  readonly deadLettered: number;
}

export interface JobQueue {
  /** Adds a job, ready now or after `delayMs`. Returns its id. */
  send(queue: string, message: unknown, options?: { delayMs?: number }): Promise<string>;
  /**
   * Claims up to `limit` jobs that are ready, oldest first, and hides each for `leaseMs`. A job
   * whose lease has run out is ready again, and its `attempt` is one more.
   */
  claim(queue: string, options: { limit: number; leaseMs: number }): Promise<ClaimedJob[]>;
  /** Lets the holder keep the job for `leaseMs` more from now. False when the claim is no longer the current one. */
  extend(claim: Claim, leaseMs: number): Promise<boolean>;
  /** The job is done: it leaves the queue. False when the claim is no longer the current one. */
  complete(claim: Claim): Promise<boolean>;
  /** Gives the job back: it is ready again after `delayMs` (default now). False when the claim is no longer the current one. */
  release(claim: Claim, options?: { delayMs?: number }): Promise<boolean>;
  /** Gives up on the job: it leaves the queue for the dead-letter queue, with the reason. False when the claim is no longer the current one. */
  deadLetter(claim: Claim, reason: string): Promise<boolean>;
  stats(queue: string): Promise<QueueStats>;
}
