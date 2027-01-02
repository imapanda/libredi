import { setTimeout as sleep } from "node:timers/promises";
import { describeError } from "@libredi/service-kit";
import {
  type ClaimedRow,
  Claims,
  GROUP_HEADER,
  queueIndexes,
  queueTable,
  TIMEOUTS_HEADER,
} from "./claims.ts";
import { InvalidJobError, type Job, type JobTypes } from "./jobs.ts";

/*
 * Jobs on pgmq queues (ADR 10), with SQL only, so that any PostgreSQL client works (node-postgres,
 * PGlite) and a service in another language can do the same: pgmq's functions where they do, and
 * statements on its tables to take a job (claims.ts) and to change one that is held (fencing).
 *
 * - send: a job is checked against its schema, then sent with the caller's client, so that it
 *   commits with the state change that triggers it (in the caller's transaction).
 * - process: a batch is taken with a visibility timeout, in turn between the groups of the queue
 *   (claims.ts); each job is checked, then handled in a transaction that also removes it, so that
 *   what the handler writes and the removal of the job commit together, or not at all.
 * - leases: a job read is hidden for `visibilitySeconds`, its lease. A worker that dies (killed,
 *   out of memory, machine lost) rolls back with its connection, and the job is read again by
 *   another once the lease ends. A long handler keeps its lease with a heartbeat on a second
 *   connection.
 * - shutdown: given an AbortSignal, a worker finishes the job in hand, hands the other jobs it has
 *   read back at once, and reads no more.
 * - a handler that fails is retried after a delay that doubles at each attempt, with jitter, until
 *   the policy gives up; a job that cannot succeed (an invalid job, a PermanentError) is not
 *   retried. Both end in the dead-letter queue of the queue, with the error, and can be redriven.
 * - a job that could not be done because what it needs is down (an UnavailableError) waits without
 *   spending an attempt: an outage of an hour, or of a weekend, gives up no job.
 */

/** What this module needs of a PostgreSQL client: one connection, as pg.Client or PGlite. */
export interface SqlClient {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[] }>;
}

/**
 * A failure that a retry cannot fix: the job goes to the dead-letter queue at once. A class of its
 * own per cause may extend it: its name opens the reason of the letter.
 */
export class PermanentError extends Error {
  override readonly name: string = "PermanentError";
}

/**
 * What the job needs is down (a service that does not answer, a disk that is full): nothing is
 * known against the job itself. It is delayed for as long as the outage has lasted
 * (`downForSeconds`), or as the job has waited when that is not known, from `baseDelaySeconds` up to
 * {@link LONGEST_DEFERRAL_SECONDS}, and the attempt is not counted, until the job is
 * `unavailableForSeconds` old; after that the attempts count, and run out as for any failure. Throw
 * it only for a failure that any other job would meet too: a job that alone brings a service down
 * would wait for days before anyone is told.
 */
export class UnavailableError extends Error {
  override readonly name: string = "UnavailableError";
  /**
   * How long what is down has been so, for whoever throws it: a service that restarts in front of an
   * old backlog must not send each job of it away for minutes.
   */
  readonly downForSeconds: number | undefined;

  constructor(message: string, options: ErrorOptions & { readonly downForSeconds?: number } = {}) {
    super(message, options);
    this.downForSeconds = options.downForSeconds;
  }
}

/** How long something has been down, for the jobs that need it: since its first failure in a row. */
export class Outage {
  readonly #now: () => number;
  #since: number | undefined;

  /** `now` in milliseconds, of a clock that never jumps. */
  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  /** It works. */
  over(): void {
    this.#since = undefined;
  }

