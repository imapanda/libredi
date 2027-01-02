/*
 * The chaos test of the queue (#101): replicas of a worker (consumer.ts), each a process, consume
 * jobs from a real PostgreSQL while jobs keep arriving, and are killed (SIGKILL), stopped (SIGTERM),
 * restarted, added and removed at random.
 *
 *   LIBREDI_CHAOS_DATABASE_URL=postgres://... node chaos/chaos.ts [--jobs=3000] [--seconds=60]
 *
 * 1. Most jobs are good, and some are not: a few kill the replica that runs them, others always
 *    fail, or can never work. One partner sends four jobs in five. An old transaction stays open all
 *    along, as the dump of a backup does. At the end each good job has had its effect exactly once,
 *    whatever it was read with, and the bad ones are the dead letters, each once, with its cause.
 * 2. Their cause is fixed, and two operators send all the letters back at the same time, under the
 *    same chaos. At the end each has had its effect exactly once, and no letter is left.
 *
 * It holds because a job's effect and its removal commit in one transaction (queue.ts), a killed
 * replica's transaction is rolled back with its connection, its jobs come back when their lease
 * ends, and a job read before is taken alone: a poison gives up no other job than itself.
 * scripts/chaos-queue.sh starts PostgreSQL and runs it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  createQueue,
  type DeadLetter,
  deadLetterQueue,
  type SqlClient,
  sendJob,
} from "../src/queue.ts";
import { redrive } from "../src/redrive.ts";
import { CAUSES, CHAOS_QUEUE, chaosTypes, type Kind } from "./shared.ts";

const option = (name: string, fallback: number): number => {
  const given = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return given === undefined ? fallback : Number(given.slice(name.length + 3));
};
const JOBS = option("jobs", 3000);
const DEADLINE_SECONDS = option("seconds", 90);
const MIN_REPLICAS = 2;
const MAX_REPLICAS = 6;
/** Each costs ten replicas. */
const POISONS = 3;
const DEAD_QUEUE = deadLetterQueue(CHAOS_QUEUE);

const url = process.env["LIBREDI_CHAOS_DATABASE_URL"];
if (url === undefined) throw new Error("LIBREDI_CHAOS_DATABASE_URL is not set");

const connect = async () => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
};
const db = await connect();
const sql = db as unknown as SqlClient;
const number = async (statement: string): Promise<number> =>
  Number((await db.query<{ n: number }>(statement)).rows[0]?.n);

for (const table of ["chaos_effects", "chaos_lost", "chaos_fixed"]) {
  await db.query(`DROP TABLE IF EXISTS ${table}`);
}
// What the replicas stopped by SIGTERM report: the jobs whose late commit the fence refused.
await db.query("CREATE TABLE chaos_lost (pid int NOT NULL, n int NOT NULL)");
// No unique key on purpose: a job applied twice must show, not fail and be retried.
await db.query(
  "CREATE TABLE chaos_effects (message_id uuid NOT NULL, attempt int NOT NULL, pid int NOT NULL)",
);
for (const queue of [CHAOS_QUEUE, DEAD_QUEUE]) {
  await db.query("SELECT pgmq.drop_queue($1) FROM pgmq.meta WHERE queue_name = $1", [queue]);
}
await createQueue(sql, CHAOS_QUEUE);

const consumer = fileURLToPath(new URL("consumer.ts", import.meta.url));
const replicas = new Set<ChildProcess>();
/** The replicas this test killed itself: the others that die so had a poison in hand. */
const victims = new Set<ChildProcess>();
const counts = { started: 0, killed: 0, stopped: 0, poisoned: 0, crashed: 0 };
let chaos = true;

function start(): void {
  const child = spawn(process.execPath, [consumer], { stdio: ["ignore", "inherit", "inherit"] });
  counts.started++;
  replicas.add(child);
  child.once("exit", (code, signal) => {
    replicas.delete(child);
    if (signal === null && code !== 0) counts.crashed++;
    if (signal !== "SIGKILL" || victims.delete(child)) return;
    counts.poisoned++;
    if (chaos) start(); // as the orchestrator restarts a worker
  });
}

const pick = (): ChildProcess | undefined => {
  const all = [...replicas];
  return all[Math.floor(Math.random() * all.length)];
};

/** Kills, stops, starts and removes replicas until `chaos` ends. */
async function trouble(): Promise<void> {
  while (chaos) {
    await sleep(150 + Math.floor(Math.random() * 250));
    if (!chaos) break;
    const roll = Math.random();
    const victim = pick();
    if (roll < 0.45 && victim !== undefined && replicas.size > MIN_REPLICAS - 1) {
      victims.add(victim);
      victim.kill("SIGKILL");
      counts.killed++;
      start();
    } else if (roll < 0.65 && victim !== undefined) {
      victim.kill("SIGTERM");
      counts.stopped++;
      start();
    } else if (roll < 0.8 && replicas.size < MAX_REPLICAS) {
      start();
    } else if (victim !== undefined && replicas.size > MIN_REPLICAS) {
      victim.kill("SIGTERM");
      counts.stopped++;
    }
  }
}

const started = Date.now();
/** Waits for the work to be done, or for the deadline of the whole test. */
async function until(done: () => Promise<boolean>): Promise<void> {
  while (!(await done()) && Date.now() - started < DEADLINE_SECONDS * 1000) await sleep(200);
}

for (let i = 0; i < 4; i++) start();
const old = await connect();
await old.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
await old.query("SELECT count(*) FROM chaos_effects");
const troubling = trouble();

