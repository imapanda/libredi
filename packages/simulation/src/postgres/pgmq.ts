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

/** pgmq.send: who listens is told once the transaction commits. */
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
    enqueuedAt: tx.startedAt,
    lastReadAt: null,
    message,
    headers,
  });
  return id;
}

/**
 * api.notify_queue_listeners, the trigger of a queue that waits for the end of the transaction: it
 * tells who listens that a job was sent, at most once in a while, and never waits for another.
 */
export function notifyListeners(tx: Transaction): void {
  for (const [queue, throttle] of tx.database.committed(throttles)) {
    const table = jobsOf(queue);
    const before = tx.database.committed(table);
    const written = [...(tx.writes.get(table.name) ?? [])];
    if (!written.some(([id, job]) => job !== undefined && !before.has(id))) continue;
    const now = tx.database.clock();
    if (now - throttle.lastNotifiedAt < throttle.everyMs) continue;
    tx.put(throttles, queue, { ...throttle, lastNotifiedAt: now });
    tx.notifications.push(`pgmq.q_${queue}.INSERT`);
  }
}

/** pgmq.read: the oldest jobs that are due and that nobody is changing. */
export function read(tx: Transaction, queue: string, seconds: number, most: number): JobRow[] {
  const table = jobsOf(queue);
  const now = tx.database.clock();
  const taken: JobRow[] = [];
  for (const job of tx.all(table).sort((a, b) => a.id - b.id)) {
    if (taken.length === most) break;
    if (job.visibleAt > now || !tx.tryLock(table, String(job.id), "update")) continue;
    const visibleAt = now + seconds * 1000;
    const leased = { ...job, readCount: job.readCount + 1, visibleAt, lastReadAt: now };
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

/** The header that names the group of a job, as a partner or an endpoint. */
const groupOf = (job: JobRow): string => String(job.headers?.["x-pgmq-group"] ?? "");

/** Whether someone took the job before, and did not give it back as it was. */
const wasRead = (job: JobRow): boolean => job.lastReadAt !== null;

/** What a claim of @libredi/queue asks: see `claimStatement` in packages/queue/src/claims.ts. */
export interface Claim {
  readonly leaseSeconds: number;
  readonly most: number;
  /** The last group served, and what `vt` is above, for the jobs read before and the fresh ones. */
  readonly after: { readonly read: string; readonly fresh: string };
  readonly above: { readonly read: number; readonly fresh: number };
  readonly readFirst: boolean;
  /** A job taken again has a lease of its own length, so that those that died together part (#903). */
  readonly parted: boolean;
}

/** The index the claims walk orders the groups by their bytes (COLLATE "C"). */
const byGroup = (a: JobRow, b: JobRow) =>
  Buffer.compare(Buffer.from(groupOf(a)), Buffer.from(groupOf(b)));

/** The claim: fresh jobs in turn between groups, or one job read before, alone. */
export function claim(
  tx: Transaction,
  queue: string,
  asked: Claim,
): (JobRow & { readonly again: boolean })[] {
  const table = jobsOf(queue);
  const now = tx.database.clock();
  const ready = (kind: "read" | "fresh") => {
    const due = tx
      .all(table)
      .filter((job) => wasRead(job) === (kind === "read"))
      .filter((job) => job.visibleAt > asked.above[kind] && job.visibleAt <= now)
      .sort((a, b) => byGroup(a, b) || a.visibleAt - b.visibleAt || a.id - b.id);
    const last = Buffer.from(asked.after[kind]);
    const isNext = (job: JobRow) => Buffer.compare(Buffer.from(groupOf(job)), last) > 0;
    const most = kind === "read" ? 1 : asked.most;
    for (const side of [due.filter(isNext), due.filter((job) => !isNext(job))]) {
      const locked: JobRow[] = [];
      for (const job of side) {
        if (locked.length === most) break;
        if (tx.tryLock(table, String(job.id), "update")) locked.push(job);
      }
      if (locked.length > 0) return locked;
    }
    return [];
  };
  const [first, second] = asked.readFirst
    ? (["read", "fresh"] as const)
    : (["fresh", "read"] as const);
  const found = ready(first);
  return (found.length > 0 ? found : ready(second)).map((job) => {
    const at = tx.database.clock();
    const longer = asked.parted && wasRead(job) ? 1 + Math.random() : 1;
    const visibleAt = at + asked.leaseSeconds * longer * 1000;
    const leased = { ...job, readCount: job.readCount + 1, visibleAt, lastReadAt: at };
    tx.put(table, String(job.id), leased);
    return { ...leased, again: wasRead(job) };
  });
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

/** UPDATE ... WHERE msg_id = $1 AND read_ct = $2: whether the job was held, and changed. */
export async function change(
  tx: Transaction,
  queue: string,
  id: string,
  readCount: number,
  changed: (job: JobRow, now: number) => Partial<JobRow>,
): Promise<boolean> {
  const job = await held(tx, queue, id, readCount);
  if (job === undefined) return false;
  tx.put(jobsOf(queue), id, { ...job, ...changed(job, tx.database.clock()) });
  return true;
}

/** Puts the job off; `uncount` gives the reading back. */
export const delay = (
  tx: Transaction,
  queue: string,
  id: string,
  readCount: number,
  seconds: number,
  uncount = false,
): Promise<boolean> =>
  uncount && readCount < 1
    ? Promise.resolve(false)
    : change(tx, queue, id, readCount, (job, now) => ({
        visibleAt: now + seconds * 1000,
        readCount: uncount ? job.readCount - 1 : job.readCount,
      }));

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
const CLAIM = /^WITH read_next AS .* UPDATE pgmq\."q_(\w+)" AS job SET vt = /;
const BOUNDS = /^SELECT \(WITH RECURSIVE heads AS .* FROM pgmq\."q_(\w+)" .* AS fresh$/;
/** The changes of a job, by what they set: $3 is what each asks more. */
const CHANGES: Readonly<
  Record<string, (job: JobRow, now: number, asked: unknown) => Partial<JobRow>>
> = {
  "vt = clock_timestamp() + make_interval(secs => $3)": (_, now, seconds) => ({
    visibleAt: now + Number(seconds) * 1000,
  }),
  "vt = least(enqueued_at, clock_timestamp()), read_ct = read_ct - 1, last_read_at = CASE WHEN read_ct > 1 THEN last_read_at END":
    (job, now) => ({
      visibleAt: Math.min(job.enqueuedAt, now),
      readCount: job.readCount - 1,
      lastReadAt: job.readCount > 1 ? job.lastReadAt : null,
    }),
  "vt = clock_timestamp(), headers = coalesce(headers, '{}') || jsonb_build_object('x-libredi-timeouts', $3::integer)":
    (job, now, timeouts) => ({
      visibleAt: now,
      headers: { ...job.headers, "x-libredi-timeouts": Number(timeouts) },
    }),
};
const FENCED_CHANGE =
  /^UPDATE pgmq\."q_(\w+)" SET (.+) WHERE msg_id = \$1::bigint AND read_ct = \$2( RETURNING msg_id)?$/;
/** What sends dead letters back, by pages (packages/queue/src/redrive.ts). */
const LAST_LETTER = /^SELECT coalesce\(max\(msg_id\), 0\)::text AS last FROM pgmq\."q_(\w+)"$/;
const LETTERS =
  /^SELECT letter\.msg_id::text AS msg_id, letter\.message FROM pgmq\."q_(\w+)" AS letter WHERE .* LIMIT (\d+) FOR UPDATE SKIP LOCKED$/;
const SEND_LETTERS =
  /^WITH letters AS \( DELETE FROM pgmq\."q_(\w+)" WHERE .* INSERT INTO pgmq\."q_(\w+)" \(vt, headers, message\) /;

/** A moment as the bounds of a claim are given: text, which the claim is given back. */
const moment = (value: unknown): number =>
  value === "-infinity" ? Number.NEGATIVE_INFINITY : Number(value);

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
  const changing = FENCED_CHANGE.exec(text);
  const changed = CHANGES[changing?.[2] ?? ""];
  if (changing !== null && changed !== undefined) {
    const queue = changing[1] as string;
    const id = String(values[0]);
    const done = await change(tx, queue, id, Number(values[1]), (job, now) =>
      changed(job, now, values[2]),
    );
    return rows(done && changing[3] !== undefined ? [{ msg_id: id }] : []);
  }
  const claiming = CLAIM.exec(text);
  if (claiming !== null) {
    const now = tx.database.clock();
    const jobs = claim(tx, claiming[1] as string, {
      leaseSeconds: Number(values[0]),
      most: Number(values[1]),
      after: { read: String(values[2]), fresh: String(values[3]) },
      above: { read: moment(values[4]), fresh: moment(values[5]) },
      readFirst: values[6] === true,
      parted: text.includes("random()"),
    });
    return rows(
      jobs.map((job, i) => ({
        msg_id: String(job.id),
        read_ct: job.readCount,
        message: structuredClone(job.message),
        job_group: groupOf(job),
        timeouts: (job.headers?.["x-libredi-timeouts"] ?? null)?.toString() ?? null,
        age: (now - job.enqueuedAt) / 1000,
        again: job.again,
        place: i + 1,
      })),
    );
  }
  const lastOf = LAST_LETTER.exec(text);
  if (lastOf !== null) {
    const ids = tx.all(jobsOf(lastOf[1] as string)).map((job) => job.id);
    return rows([{ last: String(Math.max(0, ...ids)) }]);
  }
  const looking = LETTERS.exec(text);
  if (looking !== null) {
    const table = jobsOf(looking[1] as string);
    const now = tx.database.clock();
    const due = tx
      .all(table)
      .filter((job) => job.id > Number(values[0]) && job.id <= Number(values[1]))
      .filter((job) => job.visibleAt <= now && "message" in (job.message as object))
      .sort((a, b) => a.id - b.id)
      .filter((job) => tx.tryLock(table, String(job.id), "update"))
      .slice(0, Number(looking[2]));
    return rows(
      due.map((job) => ({ msg_id: String(job.id), message: structuredClone(job.message) })),
    );
  }
  const moving = SEND_LETTERS.exec(text);
  if (moving !== null) {
    const [, from, to] = moving as unknown as [string, string, string];
    const [ids, moved, apart] = values as [string[], number, number];
    const letters = ids.flatMap((id) => tx.get(jobsOf(from), id) ?? []).sort((a, b) => a.id - b.id);
    for (const [place, letter] of letters.entries()) {
      tx.remove(jobsOf(from), String(letter.id));
      const { message } = letter.message as { message: unknown };
      await send(tx, to, message, (Number(moved) + place) * Number(apart), letter.headers);
    }
    return { rows: [], rowCount: letters.length };
  }
  const bounding = BOUNDS.exec(text);
  if (bounding !== null) {
    const now = tx.database.clock();
    const earliest = (read: boolean) => {
      const jobs = tx.all(jobsOf(bounding[1] as string));
      const moments = jobs.filter((job) => wasRead(job) === read).map((job) => job.visibleAt);
      return String(Math.min(now, ...moments) - 0.001);
    };
    return rows([{ read: earliest(true), fresh: earliest(false) }]);
  }
  return undefined;
}