  /** It failed again: for how many seconds it has. */
  lasts(): number {
    this.#since ??= this.#now();
    return Math.max(0, (this.#now() - this.#since) / 1000);
  }
}

export interface RetryPolicy {
  /** Attempts in all, the first included. Default 5. */
  readonly maxAttempts: number;
  /** Delay before the second attempt, in seconds; it doubles at each attempt. Default 5. */
  readonly baseDelaySeconds: number;
  /** Longest delay, in seconds. Default 1 hour. */
  readonly maxDelaySeconds: number;
  /** Share of the delay drawn at random, up or down, so that failed jobs do not come back together. Default 0.2. */
  readonly jitter: number;
  /**
   * The age of a job, in seconds since it was sent, past which an {@link UnavailableError} counts as
   * an attempt like any failure. Default 3 days: an outage that starts on a Friday evening is over
   * on Monday before any job is given up.
   */
  readonly unavailableForSeconds: number;
}

export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 5,
  baseDelaySeconds: 5,
  maxDelaySeconds: 3600,
  jitter: 0.2,
  unavailableForSeconds: 3 * 24 * 3600,
};

/**
 * Longest a job waits before it tries again a dependency that was down: once the dependency is
 * back, every job goes on within this time, without a person.
 */
export const LONGEST_DEFERRAL_SECONDS = 300;

/** How long a handler told to stop because its worker does has to do so, in milliseconds. */
export const HAND_BACK_GRACE_MS = 2_000;

/** The name of the dead-letter queue of a queue, the same in TypeScript and in Go (#300). */
export const deadLetterQueue = (queue: string): string => `${queue}_dlq`;

const QUEUE_NAME = /^[a-z][a-z0-9_]{0,40}$/;

function checkName(queue: string): void {
  if (!QUEUE_NAME.test(queue)) {
    throw new Error(
      `${JSON.stringify(queue)} is not a queue name: lower case letters, digits and _`,
    );
  }
}

/**
 * Creates a queue, with the indexes its claims walk, and its dead-letter queue. For tests: services
 * use queues that exist (the migrations create them, api.prepare_queue adds the same indexes).
 */
export async function createQueue(client: SqlClient, queue: string): Promise<void> {
  checkName(queue);
  await client.query("SELECT pgmq.create($1)", [queue]);
  for (const statement of queueIndexes(queue)) await client.query(statement);
  await client.query("SELECT pgmq.create($1)", [deadLetterQueue(queue)]);
}

/** The delay before attempt `attempt + 1`, after `attempt` failures, in whole seconds. */
export function retryDelaySeconds(
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY,
  random: () => number = Math.random,
): number {
  const exact = Math.min(
    policy.maxDelaySeconds,
    policy.baseDelaySeconds * 2 ** Math.max(0, attempt - 1),
  );
  const spread = exact * policy.jitter * (2 * random() - 1);
  return Math.max(1, Math.round(exact + spread));
}

/**
 * How long a job whose dependency is down waits: as long as the outage has lasted (never longer than
 * the job's age), so that a short outage is over soon and a long one costs little, however many
 * jobs wait.
 */
export function deferralSeconds(
  outageSeconds: number,
  policy: RetryPolicy = DEFAULT_RETRY,
  random: () => number = Math.random,
): number {
  const exact = Math.min(
    LONGEST_DEFERRAL_SECONDS,
    policy.maxDelaySeconds,
    Math.max(policy.baseDelaySeconds, outageSeconds),
  );
  return Math.max(1, Math.round(exact + exact * policy.jitter * (2 * random() - 1)));
}

export interface SendOptions {
  /** Seconds before the job can be read. Default 0. */
  readonly delaySeconds?: number;
  /**
   * Whose job it is (a partner, an endpoint): the groups of a queue are served in turn, so that one
   * with 100,000 jobs waiting does not hold back one with 3. An identifier, of 200 bytes of UTF-8
   * at most. Default: the jobs of no group, which make one together.
   */
  readonly group?: string;
}

/** The longest name of a group, in bytes of UTF-8, as in the connectors: an index holds it. */
const MAX_GROUP_BYTES = 200;

/** The headers of a job of this group; null when it has none. */
const groupHeaders = (group: string): string | null =>
  group === "" ? null : JSON.stringify({ [GROUP_HEADER]: group });

/**
 * Checks a job and sends it. Run it in the transaction of the state change that triggers it: the
 * job then exists if and only if the change committed. Returns the id pgmq gives it.
 */
export async function sendJob(
  client: SqlClient,
  types: JobTypes,
  queue: string,
  job: Job,
  options: SendOptions = {},
): Promise<string> {
  checkName(queue);
  types.check(job);
  const group = options.group ?? "";
  if (Buffer.byteLength(group, "utf8") > MAX_GROUP_BYTES || group !== storable(group)) {
    throw new InvalidJobError(
      `the group of a job is an identifier of ${MAX_GROUP_BYTES} bytes at most`,
    );
  }
  const { rows } = await client.query<{ id: string | number }>(
    "SELECT pgmq.send($1, $2::jsonb, $3::jsonb, $4::integer)::text AS id",
    [
      queue,
      JSON.stringify(job),
      groupHeaders(group),
      Math.max(0, Math.trunc(options.delaySeconds ?? 0)),
    ],
  );
  return String(rows[0]?.id);
}

/** What a handler is told besides the job. */
export interface Delivery {
  /** The id of the job in its queue: pgmq's `bigint`, as a string so that no digit is lost. */
  readonly msgId: string;
  /** 1 for the first attempt, 2 for the first retry... */
  readonly attempt: number;
  /**
   * Aborted when the job must stop: its time limit has passed, or its lease was lost to another
   * worker. Its transaction will not commit; pass the signal to what can take long.
   */
  readonly signal: AbortSignal;
}

/** The worker no longer holds the job: its lease ended and another worker read it. */
export class LeaseLostError extends Error {
  override readonly name = "LeaseLostError";
}

/**
 * A handler went past the time limit of its job, and stopped when it was told to
 * (`delivery.signal`): its transaction is rolled back and the job tried again, as for any failure.
 */
export class JobTooLongError extends Error {
  override readonly name = "JobTooLongError";
  readonly code = "JOB_TOO_LONG";
}

/** The worker stops, and its handler was told to: the job goes back to the queue as it was. */
class WorkerStoppingError extends Error {
  override readonly name = "WorkerStoppingError";
}

/**
 * A handler went past the time limit of a job, and did not stop when it was told to. The connection
 * it was given may still be in use by the handler, so it must not be used again: `processJobs`
 * throws this without another query on it, and the service exits. The job is ready again at once, and
 * given up after {@link MAX_TIMEOUTS} such runs; without a `heartbeat` connection to say so, it
 * comes back when its lease ends. Its `code` is `JOB_TIMEOUT_NOT_COUNTED` when the run could not be
 * counted: the job may end as many replicas as it has attempts.
 */
export class JobTimeoutError extends Error {
  override readonly name = "JobTimeoutError";
  code: "JOB_TIMEOUT" | "JOB_TIMEOUT_NOT_COUNTED" = "JOB_TIMEOUT";
}

/**
 * How many runs of a job may use up their time, whatever its retry policy: each one ends a replica,
 * with the jobs of other partners it has in hand, after minutes of its time.
 */
export const MAX_TIMEOUTS = 2;

/**
 * Why a job failed. `errorName` and `errorCode` are short tokens (the class and the code of the
 * error, or `Error` when they are not), which a log line may carry; `error` is its text, which
 * can quote a partner's document (a price, a GLN): it goes to the dead-letter row and to debug
 * logs only (#400, ADR 14).
 */
export interface OutcomeError {
  readonly errorName: string;
  readonly errorCode?: string;
  readonly error: string;
}

/** What became of a job read from a queue. */
export type Outcome =
  | { readonly msgId: string; readonly result: "done" }
  | ({
      readonly msgId: string;
      readonly result: "retry";
      readonly delaySeconds: number;
    } & OutcomeError)
  /** What it needs is down: it comes back after the delay, with no attempt spent. */
  | ({
      readonly msgId: string;
      readonly result: "deferred";
      readonly delaySeconds: number;
    } & OutcomeError)
  | ({
      readonly msgId: string;
      readonly result: "dead";
      /** The message the job was about, when its envelope names one. */
      readonly messageId?: string;
      /** Why `onDeadLetter` failed, when it did: the letter is sent, what the hook records is not. */
      readonly hookFailed?: OutcomeError;
    } & OutcomeError)
  /** Handed back because the worker is stopping, before it was handled or in the middle: as if it had not been read. */
  | { readonly msgId: string; readonly result: "released" }
  /** Another worker holds it now (the lease had ended): nothing of this attempt was kept. */
  | { readonly msgId: string; readonly result: "lost" };

/**
 * What the dead-letter queue `<queue>_dlq` keeps of a job, as the Go connectors write it (#300):
 * its id in the queue, the job as it was, why it was given up, and how many times it was read
 * (`contracts/jobs/dead-letter.schema.json`). The id is pgmq's `msg_id`, a `bigint`, written as a
 * string: a JavaScript number cannot hold every bigint without loss.
 */
export interface DeadLetter {
  readonly id: string;
  readonly message: unknown;
  readonly reason: string;
  readonly attempts: number;
}

export interface ProcessOptions {
  /** Seconds a job read stays hidden from other readers. Longer than a handler takes. Default 30. */
  readonly visibilitySeconds?: number;
  /** Jobs read at once. Default 1. A job read before is read alone, whatever the batch. */
  readonly batch?: number;
  /**
   * Where the consumer is in the queue, to keep from a call to the next so that the groups are
   * served in turn. `consume` keeps its own; without it, each call starts at the first group.
   */
  readonly claims?: Claims;
  readonly retry?: Partial<RetryPolicy>;
  /** Keep a copy of a job done in the archive of the queue (`archive`), or not (`delete`, default). */
  readonly done?: "delete" | "archive";
  /** For tests: the random numbers of the jitter. */
  readonly random?: () => number;
  /**
   * Stops the work: once aborted, no job is read, and the jobs read but not started are handed
   * back. The job in hand is finished (its transaction commits or rolls back as usual).
   */
  readonly signal?: AbortSignal;
  /**
   * Keeps the lease of the job in hand while its handler runs, by pushing its visibility back by
   * `visibilitySeconds` every `visibilitySeconds / 3`. Needs a second connection: the first is in
   * the handler's transaction, where the change would not be seen until it ends. It also counts
   * the runs past `timeoutMs`, when the first connection cannot be used any more.
   */
  readonly heartbeat?: SqlClient;
  /**
   * Longest time a handler may take, in milliseconds. Past it, the handler is told to stop
   * (`delivery.signal`): if it does within `graceMs`, its job alone fails ({@link JobTooLongError});
   * otherwise `processJobs` throws a {@link JobTimeoutError}. Default 5 minutes.
   */
  readonly timeoutMs?: number;
  /** How long a handler told to stop has to do so, in milliseconds. Default 10 s. */
  readonly graceMs?: number;
  /**
   * The end of the time a stopping worker gives the job in hand. Once aborted, its handler is told to
   * stop, its transaction is rolled back and the job is handed back at once, with no attempt spent:
   * another worker takes it now rather than when the lease ends. A handler that does not stop within
   * {@link HAND_BACK_GRACE_MS} makes `processJobs` throw a {@link JobTimeoutError}, its job handed
   * back through `heartbeat` all the same.
   */
  readonly handBack?: AbortSignal;
  /**
   * Called when a job is dead-lettered (a PermanentError, the last attempt, an invalid job, a
   * poison job), in the transaction that sends the letter and removes the job, before the letter
   * is sent: what it records commits with them, or not at all. It runs in a savepoint: when it
   * throws, its writes are rolled back to the savepoint and the job is dead-lettered all the same
   * (the hook never leaves a job in the queue), and its outcome says so (`hookFailed`); so does a
   * statement of it that waits for longer than 30 s, or than `timeoutMs`. Use it to tell the owner of the job that it was
   * given up, for example to fail the message the job was about.
   */
  readonly onDeadLetter?: (client: SqlClient, letter: DeadLetter) => Promise<void>;
  /** Told what became of each job as soon as it has ended, for logs and metrics. */
  readonly onOutcome?: (outcome: Outcome) => void;
}

/**
 * The text of an error as jsonb takes it: what an error says can quote a file, which holds anything.
 * jsonb refuses U+0000 and half of a surrogate pair, which cutting a text can leave; a letter that
 * could not be written would stop the consumer, and the next one that reads the job.
 */
const storable = (text: string): string =>
  text.slice(0, 2000).replaceAll("\u0000", "\ufffd").toWellFormed();

function message(error: unknown): { name: string; message: string } {
  try {
    return error instanceof Error
      ? { name: storable(error.name), message: storable(error.message) }
      : { name: "Error", message: storable(String(error)) };
  } catch {
    // What was thrown cannot be read as text (an object of no prototype): it still failed the job.
    return { name: "Error", message: "something that is not an error was thrown" };
  }
}

async function inTransaction(client: SqlClient, work: () => Promise<void>): Promise<void> {
  await client.query("BEGIN");
  try {
    await work();
    await client.query("COMMIT");
  } catch (error) {
    // Past its time limit, the handler may still be waiting on this connection (a query that does
    // not end): a ROLLBACK would queue behind it, and the limit would do nothing. The connection is
    // given up instead; closing it makes the server roll the transaction back, and the job comes
    // back when its lease ends.
    if (error instanceof JobTimeoutError) throw error;
    await client.query("ROLLBACK");
    throw error;
  }
}

type Row = ClaimedRow;

/*
 * Fencing: every change to a job read by this worker names the attempt it read (`read_ct`). pgmq's
 * own functions take the id only, so that a slow worker whose lease has ended, and whose job
 * another worker has read since, would delete, archive or delay a job it no longer holds. These
 * statements go to the tables of the queue directly (api.grant_queue gives them to consumers), and
 * change nothing when the attempt is not the one read.
 */
const archiveTable = (queue: string) => `pgmq."a_${queue}"`;

async function fencedDelete(client: SqlClient, queue: string, row: Row): Promise<boolean> {
  const { rows } = await client.query(
    `DELETE FROM ${queueTable(queue)} WHERE msg_id = $1::bigint AND read_ct = $2 RETURNING msg_id`,
    [row.msg_id, row.read_ct],
  );
  return rows.length === 1;
}

async function fencedArchive(client: SqlClient, queue: string, row: Row): Promise<boolean> {
  const { rows } = await client.query(
    `WITH moved AS (
        DELETE FROM ${queueTable(queue)} WHERE msg_id = $1::bigint AND read_ct = $2
        RETURNING msg_id, vt, read_ct, enqueued_at, last_read_at, message, headers
      )
      INSERT INTO ${archiveTable(queue)} (msg_id, vt, read_ct, enqueued_at, last_read_at, message, headers)
      SELECT msg_id, vt, read_ct, enqueued_at, last_read_at, message, headers FROM moved
      RETURNING msg_id`,
    [row.msg_id, row.read_ct],
  );
  return rows.length === 1;
}

/** Makes the job visible again in `seconds` (0: now), if this worker still holds it. */
async function fencedDelay(
  client: SqlClient,
  queue: string,
  row: Row,
  seconds: number,
): Promise<boolean> {
  const { rows } = await client.query(
    `UPDATE ${queueTable(queue)} SET vt = clock_timestamp() + make_interval(secs => $3)
      WHERE msg_id = $1::bigint AND read_ct = $2 RETURNING msg_id`,
    [row.msg_id, row.read_ct, seconds],
  );
  return rows.length === 1;
}

/**
 * Hands back a job that was read and never started, as if it had not been: the attempt is not
 * counted, and it takes its place in its group again. The next reader gets the same attempt number,
 * so this worker must be done with it. An older holder, whose lease had ended before this read, had
 * that number too: until someone reads the job again, it holds it once more, as it would had nobody
 * read it in between, and its heartbeat or its removal says so in one statement.
 */
async function fencedRelease(client: SqlClient, queue: string, row: Row): Promise<boolean> {
  const { rows } = await client.query(
    `UPDATE ${queueTable(queue)} SET vt = least(enqueued_at, clock_timestamp()), read_ct = read_ct - 1,
        last_read_at = CASE WHEN read_ct > 1 THEN last_read_at END
      WHERE msg_id = $1::bigint AND read_ct = $2 RETURNING msg_id`,
    [row.msg_id, row.read_ct],
  );
  return rows.length === 1;
}

/**
 * Hides for `seconds` a job whose handler found what it needs down, the attempt not counted either,
 * as the Go connectors do (`Queue.Defer`): what is said above of the attempt number holds here too.
 * It stays a job read before, which is taken at its time and not behind all those sent since.
 */
async function fencedDefer(
  client: SqlClient,
  queue: string,
  row: Row,
  seconds: number,
): Promise<boolean> {
  const { rows } = await client.query(
    `UPDATE ${queueTable(queue)}
        SET vt = clock_timestamp() + make_interval(secs => $3), read_ct = read_ct - 1
      WHERE msg_id = $1::bigint AND read_ct = $2 RETURNING msg_id`,
    [row.msg_id, row.read_ct, seconds],
  );
  return rows.length === 1;
}

/** Counts a run that went past its time limit, and makes the job ready at once. */
async function fencedTimeout(client: SqlClient, queue: string, row: Row): Promise<void> {
  await client.query(
    `UPDATE ${queueTable(queue)} SET vt = clock_timestamp(),
        headers = coalesce(headers, '{}') || jsonb_build_object('${TIMEOUTS_HEADER}', $3::integer)
      WHERE msg_id = $1::bigint AND read_ct = $2`,
    [row.msg_id, row.read_ct, row.timeouts + 1],
  );
}

/** Commits `work` with the removal of the job, or throws a {@link LeaseLostError} and rolls back. */
async function withRemoval(
  client: SqlClient,
  queue: string,
  row: Row,
  removal: (client: SqlClient, queue: string, row: Row) => Promise<boolean>,
  work: () => Promise<void>,
): Promise<void> {
  await inTransaction(client, async () => {
    await work();
    if (!(await removal(client, queue, row))) {
      throw new LeaseLostError(`job ${row.msg_id} of ${queue} was read again by another worker`);
    }
  });
}

/** Longest statement of the hook of a dead letter, in milliseconds. */
const HOOK_STATEMENT_MS = 30_000;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Moves a job to the dead-letter queue: the letter is sent and the job deleted in one transaction,
 * if this worker still holds it. The letter keeps the job: archiving it as well would write it
 * twice.
 */
async function deadLetter(
  client: SqlClient,
  queue: string,
  row: Row,
  why: OutcomeError,
  options: Pick<ProcessOptions, "onDeadLetter" | "timeoutMs">,
): Promise<Outcome> {
  const hook = options.onDeadLetter;
  const letter: DeadLetter = {
    id: String(row.msg_id),
    message: row.message,
    reason: why.error,
    attempts: row.read_ct,
  };
  let hookFailed: OutcomeError | undefined;
  try {
    await withRemoval(client, queue, row, fencedDelete, async () => {
      if (hook !== undefined) {
        await client.query("SAVEPOINT dead_letter_hook");
        try {
          // A lock nobody gives back (the row of the message) must not hold the consumer for ever.
          const most = Math.min(HOOK_STATEMENT_MS, options.timeoutMs ?? HOOK_STATEMENT_MS);
          await client.query("SELECT set_config('statement_timeout', $1, true)", [String(most)]);
          await hook(client, letter);
          await client.query("RELEASE SAVEPOINT dead_letter_hook");
        } catch (error) {
          hookFailed = reasonOf(error);
          await client.query("ROLLBACK TO SAVEPOINT dead_letter_hook");
        }
      }
      // The letter keeps the group, for a redrive to put the job back in it.
      await client.query("SELECT pgmq.send($1, $2::jsonb, $3::jsonb)", [
        deadLetterQueue(queue),
        JSON.stringify(letter),
        groupHeaders(row.group),
      ]);
    });
  } catch (error) {
    if (error instanceof LeaseLostError) return { msgId: row.msg_id, result: "lost" };
    throw error;
  }
  const messageId = (row.message as { messageId?: unknown } | null)?.messageId;
  return {
    msgId: row.msg_id,
    result: "dead",
    // An identifier, and nothing else a job that is not valid may hold there: a log line has it.
    ...(typeof messageId === "string" && UUID.test(messageId) ? { messageId } : {}),
    ...why,
    ...(hookFailed === undefined ? {} : { hookFailed }),
  };
}

const reasonOf = (error: unknown): OutcomeError => {
  const { name, message: text } = message(error);
  // The same check as every log line's (service-kit): a token, and nothing like a GLN or a price.
  const kind = describeError(error);
  return {
    errorName: error instanceof Error ? kind.name : "Error",
    ...(kind.code === undefined ? {} : { errorCode: kind.code }),
    error: `${name}: ${text}`,
  };
};

/**
 * Runs the handler within the time limit. When it is reached, aborts `controller` and waits `graceMs`
 * for the handler to stop: it then fails as any handler does (JobTooLongError), and its connection
 * is free. A handler that is still running after that holds its connection (JobTimeoutError).
 */
function limited(
  work: Promise<void>,
  timeoutMs: number,
  graceMs: number,
  controller: AbortController,
  handBack: AbortSignal | undefined,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let why: JobTooLongError | WorkerStoppingError | undefined;
  let onHandBack = () => {};
  const notStopped = new Promise<never>((_, reject) => {
    const halt = (reason: JobTooLongError | WorkerStoppingError, ms: number) => {
      clearTimeout(timer);
      // Told to stop for its time already, and its worker stops now: it has no more than that.
      why ??= reason;
      controller.abort(reason);
      timer = setTimeout(
        () => reject(new JobTimeoutError(`${reason.message}, and it did not stop within ${ms} ms`)),
        ms,
      );
    };
    timer = setTimeout(
      () => halt(new JobTooLongError(`the job took longer than ${timeoutMs} ms`), graceMs),
      timeoutMs,
    );
    onHandBack = () =>
      halt(
        new WorkerStoppingError("the worker stops before the end of the job"),
        HAND_BACK_GRACE_MS,
      );
    if (handBack?.aborted === true) onHandBack();
    else handBack?.addEventListener("abort", onHandBack, { once: true });
  });
  // Told to stop, a handler throws whatever it was doing: the reason is why it was told.
  const stopped = work.catch((error: unknown) => {
    throw why !== undefined && controller.signal.reason === why ? why : error;
  });
  return Promise.race([stopped, notStopped]).finally(() => {
    clearTimeout(timer);
    handBack?.removeEventListener("abort", onHandBack);
  });
}

/** How long a statement on the other connection may hold up what comes next, in milliseconds. */
const WITHIN_MS = 5000;

/** Whether the work succeeded within WITHIN_MS; never fails, never lasts. */
const inTime = (work: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    work.then(
      () => true,
      () => false,
    ),
    sleep(WITHIN_MS, false, { ref: false }),
  ]);