// Jobs arrive while the chaos goes on, in small transactions.
const kinds = new Map<string, Kind>();
const kindOf = (n: number): Kind =>
  n % Math.ceil(JOBS / POISONS) === 40
    ? "poison"
    : n % 100 === 7
      ? "fails"
      : n % 20 === 3
        ? "refused"
        : "touch";
while (kinds.size < JOBS) {
  await db.query("BEGIN");
  for (let i = 0; i < 25 && kinds.size < JOBS; i++) {
    const messageId = randomUUID();
    const kind = kindOf(kinds.size);
    await sendJob(
      sql,
      chaosTypes,
      CHAOS_QUEUE,
      {
        type: "chaos.touch",
        version: 1,
        messageId,
        environment: "test",
        enqueuedAt: new Date().toISOString(),
        payload: { kind },
      },
      { group: `p${Math.random() < 0.8 ? 0 : 1 + Math.floor(Math.random() * 5)}` },
    );
    kinds.set(messageId, kind);
  }
  await db.query("COMMIT");
  await sleep(10);
}
const bad = [...kinds].filter(([, kind]) => kind !== "touch");

/** How often each message had its effect. */
const effects = async (): Promise<Map<string, number>> =>
  new Map(
    (
      await db.query<{ id: string; n: number }>(
        "SELECT message_id::text AS id, count(*)::int AS n FROM chaos_effects GROUP BY 1",
      )
    ).rows.map((row) => [row.id, row.n]),
  );

// 1. Until every good job had its effect and every bad one is a dead letter.
const waiting = () => number(`SELECT count(*)::int AS n FROM pgmq.q_${CHAOS_QUEUE}`);
await until(async () => (await waiting()) === 0);
await old.end();
const first = await effects();
const letters = (
  await db.query<{ message: DeadLetter }>(`SELECT message FROM pgmq.q_${DEAD_QUEUE}`)
).rows;
const lettersOf = new Map<string, string[]>();
for (const { message } of letters) {
  const id = (message.message as { messageId: string }).messageId;
  lettersOf.set(id, [...(lettersOf.get(id) ?? []), message.reason]);
}
const problems: string[] = [];
const expectNone = (what: string, found: readonly unknown[]) => {
  if (found.length > 0) problems.push(`${what}: ${found.length}`);
};
const good = [...kinds].filter(([, kind]) => kind === "touch");
expectNone(
  "good jobs lost",
  good.filter(([id]) => !first.has(id)),
);
expectNone(
  "good jobs given up",
  good.filter(([id]) => lettersOf.has(id)),
);
expectNone(
  "bad jobs that kept an effect",
  bad.filter(([id]) => first.has(id)),
);
expectNone(
  "bad jobs without their one letter, or with another cause",
  bad.filter(([id, kind]) => {
    const reasons = lettersOf.get(id) ?? [];
    const causes = CAUSES[kind as Exclude<Kind, "touch">];
    return reasons.length !== 1 || !causes.some((cause) => reasons[0]?.startsWith(cause));
  }),
);

// 2. The cause is fixed: two operators send the letters back at once.
await db.query("CREATE TABLE chaos_fixed ()");
const operators = await Promise.all([connect(), connect()]);
const moved = await Promise.all(
  operators.map((client) =>
    redrive(client as unknown as SqlClient, CHAOS_QUEUE, { limit: letters.length + 1 }),
  ),
);
await Promise.all(operators.map((client) => client.end()));
const sentBack = moved.reduce((sum, n) => sum + n, 0);
if (sentBack !== letters.length) problems.push(`letters sent back: ${sentBack}`);
await until(async () => (await waiting()) === 0);
const phaseTwo = await number(`SELECT count(*)::int AS n FROM pgmq.q_${DEAD_QUEUE}`);

chaos = false;
await troubling;
// Let the last replicas finish what they hold, then stop them all cleanly.
await sleep(500);
for (const child of replicas) child.kill("SIGTERM");
while (replicas.size > 0) await sleep(50);

const last = await effects();
expectNone(
  "jobs lost",
  [...kinds.keys()].filter((id) => !last.has(id)),
);
expectNone(
  "jobs applied twice",
  [...last.values()].filter((n) => n > 1),
);
const left = await waiting();
if (left > 0) problems.push(`left in the queue: ${left}`);
if (phaseTwo > 0) problems.push(`dead letters once the cause was fixed: ${phaseTwo}`);
if (counts.crashed > 0) problems.push(`replicas that exited with an error: ${counts.crashed}`);
if (counts.killed === 0 || counts.poisoned === 0) problems.push("no replica was killed");
const again = await number("SELECT count(*)::int AS n FROM chaos_effects WHERE attempt > 1");
const fenced = await number("SELECT coalesce(sum(n), 0)::int AS n FROM chaos_lost");
await db.end();

const seconds = ((Date.now() - started) / 1000).toFixed(1);
process.stdout.write(
  [
    `Chaos test of the queue: ${JOBS} jobs in ${seconds} s, ${bad.length} of them bad.`,
    `Replicas started ${counts.started}, killed (SIGKILL) ${counts.killed}, by a poison ${counts.poisoned}, stopped (SIGTERM) ${counts.stopped}.`,
    `Jobs done at a later attempt, after a replica was killed or too slow: ${again}.`,
    `Late commits refused by the fence (replicas stopped cleanly only): ${fenced}.`,
    `Dead letters ${letters.length}, sent back by two operators at once ${moved.join(" and ")}, all done since.`,
    problems.length === 0
      ? "Each job had its effect exactly once."
      : `FAILED. ${problems.join("; ")}.`,
    "",
  ].join("\n"),
);
process.exitCode = problems.length === 0 ? 0 : 1;
