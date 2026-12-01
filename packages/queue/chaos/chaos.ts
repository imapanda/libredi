/*
 * The chaos test of the queue (#101): replicas of a worker (consumer.ts), each a process, consume
 * jobs from a real PostgreSQL while jobs keep arriving, and are killed (SIGKILL), stopped (SIGTERM),
 * restarted, added and removed at random. When every job has been handled, each must have had its
 * effect exactly once: no job lost, none applied twice, none dead-lettered.
 *
 *   LIBREDI_CHAOS_DATABASE_URL=postgres://... node chaos/chaos.ts [--jobs=3000] [--seconds=60]
 *
 * It holds because a job's effect and its removal commit in one transaction (queue.ts), a killed
 * replica's transaction is rolled back with its connection, and its jobs come back when their
 * lease ends. scripts/chaos-queue.sh starts PostgreSQL and runs it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createQueue, deadLetterQueue, type SqlClient, sendJob } from "../src/queue.ts";
import { CHAOS_QUEUE, chaosTypes } from "./shared.ts";

const option = (name: string, fallback: number): number => {
  const given = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return given === undefined ? fallback : Number(given.slice(name.length + 3));
};
const JOBS = option("jobs", 3000);
const DEADLINE_SECONDS = option("seconds", 90);
const MIN_REPLICAS = 2;
const MAX_REPLICAS = 6;

const url = process.env["LIBREDI_CHAOS_DATABASE_URL"];
if (url === undefined) throw new Error("LIBREDI_CHAOS_DATABASE_URL is not set");

const db = new pg.Client({ connectionString: url });
await db.connect();
const sql = db as unknown as SqlClient;
await db.query("DROP TABLE IF EXISTS chaos_effects");
await db.query("DROP TABLE IF EXISTS chaos_lost");
// What the replicas stopped by SIGTERM report: the jobs whose late commit the fence refused.
await db.query("CREATE TABLE chaos_lost (pid int NOT NULL, n int NOT NULL)");
// No unique key on purpose: a job applied twice must show, not fail and be retried.
await db.query(
  "CREATE TABLE chaos_effects (message_id uuid NOT NULL, attempt int NOT NULL, pid int NOT NULL)",
);
await db.query("SELECT pgmq.drop_queue($1) FROM pgmq.meta WHERE queue_name = $1", [CHAOS_QUEUE]);
await db.query("SELECT pgmq.drop_queue($1) FROM pgmq.meta WHERE queue_name = $1", [
  deadLetterQueue(CHAOS_QUEUE),
]);
await createQueue(sql, CHAOS_QUEUE);

const consumer = fileURLToPath(new URL("consumer.ts", import.meta.url));
const replicas = new Set<ChildProcess>();
const counts = { started: 0, killed: 0, stopped: 0, crashed: 0 };

function start(): void {
  const child = spawn(process.execPath, [consumer], { stdio: ["ignore", "inherit", "inherit"] });
  counts.started++;
  replicas.add(child);
  child.once("exit", (code, signal) => {
    replicas.delete(child);
    if (signal === null && code !== 0) counts.crashed++;
  });
}

const pick = (): ChildProcess | undefined => {
  const all = [...replicas];
  return all[Math.floor(Math.random() * all.length)];
};

for (let i = 0; i < 4; i++) start();

// Jobs arrive while the chaos goes on, in small transactions.
const ids: string[] = [];
const producing = (async () => {
  while (ids.length < JOBS) {
    await db.query("BEGIN");
    for (let i = 0; i < 25 && ids.length < JOBS; i++) {
      const messageId = randomUUID();
      await sendJob(sql, chaosTypes, CHAOS_QUEUE, {
        type: "chaos.touch",
        version: 1,
        messageId,
        environment: "test",
        enqueuedAt: new Date().toISOString(),
        payload: {},
      });
      ids.push(messageId);
    }
    await db.query("COMMIT");
    await sleep(10);
  }
})();

const done = async (): Promise<number> =>
  Number(
    (await db.query("SELECT count(DISTINCT message_id)::int AS n FROM chaos_effects")).rows[0]?.n,
  );

const started = Date.now();
let chaos = true;
const chaosLoop = (async () => {
  while (chaos) {
    await sleep(150 + Math.floor(Math.random() * 250));
    if (!chaos) break;
    const roll = Math.random();
    const victim = pick();
    if (roll < 0.45 && victim !== undefined && replicas.size > MIN_REPLICAS - 1) {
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
})();

await producing;
// Chaos until every job had its effect, or the deadline.
while ((await done()) < JOBS && Date.now() - started < DEADLINE_SECONDS * 1000) await sleep(200);
chaos = false;
await chaosLoop;
// Let the last replicas finish what they hold, then stop them all cleanly.
await sleep(500);
for (const child of replicas) child.kill("SIGTERM");
while (replicas.size > 0) await sleep(50);

const per = await db.query<{ message_id: string; n: number }>(
  "SELECT message_id::text, count(*)::int AS n FROM chaos_effects GROUP BY 1",
);
const seen = new Map(per.rows.map((row) => [row.message_id, row.n]));
const lost = ids.filter((id) => !seen.has(id));
const twice = per.rows.filter((row) => row.n > 1);
const redelivered = Number(
  (await db.query("SELECT count(*)::int AS n FROM chaos_effects WHERE attempt > 1")).rows[0]?.n,
);
const left = Number(
  (await db.query(`SELECT count(*)::int AS n FROM pgmq.q_${CHAOS_QUEUE}`)).rows[0]?.n,
);
const dead = Number(
  (await db.query(`SELECT count(*)::int AS n FROM pgmq.q_${deadLetterQueue(CHAOS_QUEUE)}`)).rows[0]
    ?.n,
);
const fenced = Number(
  (await db.query("SELECT coalesce(sum(n), 0)::int AS n FROM chaos_lost")).rows[0]?.n,
);
await db.end();

const seconds = ((Date.now() - started) / 1000).toFixed(1);
process.stdout.write(
  [
    `Chaos test of the queue: ${JOBS} jobs in ${seconds} s.`,
    `Replicas started ${counts.started}, killed (SIGKILL) ${counts.killed}, stopped (SIGTERM) ${counts.stopped}, exited with an error ${counts.crashed}.`,
    `Jobs handled again after a replica was killed, stopped or too slow: ${redelivered}.`,
    `Late commits refused by the fence (replicas stopped cleanly only): ${fenced}.`,
    `Lost: ${lost.length}. Applied twice: ${twice.length}. Left in the queue: ${left}. Dead-lettered: ${dead}.`,
    "",
  ].join("\n"),
);
const failed =
  lost.length > 0 ||
  twice.length > 0 ||
  left > 0 ||
  dead > 0 ||
  counts.crashed > 0 ||
  counts.killed === 0;
process.exitCode = failed ? 1 : 0;