/**
 * What is left to do for the jobs of a batch when one used up its time, on the other connection, as
 * the first cannot be used any more and the service is to exit: counts the run, and hands back the
 * jobs that were not started, rather than leave them to their leases with an attempt less.
 */
async function leaveAfterTimeout(
  heartbeat: SqlClient | undefined,
  queue: string,
  late: Row,
  waiting: readonly Row[],
  error: JobTimeoutError,
  stopping: boolean,
): Promise<Outcome[]> {
  if (heartbeat === undefined) return [];
  // The worker stops on purpose: the job is not at fault, and only its attempt stays counted, which
  // fences this one.
  const left = stopping
    ? fencedDelay(heartbeat, queue, late, 0)
    : fencedTimeout(heartbeat, queue, late);
  if (!(await inTime(left))) {
    if (!stopping) error.code = "JOB_TIMEOUT_NOT_COUNTED";
    return [];
  }
  const released: Outcome[] = [];
  await inTime(
    (async () => {
      for (const row of waiting) {
        const held = await fencedRelease(heartbeat, queue, row);
        released.push({ msgId: row.msg_id, result: held ? "released" : "lost" });
      }
    })(),
  );
  return released;
}

/**
 * Reads up to `batch` jobs of a queue and handles each in a transaction that also removes it.
 * The handler gets the client, in that transaction: what it writes, and the jobs it sends next,
 * commit with the removal, or not at all. The removal is fenced by the attempt read, so a worker
 * whose lease has ended and whose job another worker has read commits nothing (outcome `lost`):
 * the effect of a job is applied once. The client must be one connection, used by nothing else
 * meanwhile. Returns what became of each job; an empty list when the queue had nothing ready.
 *
 * - A job read more than `maxAttempts` times without finishing (its worker died each time) is a
 *   poison: it goes to the dead-letter queue without being run again.
 * - A handler past `timeoutMs` is told to stop; one that does not makes this throw a
 *   {@link JobTimeoutError} (see there), and a job that did it {@link MAX_TIMEOUTS} times goes to
 *   the dead-letter queue.
 * - A job of a batch whose lease has run down while the ones before it ran has it renewed before it
 *   starts, or is left to the worker that has read it since.
 */
