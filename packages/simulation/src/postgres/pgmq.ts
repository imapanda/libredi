import type { Result, Transaction } from "./engine.ts";
import { type JobRow, jobsOf, throttles } from "./schema.ts";

/*
 * pgmq, and the statements that @libredi/queue and the connectors run on the tables of its queues:
 * reading hides a job for a while and counts the reading; a change names the reading it was given
 * (`read_ct`), and does nothing once another reader has the job.
 */

const rows = (found: Record<string, unknown>[]): Result => ({
  rows: found,
  rowCount: found.length,
});

/** pgmq.send, with the trigger that notifies who listens. */
export async function send(
  tx: Transaction,
  queue: string,
  message: unknown,
  delaySeconds = 0,
  headers: JobRow["headers"] = null,
): Promise<number> {
  const id = tx.database.serial();
  const now = tx.database.clock();
  tx.put<JobRow>(jobsOf(queue), String(id), {
    queue,
    id,
    readCount: 0,
    visibleAt: now + delaySeconds * 1000,
    enqueuedAt: now,
    message,
    headers,
  });
  // The trigger updates the row of the queue when it is due: a sender that finds it so waits for
  // another that has just updated it, until that one commits, then finds it is no longer due.
  const due = () => {
    const throttle = tx.get(throttles, queue);
    const elapsed = tx.database.clock() - (throttle?.lastNotifiedAt ?? 0);
    return throttle !== undefined && elapsed >= throttle.everyMs ? throttle : undefined;
  };
  if (due() !== undefined) {
    await tx.lock(throttles, queue, "no key update");
    const throttle = due();
    if (throttle !== undefined) {
      tx.put(throttles, queue, { ...throttle, lastNotifiedAt: tx.database.clock() });
      tx.notifications.push(`pgmq.q_${queue}.INSERT`);
    }
  }
  return id;
}

/** pgmq.read: the oldest jobs that are due and that nobody is changing. */
export function read(tx: Transaction, queue: string, seconds: number, most: number): JobRow[] {
  const table = jobsOf(queue);
  const now = tx.database.clock();
  const taken: JobRow[] = [];
  for (const job of tx.all(table).sort((a, b) => a.id - b.id)) {
    if (taken.length === most) break;
    if (job.visibleAt > now || !tx.tryLock(table, String(job.id), "update")) continue;
    const leased = { ...job, readCount: job.readCount + 1, visibleAt: now + seconds * 1000 };
    tx.put(table, String(job.id), leased);
    taken.push(leased);
  }
  return taken;
}

/** A job once locked: undefined, and no lock, when another transaction removed it meanwhile. */
async function locked(tx: Transaction, queue: string, id: string): Promise<JobRow | undefined> {
  const table = jobsOf(queue);
  if (tx.get(table, id) === undefined) return undefined;
  const before = tx.locks.length;
  await tx.lock(table, id, "update");
  const job = tx.get(table, id);
  if (job === undefined) tx.database.release(tx, before);
  return job;
}

/** A job as the reader that holds it sees it once locked; undefined when it holds it no more. */
async function held(
  tx: Transaction,
  queue: string,
  id: string,
  readCount: number,
): Promise<JobRow | undefined> {
  if (tx.get(jobsOf(queue), id)?.readCount !== readCount) return undefined;
  const job = await locked(tx, queue, id);
  return job?.readCount === readCount ? job : undefined;
}

/** DELETE ... WHERE msg_id = $1 AND read_ct = $2: the job, or undefined when it was not held. */
export async function remove(
  tx: Transaction,
  queue: string,
  id: string,
  readCount: number,
): Promise<JobRow | undefined> {
  const job = await held(tx, queue, id, readCount);
  if (job !== undefined) tx.remove(jobsOf(queue), id);
  return job;
}

/** UPDATE ... SET vt = ... WHERE msg_id = $1 AND read_ct = $2; `uncount` gives the reading back. */
export async function delay(
  tx: Transaction,
  queue: string,
  id: string,
  readCount: number,
  seconds: number,
  uncount = false,
): Promise<boolean> {
  if (uncount && readCount < 1) return false;
  const job = await held(tx, queue, id, readCount);
  if (job === undefined) return false;
  tx.put(jobsOf(queue), id, {
    ...job,
    visibleAt: tx.database.clock() + seconds * 1000,
    readCount: uncount ? job.readCount - 1 : job.readCount,
  });
  return true;
}

