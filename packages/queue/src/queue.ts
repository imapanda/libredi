import { InvalidJobError, type Job, type JobTypes } from "./jobs.ts";

/*
 * Jobs on pgmq queues (ADR 10), through the SQL API of pgmq only, so that any PostgreSQL client
 * works (node-postgres, PGlite) and a service in another language can do the same with SQL.
 *
 * - send: a job is checked against its schema, then sent with the caller's client, so that it
 *   commits with the state change that triggers it (in the caller's transaction).
 * - process: a batch is read with a visibility timeout; each job is checked, then handled in a
 *   transaction that also removes it, so that what the handler writes and the removal of the job
 *   commit together, or not at all.
 * - a handler that fails is retried after a delay that doubles at each attempt, with jitter, until
 *   the policy gives up; a job that cannot succeed (an invalid job, a PermanentError) is not
 *   retried. Both end in the dead-letter queue of the queue, with the error, and can be redriven.
 */

/** What this module needs of a PostgreSQL client: one connection, as pg.Client or PGlite. */
export interface SqlClient {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[] }>;
}

/** A failure that a retry cannot fix: the job goes to the dead-letter queue at once. */
export class PermanentError extends Error {
  override readonly name = "PermanentError";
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
}

export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 5,
  baseDelaySeconds: 5,
  maxDelaySeconds: 3600,
  jitter: 0.2,
};

/** The name of the dead-letter queue of a queue. */
export const deadLetterQueue = (queue: string): string => `${queue}_dead`;

const QUEUE_NAME = /^[a-z][a-z0-9_]{0,40}$/;

function checkName(queue: string): void {
  if (!QUEUE_NAME.test(queue)) {
    throw new Error(
      `${JSON.stringify(queue)} is not a queue name: lower case letters, digits and _`,
    );
  }
}

/**
 * Creates a queue and its dead-letter queue. For migrations and tests: services use queues that
 * exist (the owner of the database creates them, and grants them).
 */
export async function createQueue(client: SqlClient, queue: string): Promise<void> {
  checkName(queue);
  await client.query("SELECT pgmq.create($1)", [queue]);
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

export interface SendOptions {
  /** Seconds before the job can be read. Default 0. */
  readonly delaySeconds?: number;
}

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
): Promise<number> {
  checkName(queue);
  types.check(job);
  const { rows } = await client.query<{ id: string | number }>(
    "SELECT pgmq.send($1, $2::jsonb, $3::integer) AS id",
    [queue, JSON.stringify(job), Math.max(0, Math.trunc(options.delaySeconds ?? 0))],
  );
  return Number(rows[0]?.id);
}

/** What a handler is told besides the job. */
export interface Delivery {
  /** The id of the job in its queue. */
  readonly msgId: number;
  /** 1 for the first attempt, 2 for the first retry... */
  readonly attempt: number;
}

/** What became of a job read from a queue. */
export type Outcome =
  | { readonly msgId: number; readonly result: "done" }
  | {
      readonly msgId: number;
      readonly result: "retry";
      readonly delaySeconds: number;
      readonly error: string;
    }
  | { readonly msgId: number; readonly result: "dead"; readonly error: string };

/** What the dead-letter queue keeps of a job: where it was, how it failed, and the job as it was. */
export interface DeadLetter {
  readonly queue: string;
  readonly msgId: number;
  readonly attempts: number;
  readonly failedAt: string;
  readonly error: { readonly name: string; readonly message: string };
  readonly job: unknown;
}

export interface ProcessOptions {
  /** Seconds a job read stays hidden from other readers. Longer than a handler takes. Default 30. */
  readonly visibilitySeconds?: number;
  /** Jobs read at once. Default 1. */
  readonly batch?: number;
  readonly retry?: Partial<RetryPolicy>;
  /** Keep a copy of a job done in the archive of the queue (`archive`), or not (`delete`, default). */
  readonly done?: "delete" | "archive";
  /** For tests: the random numbers of the jitter. */
  readonly random?: () => number;
}

const message = (error: unknown): { name: string; message: string } =>
  error instanceof Error
    ? { name: error.name, message: error.message.slice(0, 2000) }
    : { name: "Error", message: String(error).slice(0, 2000) };