export async function processJobs(
  client: SqlClient,
  types: JobTypes,
  queue: string,
  handler: (job: Job, client: SqlClient, delivery: Delivery) => Promise<void>,
  options: ProcessOptions = {},
): Promise<Outcome[]> {
  checkName(queue);
  if (options.signal?.aborted) return [];
  const policy: RetryPolicy = { ...DEFAULT_RETRY, ...options.retry };
  const visibilitySeconds = options.visibilitySeconds ?? 30;
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const graceMs = options.graceMs ?? 10_000;
  const claims = options.claims ?? new Claims();
  const claimedAt = performance.now();
  const rows = await claims.take(client, queue, visibilitySeconds, options.batch ?? 1);
  const outcomes: Outcome[] = [];
  const ended = (outcome: Outcome) => {
    outcomes.push(outcome);
    options.onOutcome?.(outcome);
  };
  for (const [index, row] of rows.entries()) {
    if (options.signal?.aborted) {
      // Stopping: another worker takes it now rather than when the lease ends.
      const held = await fencedRelease(client, queue, row);
      ended({ msgId: row.msg_id, result: held ? "released" : "lost" });
      continue;
    }
    // It waited for the jobs before it, with no heartbeat: a whole lease for its own run, or none
    // when another worker has it.
    if (
      performance.now() - claimedAt > (visibilitySeconds * 1000) / 3 &&
      !(await fencedDelay(client, queue, row, visibilitySeconds))
    ) {
      ended({ msgId: row.msg_id, result: "lost" });
      continue;
    }
    if (row.timeouts >= MAX_TIMEOUTS) {
      ended(
        await deadLetter(
          client,
          queue,
          row,
          {
            errorName: "JobTimeoutError",
            error: `timeout: ${row.timeouts} runs used up their time, as many as a job may`,
          },
          options,
        ),
      );
      continue;
    }
    if (row.read_ct > policy.maxAttempts) {
      ended(
        await deadLetter(
          client,
          queue,
          row,
          {
            errorName: "PoisonJob",
            error: `poison: read ${row.read_ct} times without finishing, more than the ${policy.maxAttempts} attempts allowed`,
          },
          options,
        ),
      );
      continue;
    }
    let job: Job;
    try {
      job = types.check(row.message);
    } catch (error) {
      // A job that is not valid now will not be valid later.
      ended(await deadLetter(client, queue, row, reasonOf(error), options));
      continue;
    }
    const controller = new AbortController();
    const lease = keepLease(options.heartbeat, queue, row, visibilitySeconds, controller);
    try {
      await withRemoval(
        client,
        queue,
        row,
        options.done === "archive" ? fencedArchive : fencedDelete,
        () =>
          limited(
            handler(job, client, {
              msgId: row.msg_id,
              attempt: row.read_ct,
              signal: controller.signal,
            }),
            timeoutMs,
            graceMs,
            controller,
            options.handBack,
          ),
      );
      await lease.stop();
      ended({ msgId: row.msg_id, result: "done" });
    } catch (error) {
      await lease.stop();
      if (error instanceof JobTimeoutError) {
        const waiting = rows.slice(index + 1);
        const stopping = options.handBack?.aborted === true;
        const released = await leaveAfterTimeout(
          options.heartbeat,
          queue,
          row,
          waiting,
          error,
          stopping,
        );
        for (const outcome of released) ended(outcome);
        throw error;
      }
      if (error instanceof LeaseLostError || lease.lost()) {
        ended({ msgId: row.msg_id, result: "lost" });
        continue;
      }
      if (error instanceof WorkerStoppingError) {
        const held = await fencedDefer(client, queue, row, 0);
        ended({ msgId: row.msg_id, result: held ? "released" : "lost" });
        continue;
      }
      if (error instanceof UnavailableError && row.age < policy.unavailableForSeconds) {
        const outage = Math.min(row.age, error.downForSeconds ?? row.age);
        const delaySeconds = deferralSeconds(outage, policy, options.random);
        ended(
          (await fencedDefer(client, queue, row, delaySeconds))
            ? { msgId: row.msg_id, result: "deferred", delaySeconds, ...reasonOf(error) }
            : { msgId: row.msg_id, result: "lost" },
        );
        continue;
      }
      if (
        error instanceof PermanentError ||
        error instanceof InvalidJobError ||
        row.read_ct >= policy.maxAttempts
      ) {
        ended(await deadLetter(client, queue, row, reasonOf(error), options));
        continue;
      }
      const delaySeconds = retryDelaySeconds(row.read_ct, policy, options.random);
      if (!(await fencedDelay(client, queue, row, delaySeconds))) {
        ended({ msgId: row.msg_id, result: "lost" });
        continue;
      }
      ended({ msgId: row.msg_id, result: "retry", delaySeconds, ...reasonOf(error) });
    }
  }
  return outcomes;
}