const READ = /^SELECT (.*) FROM pgmq\.read\(\$1, (\$2|\d+), (\$3|\d+)\)$/;
/** What a reading may ask of a job, as it is asked. */
const COLUMNS: Readonly<Record<string, (job: JobRow, now: number) => Record<string, unknown>>> = {
  "msg_id::text AS msg_id": (job) => ({ msg_id: String(job.id) }),
  read_ct: (job) => ({ read_ct: job.readCount }),
  message: (job) => ({ message: structuredClone(job.message) }),
  "extract(epoch FROM clock_timestamp() - enqueued_at)::float8 AS age": (job, now) => ({
    age: (now - job.enqueuedAt) / 1000,
  }),
  "coalesce(headers->>'x-pgmq-group', '') AS job_group": (job) => ({
    job_group: job.headers?.["x-pgmq-group"] ?? "",
  }),
};
const SEND =
  /^SELECT pgmq\.send\(\$1, \$2::jsonb(, \$3::jsonb)?(?:, \$[34]::integer)?\)(?:::text AS (\w+))?$/;
const FENCED_DELETE =
  /^DELETE FROM pgmq\."q_(\w+)" WHERE msg_id = \$1::bigint AND read_ct = \$2 RETURNING msg_id$/;
/** With the reading given back, or not: a job put off because what it needs is down (#807). */
const FENCED_DELAY =
  /^UPDATE pgmq\."q_(\w+)" SET vt = clock_timestamp\(\) \+ make_interval\(secs => \$3\)(, read_ct = read_ct - 1)? WHERE msg_id = \$1::bigint AND read_ct = \$2(?: AND read_ct > 0)? RETURNING msg_id$/;

const DELETE = /^SELECT pgmq\.delete\(\$1, \$2::bigint\)(?: AS done)?$/;
const PUT_BACK = /^SELECT pgmq\.set_vt\(\$1, \$2::bigint, clock_timestamp\(\)\)$/;

/** A statement of @libredi/queue or of the api on a queue; undefined when it is none of them. */
export async function pgmqStatement(
  tx: Transaction,
  statement: string,
  values: readonly unknown[],
): Promise<Result | undefined> {
  const text = statement.trim().replaceAll(/\s+/g, " ");
  const reading = READ.exec(text);
  if (reading !== null) {
    // The commas between the columns, not those of a function's arguments.
    const asked = (reading[1] as string).split(/, (?![^(]*\))/).map((column) => COLUMNS[column]);
    if (asked.includes(undefined)) return undefined;
    const given = (word: string | undefined, value: unknown) =>
      Number(word?.startsWith("$") ? value : word);
    const seconds = given(reading[2], values[1]);
    const jobs = read(tx, String(values[0]), seconds, given(reading[3], values[2]));
    const now = tx.database.clock();
    return rows(jobs.map((job) => Object.assign({}, ...asked.map((column) => column?.(job, now)))));
  }
  const sending = SEND.exec(text);
  if (sending !== null) {
    const [queue, message, ...more] = values;
    const headers = sending[1] === undefined ? null : more.shift();
    const id = await send(
      tx,
      String(queue),
      JSON.parse(String(message)),
      Number(more[0] ?? 0),
      headers == null ? null : JSON.parse(String(headers)),
    );
    return rows([{ [sending[2] ?? "send"]: String(id) }]);
  }
  const deleting = FENCED_DELETE.exec(text);
  if (deleting !== null) {
    const job = await remove(tx, deleting[1] as string, String(values[0]), Number(values[1]));
    return rows(job === undefined ? [] : [{ msg_id: String(job.id) }]);
  }
  // What sends dead letters back: by their id alone, as pgmq does.
  if (DELETE.test(text) || PUT_BACK.test(text)) {
    const queue = String(values[0]);
    const table = jobsOf(queue);
    const id = String(values[1]);
    const job = await locked(tx, queue, id);
    if (job === undefined) return rows([{ done: false }]);
    if (DELETE.test(text)) tx.remove(table, id);
    else tx.put(table, id, { ...job, visibleAt: tx.database.clock() });
    return rows([{ done: true }]);
  }
  const delaying = FENCED_DELAY.exec(text);
  if (delaying !== null) {
    const queue = delaying[1] as string;
    const id = String(values[0]);
    const uncount = delaying[2] !== undefined;
    const done = await delay(tx, queue, id, Number(values[1]), Number(values[2]), uncount);
    return rows(done ? [{ msg_id: id }] : []);
  }
  return undefined;
}