async function inTransaction(client: SqlClient, work: () => Promise<void>): Promise<void> {
  await client.query("BEGIN");
  try {
    await work();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function deadLetter(
  client: SqlClient,
  queue: string,
  row: { msg_id: number; read_ct: number; message: unknown },
  error: unknown,
): Promise<Outcome> {
  const letter: DeadLetter = {
    queue,
    msgId: row.msg_id,
    attempts: row.read_ct,
    failedAt: new Date().toISOString(),
    error: message(error),
    job: row.message,
  };
  await inTransaction(client, async () => {
    await client.query("SELECT pgmq.send($1, $2::jsonb)", [
      deadLetterQueue(queue),
      JSON.stringify(letter),
    ]);
    await client.query("SELECT pgmq.delete($1, $2::bigint)", [queue, row.msg_id]);
  });
  return {
    msgId: row.msg_id,
    result: "dead",
    error: `${letter.error.name}: ${letter.error.message}`,
  };
}

/**
 * Reads up to `batch` jobs of a queue and handles each in a transaction that also removes it.
 * The handler gets the client, in that transaction: what it writes, and the jobs it sends next,
 * commit with the removal. The client must be one connection, used by nothing else meanwhile.
 * Returns what became of each job; an empty list when the queue had nothing ready.
 */
export async function processJobs(
  client: SqlClient,
  types: JobTypes,
  queue: string,
  handler: (job: Job, client: SqlClient, delivery: Delivery) => Promise<void>,
  options: ProcessOptions = {},
): Promise<Outcome[]> {
  checkName(queue);
  const policy: RetryPolicy = { ...DEFAULT_RETRY, ...options.retry };
  const { rows } = await client.query<{
    msg_id: string | number;
    read_ct: number;
    message: unknown;
  }>("SELECT msg_id, read_ct, message FROM pgmq.read($1, $2, $3)", [
    queue,
    options.visibilitySeconds ?? 30,
    options.batch ?? 1,
  ]);
  const outcomes: Outcome[] = [];
  for (const raw of rows) {
    const row = { msg_id: Number(raw.msg_id), read_ct: raw.read_ct, message: raw.message };
    let job: Job;
    try {
      job = types.check(row.message);
    } catch (error) {
      // A job that is not valid now will not be valid later.
      outcomes.push(await deadLetter(client, queue, row, error));
      continue;
    }
    try {
      await inTransaction(client, async () => {
        await handler(job, client, { msgId: row.msg_id, attempt: row.read_ct });
        await client.query(
          options.done === "archive"
            ? "SELECT pgmq.archive($1, $2::bigint)"
            : "SELECT pgmq.delete($1, $2::bigint)",
          [queue, row.msg_id],
        );
      });
      outcomes.push({ msgId: row.msg_id, result: "done" });
    } catch (error) {
      if (
        error instanceof PermanentError ||
        error instanceof InvalidJobError ||
        row.read_ct >= policy.maxAttempts
      ) {
        outcomes.push(await deadLetter(client, queue, row, error));
        continue;
      }
      const delaySeconds = retryDelaySeconds(row.read_ct, policy, options.random);
      await client.query(
        "SELECT pgmq.set_vt($1, $2::bigint, clock_timestamp() + make_interval(secs => $3))",
        [queue, row.msg_id, delaySeconds],
      );
      const { name, message: text } = message(error);
      outcomes.push({
        msgId: row.msg_id,
        result: "retry",
        delaySeconds,
        error: `${name}: ${text}`,
      });
    }
  }
  return outcomes;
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
 * a dead letter. Returns how many were sent back.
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
  const skipped: number[] = [];
  while (moved < limit) {
    const { rows } = await client.query<{ msg_id: string | number; message: DeadLetter }>(
      "SELECT msg_id, message FROM pgmq.read($1, 60, 1)",
      [dead],
    );
    const row = rows[0];
    if (row === undefined) break;
    const id = Number(row.msg_id);
    if (options.select !== undefined && !options.select(row.message)) {
      skipped.push(id);
      continue;
    }
    await inTransaction(client, async () => {
      await client.query("SELECT pgmq.send($1, $2::jsonb)", [
        queue,
        JSON.stringify(row.message.job),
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