/**
 * Pushes the visibility of a job back every third of its lease while its handler runs, on another
 * connection, fenced by the attempt read. When a push changes nothing, another worker has read the
 * job: the lease is lost, and the handler is told to stop (its removal will fail and roll back).
 * A push that fails (a network blip) is tried again at the next tick; after HEARTBEAT_TRIES failures
 * in a row, the lease is as good as gone, and the handler is told to stop.
 */
/** Heartbeats that may fail in a row before the lease is given up: three, a whole lease. */
export const HEARTBEAT_TRIES = 3;

function keepLease(
  heartbeat: SqlClient | undefined,
  queue: string,
  row: Row,
  visibilitySeconds: number,
  controller: AbortController,
): { stop: () => Promise<void>; lost: () => boolean } {
  if (heartbeat === undefined) return { stop: async () => {}, lost: () => false };
  let pushing: Promise<unknown> | undefined;
  let failures = 0;
  let lost = false;
  const failed = () => {
    failures++;
    if (failures < HEARTBEAT_TRIES || lost) return;
    lost = true;
    controller.abort(
      new LeaseLostError(
        `the lease of job ${row.msg_id} of ${queue} could not be kept: ${HEARTBEAT_TRIES} heartbeats failed`,
      ),
    );
  };
  const timer = setInterval(
    () => {
      if (lost) return;
      // One at a time: a push that has no answer yet has failed, and another would only land later.
      if (pushing !== undefined) {
        failed();
        return;
      }
      pushing = fencedDelay(heartbeat, queue, row, visibilitySeconds)
        .then((held) => {
          failures = 0;
          if (held) return;
          lost = true;
          controller.abort(
            new LeaseLostError(`job ${row.msg_id} of ${queue} was read again by another worker`),
          );
        }, failed)
        .finally(() => {
          pushing = undefined;
        });
    },
    Math.max(1, visibilitySeconds / 3) * 1000,
  );
  return {
    // The push under way is waited for, so that it does not hide the job again after its end, but
    // not for ever: a database that does not answer must not keep the service from exiting.
    stop: async () => {
      clearInterval(timer);
      if (pushing !== undefined) await inTime(pushing);
    },
    lost: () => lost,
  };
}

