import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/*
 * scripts/check-stack.sh with a stand-in for docker: what it says, and its exit status, for a
 * healthy stack and for each kind of problem. The stand-in answers each question of the script from
 * STUB_* variables; the real stack is checked by hand (docs/operations.md).
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const script = join(root, "scripts/check-stack.sh");
const folder = mkdtempSync(join(tmpdir(), "libredi-check-stack-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
mkdirSync(bin);
const metrics = join(folder, "metrics");
mkdirSync(metrics);

writeFileSync(
  join(bin, "docker"),
  `#!/bin/sh
case "$*" in
  "compose config --services") printf '%s\\n' $STUB_SERVICES ;;
  "compose ps --all --format"*) [ -z "\${STUB_PS_FAILS:-}" ] || exit 1; printf '%s\\n' "$STUB_PS" ;;
  *"pg_isready"*) [ -z "\${STUB_HANG:-}" ] || sleep 5; [ -z "\${STUB_DB_DOWN:-}" ] ;;
  *"libredi_migrations.applied"*) echo "\${STUB_MIGRATION:-0017}" ;;
  *"api.environments"*) printf '%s\\n' "$STUB_MESSAGES" ;;
  *"worker.schedules"*) printf '%s' "\${STUB_LATE:-}" ;;
  *"api.tokens"*) [ -z "\${STUB_NO_TOKENS:-}" ] || exit 1; printf '%s\\n' "\${STUB_TOKENS:-admins 1 3}" ;;
  # The queues: the query comes on the input (\\gexec), not as --command.
  *"psql"*) grep -q 'pgmq.meta' && printf '%s\\n' "$STUB_QUEUES" ;;
  *"amtool alert query"*) printf '%s\\n' "Alertname Starts At Summary" "\${STUB_FIRING:-}" ;;
  *) echo "unexpected: docker $*" >&2; exit 9 ;;
esac
`,
);
chmodSync(join(bin, "docker"), 0o755);

const HEALTHY: Record<string, string> = {
  STUB_SERVICES: "postgres migrate api worker",
  STUB_PS: [
    "postgres|running|healthy|0",
    "migrate|exited||0",
    "api|running|healthy|0",
    "worker|running|healthy|0",
    "worker|running|healthy|0",
  ].join("\n"),
  // queue, jobs, jobs ready, age of the oldest ready job
  STUB_QUEUES: "messages 0 0 0\nmessages_dlq 0 0 0\nworker_events 2 2 3",
  STUB_MESSAGES: "production 0 0\ntest 0 0",
};

function check(args: string[], env: Record<string, string> = {}) {
  const now = Math.floor(Date.now() / 1000);
  writeFileSync(
    join(metrics, "libredi_backup.prom"),
    `# TYPE libredi_backup_last_success_timestamp_seconds gauge\nlibredi_backup_last_success_timestamp_seconds ${env["BACKUP_AT"] ?? now - 3600}\n`,
  );
  writeFileSync(
    join(metrics, "libredi_backup_verify.prom"),
    `libredi_backup_last_verified_timestamp_seconds ${now - 86400}\nlibredi_backup_last_verified_created_timestamp_seconds ${env["CHECKED_MADE"] ?? now - 2 * 86400}\n`,
  );
  const result = spawnSync("sh", [script, "--metrics", metrics, ...args], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, HOME: folder, ...HEALTHY, ...env },
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}

// A test here runs the script up to four times, a second or more each on a GitHub runner: the
// default limit of 5 s is under what the longest ones take.
describe("scripts/check-stack.sh", { timeout: 30_000 }, () => {
  it("says that nothing needs a person on a healthy stack, and prints nothing with --quiet", () => {
    const run = check([]);
    expect(run.err).toBe("");
    expect(run.out).toContain("ok       worker: 2 running, healthy");
    expect(run.out).toContain("ok       migrate: the migrations ran");
    expect(run.out).toContain("ok       every queue is drained");
    expect(run.out).toContain("note     no compose.monitoring.yaml");
    expect(run.out).toContain("ok       no api token ends within 30 days");
    expect(run.out).toContain("ok       the last backup is 1 h 0 min old");
    expect(run.out).toMatch(/OK: nothing needs a person\n$/);
    expect(run.status).toBe(0);

    const quiet = check(["--quiet"]);
    expect(quiet).toMatchObject({ status: 0, out: "" });
  });

  it("names each problem, and exits 1", () => {
    const run = check(["--quiet"], {
      STUB_PS: [
        "postgres|running|healthy|0",
        "migrate|exited||1",
        "api|running|unhealthy|0",
        "worker|running|healthy|0",
        "worker|restarting||1",
      ].join("\n"),
      // worker_events: five jobs, none ready (they wait for their retry): not a problem.
      STUB_QUEUES: "messages 40 40 1200\nmessages_dlq 3 3 50000\nworker_events 5 0 0",
      STUB_MESSAGES: "production 2 1\ntest 0 0",
      STUB_LATE: "alerts-production 900\n",
      BACKUP_AT: String(Math.floor(Date.now() / 1000) - 3 * 86400),
    });
    expect(run.status).toBe(1);
    const lines = run.out.trimEnd().split("\n");
    expect(lines).toEqual([
      "  PROBLEM  migrate: exited (exit 1): docker compose logs migrate",
      "  PROBLEM  api: 1 of 1 replicas not healthy (running, unhealthy): docker compose logs api",
      "  PROBLEM  worker: 1 of 2 replicas not healthy (restarting): docker compose logs worker",
      "  PROBLEM  messages: 40 jobs ready, the oldest waiting for 20 min: is its consumer running?",
      "  PROBLEM  messages_dlq: 3 dead letters wait for a person (docs/operations.md#the-dead-letter-queue)",
      "  PROBLEM  production: 2 failed messages wait for a person (the console, Messages, failed)",
      "  PROBLEM  production: 1 messages stuck in a step for more than an hour",
      "  PROBLEM  schedule alerts-production is 15 min late: is a worker running? docker compose logs worker",
      "  PROBLEM  the last backup is 3 d 0 h old (docs/backup.md)",
      "9 problems need a person",
    ]);
  });

  it("names the api tokens that end soon, and tells Prometheus when the first one does", () => {
    const write = join(folder, "written");
    mkdirSync(write);
    const figures = () => readFileSync(join(write, "libredi_stack.prom"), "utf8");
    const args = ["--write-metrics", write];
    const ending = check(args, {
      STUB_TOKENS:
        "admins 2 5\ntoken -172800 operator ERP of the warehouse\ntoken 300000 admin first admin (install.sh)\ntoken 1900800 viewer dashboard",
    });
    expect(ending.out).toContain(
      '  PROBLEM  the operator token "ERP of the warehouse" ended 2 d 0 h ago: what uses it is refused. Make another, or revoke it if nothing does (docs/operations.md#api-tokens)\n' +
        '  PROBLEM  the admin token "first admin (install.sh)" ends in 3 d 11 h: rotate it before, or revoke it if nothing uses it (docs/operations.md#api-tokens)\n' +
        '  note     the viewer token "dashboard" ends in 22 d 0 h: rotate it before (docs/operations.md#api-tokens)\n',
    );
    expect(ending.out).toContain("2 problems need a person");
    const end = /^libredi_stack_token_end_timestamp_seconds (\d+)$/m.exec(figures())?.[1];
    expect(Math.abs(Number(end) - (Date.now() / 1000 - 172_800))).toBeLessThan(60);

    // None: no figure either, and a new installation, which has no token yet, is fine.
    expect(check(args).status).toBe(0);
    expect(figures()).not.toContain("libredi_stack_token_end_timestamp_seconds");
    expect(check(["--quiet"], { STUB_TOKENS: "admins 0 0" })).toMatchObject({ status: 0, out: "" });
    expect(check(["--quiet"], { STUB_TOKENS: "admins 0 2" }).out).toContain(
      "PROBLEM  no admin token is left: nobody can make a token, nor rotate one",
    );
    expect(check(["--quiet"], { STUB_NO_TOKENS: "1" }).out).toContain(
      "PROBLEM  cannot read the api tokens",
    );
  });

  it("says when a service is not started, and when PostgreSQL does not answer", () => {
    const run = check(["--quiet"], {
      STUB_PS: "postgres|exited||1\nmigrate|exited||0\napi|running|healthy|0",
      STUB_DB_DOWN: "1",
    });
    expect(run.status).toBe(1);
    expect(run.out).toContain(
      "PROBLEM  postgres: 1 of 1 replicas not healthy (exited): docker compose logs postgres",
    );
    expect(run.out).toContain("PROBLEM  worker: not started: docker compose up --detach --wait");
    expect(run.out).toContain(
      "PROBLEM  PostgreSQL does not answer within 20 s: docker compose logs postgres",
    );
    expect(run.out).not.toContain("queue");
  });

  it("reads the alerts that fire from Alertmanager, without the watchdog", () => {
    mkdirSync(join(folder, "config", "alertmanager"), { recursive: true });
    writeFileSync(
      join(folder, "config", "alertmanager", "alertmanager.yml"),
      "receivers:\n  - name: operator\n    email_configs:\n      - to: ops@relay.invalid\n  - name: heartbeat\n    webhook_configs:\n      - url_file: /etc/alertmanager/heartbeat-url\n",
    );
    const run = check(["--quiet"], {
      STUB_SERVICES: "postgres migrate api worker alertmanager",
      STUB_PS: `${HEALTHY["STUB_PS"]}\nalertmanager|running|healthy|0`,
      LIBREDI_CONFIG_PATH: join(folder, "config"),
      STUB_FIRING:
        "LibrediWatchdog 2026-12-12 01:00:00 UTC Prometheus works\nLibrediBackupMissing 2026-12-12 02:00:00 UTC No backup",
    });
    expect(run.out).toContain("PROBLEM  alert LibrediBackupMissing fires since 2026-12-12");
    expect(run.out).not.toContain("LibrediWatchdog");
    expect(run.status).toBe(1);
  });

  it("says when the watchdog, which always fires, is missing, and not that no alert fires", () => {
    const env = {
      STUB_SERVICES: "postgres migrate api worker alertmanager",
      STUB_PS: `${HEALTHY["STUB_PS"]}\nalertmanager|running|healthy|0`,
      LIBREDI_CONFIG_PATH: join(folder, "config"),
    };
    const silent = check([], env);
    expect(silent.status).toBe(1);
    expect(silent.out).toMatch(/PROBLEM {2}the watchdog, which always fires, is not there/);
    expect(silent.out).not.toContain("no alert fires");
    const alive = check([], {
      ...env,
      STUB_FIRING: "LibrediWatchdog 2026-12-12 01:00:00 UTC Prometheus works",
    });
    expect(alive.out).toContain("ok       no alert fires");
    expect(alive.status).toBe(0);
  });

  it("checks a service started with a profile that .env does not name", () => {
    const gateway = (state: string) => ({ STUB_PS: `${HEALTHY["STUB_PS"]}\n${state}` });
    const well = check([], gateway("sftp-gateway|running|healthy|0"));
    expect(well.out).toContain(
      "note     sftp-gateway was started with the profile sftp, which .env does not name",
    );
    expect(well.out).toContain("ok       sftp-gateway: 1 running, healthy");
    expect(well.status).toBe(0);
    const stopped = check(["--quiet"], gateway("sftp-gateway|exited||0"));
    expect(stopped.status).toBe(1);
    expect(stopped.out).toContain(
      "PROBLEM  sftp-gateway: 1 of 1 replicas not healthy (exited): docker compose logs sftp-gateway",
    );
    // A container of a service that the stack no longer has is said, and not waited for.
    const old = check([], gateway("old-service|exited||0"));
    expect(old.out).toContain("note     old-service has a container and is not in the stack");
    expect(old.status).toBe(0);
  });

  it("says when the receivers of Alertmanager are still those of the example", () => {
    mkdirSync(join(folder, "config", "alertmanager"), { recursive: true });
    writeFileSync(
      join(folder, "config", "alertmanager", "alertmanager.yml"),
      // As infra/observability/alertmanager/alertmanager.example.yml ships it.
      [
        "global:",
        "  smtp_smarthost: smtp.example.com:587",
        "receivers:",
        "  - name: operator",
        "    email_configs:",
        "      - to: ops@example.com",
        "  - name: heartbeat",
        "    # webhook_configs:",
        "    #   - url_file: /etc/alertmanager/heartbeat-url",
        "inhibit_rules: []",
        "",
      ].join("\n"),
    );
    const run = check(["--quiet"], {
      STUB_SERVICES: "postgres migrate api worker alertmanager",
      STUB_PS: `${HEALTHY["STUB_PS"]}\nalertmanager|running|healthy|0`,
      LIBREDI_CONFIG_PATH: join(folder, "config"),
    });
    expect(run.out).toContain("still sends to example.com");
    expect(run.out).toMatch(/the heartbeat receiver of .*alertmanager\.yml is empty/);
    expect(run.status).toBe(1);
  });

  it("writes which services run, for the alerts on those that Prometheus does not ask", () => {
    const written = join(folder, "written");
    mkdirSync(written, { recursive: true });
    const figures = () => readFileSync(join(written, "libredi_stack.prom"), "utf8");
    const services = "postgres migrate api worker web proxy";
    const states = `${HEALTHY["STUB_PS"]}\nweb|running|healthy|0\nproxy|exited||0\nsftp-gateway|running|unhealthy|0`;
    const run = check(["--quiet", "--write-metrics", written], {
      STUB_SERVICES: services,
      STUB_PS: states,
    });
    expect(run.status).toBe(1);
    expect(figures()).toMatch(/^libredi_stack_service_up\{service="web"\} 1$/m);
    expect(figures()).toMatch(/^libredi_stack_service_up\{service="proxy"\} 0$/m);
    expect(figures()).toMatch(/^libredi_stack_service_up\{service="sftp-gateway"\} 0$/m);
    expect(figures()).not.toContain("migrate");
    expect(figures()).toMatch(/^libredi_stack_check_timestamp_seconds \d{10}$/m);
    // Docker does not answer: nothing was looked at, so no service is said to be down, and the time
    // of the last look grows old.
    const before = figures();
    const blind = check(["--quiet", "--write-metrics", written], { STUB_PS_FAILS: "1" });
    expect(blind.status).toBe(1);
    expect(blind.out.trimEnd().split("\n")).toEqual([
      "  PROBLEM  Docker does not list the containers, or not within 20 s: the services are not checked",
      "1 problems need a person",
    ]);
    const none = check(["--quiet", "--write-metrics", written], { STUB_SERVICES: "", STUB_PS: "" });
    expect(none.out).toContain("PROBLEM  Compose names no service in");
    expect(figures()).toBe(before);
    expect(check(["--write-metrics", join(folder, "none")]).status).toBe(2);
  });

  it("says when the backup that is checked every week is always the same one", () => {
    const made = String(Math.floor(Date.now() / 1000) - 180 * 86400);
    const run = check(["--quiet"], { CHECKED_MADE: made });
    expect(run.status).toBe(1);
    expect(run.out).toMatch(
      /PROBLEM {2}the last backup that was checked was made 180 d 0 h ago: do newer ones still arrive/,
    );
  });

  it("says when no backup is known", () => {
    const run = spawnSync("sh", [script, "--quiet", "--metrics", join(folder, "bin")], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, HOME: folder, ...HEALTHY },
    });
    expect(run.stdout).toContain("PROBLEM  no backup is known");
    expect(run.status).toBe(1);
  });

  it("checks only the services it is given, and never reads a time in exponent form", () => {
    const run = check(["--quiet", "--services", "postgres migrate api"], {
      STUB_PS: "postgres|running|healthy|0\nmigrate|exited||0\napi|running|healthy|0",
      BACKUP_AT: "1.7e+09",
    });
    // The worker is not checked; a backup time written as 1.7e+09 is not one.
    expect(run.out).not.toContain("worker");
    expect(run.out).toContain("PROBLEM  no backup is known");
    expect(run.status).toBe(1);
  });

  it("gives up on a database that does not answer in time, instead of hanging", () => {
    const run = check(["--quiet"], { STUB_HANG: "1", CHECK_STACK_TIMEOUT: "1" });
    expect(run.out).toContain("PROBLEM  PostgreSQL does not answer within 1 s");
    expect(run.status).toBe(1);
  });

  it("refuses an unknown option", () => {
    expect(check(["--nope"]).status).toBe(2);
  });
});
