import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/*
 * scripts/check-postgres.sh with a stand-in for docker that answers each of its queries: what it
 * says, its exit status, and what it writes for the alerts of Prometheus, above all when a part of it
 * failed. The queries themselves run on a real PostgreSQL in scripts/smoke-compose.sh.
 */

const script = fileURLToPath(new URL("../../../scripts/check-postgres.sh", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "libredi-check-postgres-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
mkdirSync(bin);
const metrics = join(folder, "metrics");
const SERVER = `connections_used 12
connections_max 97
connections{state="idle"} 12
longest_transaction_seconds 3
longest_idle_in_transaction_seconds 0
xid_age 1200
replication_slots_inactive 0
deadlocks_total{database="libredi"} 0`;
writeFileSync(
  join(bin, "docker"),
  `#!/bin/sh
sql=$(cat)
printf '%s\\n' "$sql" >>"${folder}/sql"
answer() {
  [ "\${STUB_HANGS:-}" != "$1" ] || exec sleep 30
  [ "\${STUB_FAILS:-}" != "$1" ] || { echo "ERROR:  canceling statement due to statement timeout" >&2; exit 3; }
  printf '%s\\n' "$2"
}
case "$sql" in
  *pg_stat_activity*) answer server "$STUB_SERVER" ;;
  *pgmq.metrics_all*) answer queues "\${STUB_QUEUES:-}" ;;
  *api.transitions*) answer messages 'duplicate_interchanges_last_hour{environment="production"} 0' ;;
  *"SELECT 1;"*) answer ping 1 ;;
  *) echo "unexpected query" >&2; exit 9 ;;
esac
`,
);
chmodSync(join(bin, "docker"), 0o755);

beforeEach(() => {
  for (const path of [metrics, join(folder, "sql")]) rmSync(path, { recursive: true, force: true });
  mkdirSync(metrics);
});
const QUEUES =
  'queue_length{queue="messages"} 4\nqueue_length{queue="messages_dlq"} 0\nqueue_oldest_message_age_seconds{queue="messages"} 2';
function check(env: Record<string, string> = {}, args = ["--metrics", metrics]) {
  const result = spawnSync("sh", [script, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      HOME: folder,
      STUB_SERVER: SERVER,
      STUB_QUEUES: QUEUES,
      ...env,
    },
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}
const figures = () => readFileSync(join(metrics, "libredi_postgres.prom"), "utf8");
const CHECKED = /^libredi_postgres_check_timestamp_seconds \d{10}$/m;

describe("scripts/check-postgres.sh", () => {
  it("is quiet while all is well, and writes every figure with the time it read them", () => {
    expect(check()).toEqual({ status: 0, out: "", err: "" });
    expect(figures()).toMatch(CHECKED);
    expect(figures()).toMatch(/^libredi_postgres_up 1$/m);
    expect(figures()).toContain('libredi_postgres_queue_length{queue="messages"} 4');
    expect(figures()).toContain("# TYPE libredi_postgres_deadlocks_total counter");
    const verbose = check({}, ["--verbose"]);
    expect(verbose.out).toContain("12 connections of 97");
    expect(verbose.out).toContain("queue messages: 4 jobs");
  });

  it.each(["server", "queues", "messages"])(
    "does not say it read everything when the %s query fails",
    (query) => {
      const run = check({ STUB_FAILS: query });
      expect(run.status).toBe(2);
      expect(run.err).toContain("canceling statement due to statement timeout");
      expect(figures()).not.toMatch(CHECKED);
      // PostgreSQL answers: it is not down.
      expect(figures()).toMatch(/^libredi_postgres_up 1$/m);
    },
  );

  it("writes what it read, its time included, when a figure is past its threshold", () => {
    const run = check({
      STUB_SERVER: SERVER.replace("connections_used 12", "connections_used 90"),
      STUB_QUEUES: `${QUEUES.replace('_dlq"} 0', '_dlq"} 3').replace("} 2", "} 900")}`,
    });
    expect(run.status).toBe(1);
    expect(run.err.trim().split("\n")).toEqual([
      "check-postgres: WARNING: 90 connections of 97: past 80 %",
      "check-postgres: WARNING: 3 jobs in the dead-letter queue messages_dlq (docs/operations.md#the-dead-letter-queue)",
      "check-postgres: WARNING: the oldest job of messages has waited 900 s (docs/operations.md#a-queue-that-does-not-drain)",
    ]);
    expect(figures()).toMatch(CHECKED);
  });

  it("says that PostgreSQL is down, which the alert of its own takes up", () => {
    const run = check({ STUB_FAILS: "ping" });
    expect(run.status).toBe(2);
    expect(run.err).toContain("PostgreSQL does not answer: ERROR:");
    expect(figures()).toMatch(/^libredi_postgres_up 0$/m);
    expect(figures()).toMatch(CHECKED);
  });

  it("gives up on a query that does not come back, which PostgreSQL ends too", () => {
    const started = Date.now();
    const run = check({ STUB_HANGS: "queues", CHECK_POSTGRES_TIMEOUT: "1" });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(run.status).toBe(2);
    expect(run.err).toContain("cannot read the queues: no answer in 3 s");
    expect(figures()).not.toMatch(CHECKED);
    // Each query, and not the first one only: each runs in a session of its own.
    const sql = readFileSync(join(folder, "sql"), "utf8");
    expect(sql.match(/^SET statement_timeout = '1s';$/gm)).toHaveLength(4);
  });

  it("refuses a time limit that is not one, and a folder it cannot write in", () => {
    for (const limit of ["0", "soon", "-1"]) {
      const run = check({ CHECK_POSTGRES_TIMEOUT: limit });
      expect(run.status).toBe(2);
      expect(run.err).toContain("must be a number of seconds");
    }
    expect(check({}, ["--metrics", join(folder, "none")]).err).toContain("cannot write in");
    expect(existsSync(join(folder, "sql"))).toBe(false);
  });
});