export interface ConsumeOptions extends ProcessOptions {
  /** Stops the loop: see {@link ProcessOptions.signal}. */
  readonly signal: AbortSignal;
  /** How long to wait when the queue is empty, in milliseconds. Default 1000. */
  readonly idleMs?: number;
  /**
   * Waits when the queue is empty, instead of sleeping `idleMs`: it may end sooner, when a job is
   * sent (a LISTEN on the queue's notifications), and must end when `signal` is aborted.
   */
  readonly wait?: (idleMs: number, signal: AbortSignal) => Promise<void>;
}

/**
 * Handles the jobs of a queue until `signal` is aborted, then returns once the job in hand is
 * finished and the other jobs read are handed back. Wire the signal to SIGTERM: a replica that is
 * stopped loses nothing, and one that is killed loses nothing either, its jobs being read again
 * when their leases end. A failure of the database is thrown: the service then exits and is
 * restarted.
 */
export async function consume(
  client: SqlClient,
  types: JobTypes,
  queue: string,
  handler: (job: Job, client: SqlClient, delivery: Delivery) => Promise<void>,
  options: ConsumeOptions,
): Promise<void> {
  const { signal } = options;
  const turn = { ...options, claims: options.claims ?? new Claims() };
  while (!signal.aborted) {
    const outcomes = await processJobs(client, types, queue, handler, turn);
    if (outcomes.length === 0) {
      const idleMs = options.idleMs ?? 1000;
      if (options.wait === undefined) await sleep(idleMs, undefined, { signal }).catch(() => {});
      else await options.wait(idleMs, signal);
    }
  }
}

export interface RedriveOptions {
  /** Most dead letters to send back. Default 100. */
  readonly limit?: number;
  /** Which ones: by default all. The others stay in the dead-letter queue. */
  readonly select?: (letter: DeadLetter) => boolean;
}

/**
 * Sends dead letters back to their queue, as new jobs with their attempts counted from 1 again,
 * once the cause is fixed. Each is moved in a transaction: it is either back in the queue or still
 * a dead letter. Returns how many were sent back. It reads the dead-letter queue: run it with the
 * role of the queue's consumer or the owner, not one that only sends to the queue (#558).
 */
export async function redrive(
  client: SqlClient,
  queue: string,
  options: RedriveOptions = {},
): Promise<number> {
  checkName(queue);
  const dead = deadLetterQueue(queue);
  const limit = options.limit ?? 100;
  let moved = 0;
  const skipped: string[] = [];
  while (moved < limit) {
    const { rows } = await client.query<{
      msg_id: string | number;
      message: DeadLetter;
      job_group: string;
    }>(
      `SELECT msg_id::text AS msg_id, message, coalesce(headers->>'${GROUP_HEADER}', '') AS job_group
        FROM pgmq.read($1, 60, 1)`,
      [dead],
    );
    const row = rows[0];
    if (row === undefined) break;
    const id = String(row.msg_id);
    if (options.select !== undefined && !options.select(row.message)) {
      skipped.push(id);
      continue;
    }
    await inTransaction(client, async () => {
      await client.query("SELECT pgmq.send($1, $2::jsonb, $3::jsonb)", [
        queue,
        JSON.stringify(row.message.message),
        groupHeaders(row.job_group),
      ]);
      await client.query("SELECT pgmq.delete($1, $2::bigint)", [dead, id]);
    });
    moved++;
  }
  // The dead letters left aside are visible again at once, for the next look.
  for (const id of skipped) {
    await client.query("SELECT pgmq.set_vt($1, $2::bigint, clock_timestamp())", [dead, id]);
  }
  return moved;
}
