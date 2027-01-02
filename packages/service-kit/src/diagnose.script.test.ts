import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * scripts/diagnose.sh in a folder laid out as an installation, with stand-ins for docker, curl,
 * ssh-keyscan, ssh-keygen and timedatectl, and for the check scripts it runs: what it says of a
 * healthy installation, and of each thing that can be wrong with one. The stand-ins answer from
 * files of the folder `world` and from STUB_* variables; the real stack is diagnosed by
 * scripts/smoke-compose.sh.
 */

// A test runs the script several times, and each run starts a hundred small programs.
vi.setConfig({ testTimeout: 60_000 });

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const folder = mkdtempSync(join(tmpdir(), "libredi-diagnose-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
mkdirSync(bin);
const install = join(folder, "libredi");
const world = join(folder, "world");
const OWNER_PASSWORD = "e".repeat(32);
const PASSWORDS = { api: "a".repeat(32), worker: "b".repeat(32), connectors: "c".repeat(32) };
// The operator chooses this one: Compose writes its $ twice, and quotes it in its own way.
const SFTPGO_PASSWORD = `it's "$5": \\ok`;

function stub(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}`);
  chmodSync(join(bin, name), 0o755);
}
stub(
  "docker",
  `echo "$*" >>"$WORLD/argv"
case "$*" in
  "version "*) [ -z "\${STUB_DOCKER_DOWN:-}" ] || { echo "permission denied while trying to connect" >&2; exit 1; }; echo 28.5.1 ;;
  *"$STUB_HANG"*) [ -z "$STUB_HANG" ] || exec sleep 30 ;;
esac
case "$*" in
  "compose config") [ -z "\${STUB_BAD_ENV:-}" ] || { echo "$STUB_BAD_ENV" >&2; exit 1; }; cat "$WORLD/stack.yaml" ;;
  "compose config --hash *") [ -z "\${STUB_NO_HASHES:-}" ] || exit 1; cat "$WORLD/hashes" ;;
  "compose ps --all --quiet") [ -z "\${STUB_PS_FAILS:-}" ] || exit 1; cut -d'|' -f2 "$WORLD/containers" ;;
  "inspect --format {{range .Config.Env}}"*) cat "$WORLD/env.\${*##* }" 2>/dev/null ;;
  "compose port proxy 80") echo 127.0.0.1:18080 ;;
  "compose port proxy-tls 443") echo 0.0.0.0:443 ;;
  "compose port sftp-gateway 2022") echo "[::]:2022" ;;
  "inspect --format {{.State.StartedAt}} "*) echo "\${STUB_STARTED:-2035-01-01T00:00:00.123456789Z}" ;;
  "logs --since "*) [ -z "\${STUB_LOGS_FAIL:-}" ] || exit 1; printf '%s\\n' '{"level":"info","msg":"polling"}' "\${STUB_LOGS:-}" ;;
  "inspect "*) cat "$WORLD/containers" ;;
  "image inspect "*) echo "\${STUB_IMAGE_ID-sha256:1}" ;;
  *" pg_isready "*) [ -z "\${STUB_DB_DOWN:-}" ] ;;
  *" date +%s") case "$*" in *connectors*) echo "exec: date: not found" >&2; exit 127 ;; *) echo $(($(date +%s) + \${STUB_SKEW:-0})) ;; esac ;;
  "compose config --images connectors") echo "ghcr.io/imapanda/libredi-postgres:1.2.3"; echo "ghcr.io/imapanda/libredi-connectors:1.2.3" ;;
  "run --rm --network none --pull never ghcr.io/imapanda/libredi-connectors:1.2.3 check-config")
    [ -n "\${STUB_OLD_CONNECTORS:-}" ] || { echo "CONNECTORS_CONFIG names no configuration to check"; exit 2; } ;;
  "compose run --rm --no-deps --pull never --no-TTY connectors check-config") cat "$WORLD/check-config"; echo asked >>"$WORLD/asked" ;;
  *"/connectors check-endpoints") cat "$WORLD/endpoints"; exit "\${STUB_ENDPOINTS_EXIT:-0}" ;;
  *"--host=postgres --username="*)
    role=\${*#*--username=}; role=\${role%% *}
    [ "$(sed -n "s/^$role //p" "$WORLD/passwords")" = "$PGPASSWORD" ] || {
      echo "psql: error: connection to server at \\"postgres\\" failed: FATAL:  password authentication failed for user \\"$role\\"" >&2
      exit 2
    }
    case "\${STUB_NOT_MEMBER:-}" in "$role") echo f ;; *) echo t ;; esac ;;
  *" psql "*)
    case "$(cat)" in
      *pg_database_size*) cat "$WORLD/databases" ;;
      *libredi_migrations.applied*) cat "$WORLD/applied" ;;
      *jsonb_array_elements*) [ -z "\${STUB_NO_SETTINGS:-}" ] || exit 1; cat "$WORLD/channels" ;;
      *api.alert_settings*) cut -d'|' -f1 "$WORLD/channels" | sort -u ;;
      *) echo "unexpected query" >&2; exit 9 ;;
    esac ;;
  "version "*) ;;
  *) echo "unexpected: docker $*" >&2; exit 9 ;;
esac
`,
);
stub(
  "curl",
  `for url; do :; done
case "$url" in
  https://*)
    printf '* Server certificate:\\n*  subject: CN=edi.pilot.invalid\\n*  start date: %s\\n*  expire date: %s\\n' "$STUB_STARTS" "$STUB_ENDS" >&2
    [ -z "\${STUB_TLS_ERROR:-}" ] || { echo "curl: (60) $STUB_TLS_ERROR" >&2; exit 60; } ;;
  *"\${STUB_BROKEN:-nothing}") printf 503 ;;
  *) printf 200 ;;
esac
`,
);
stub("ssh-keyscan", `[ -n "\${STUB_NO_SFTP:-}" ] || echo "$2 ssh-ed25519 AAAA"`);
stub(
  "ssh-keygen",
  `grep -q . && echo "256 SHA256:\${STUB_HOST_KEY:-PinnedByThePartners} 127.0.0.1 (ED25519)"`,
);
stub("timedatectl", `echo "\${STUB_NTP-yes}"`);

const SERVICES: Record<string, string[]> = {
  api: ["db", "edge"],
  connectors: ["db", "egress"],
  migrate: ["db"],
  postgres: ["db"],
  proxy: ["edge"],
  "proxy-tls": ["edge"],
  "sftp-gateway": ["db", "edge"],
  translator: ["work"],
  worker: ["db", "work"],
};
const image = (service: string, version = "1.2.3") =>
  service === "sftp-gateway"
    ? "drakkan/sftpgo:v2"
    : `ghcr.io/imapanda/libredi-${service}:${version}`;

/** The stack as `docker compose config` writes it. */
function stackYaml(): string {
  const environment: Record<string, string[]> = {
    migrate: [`LIBREDI_DATABASE_URL: postgres://libredi:${OWNER_PASSWORD}@postgres:5432/libredi`],
    proxy: ["LIBREDI_HOSTS: edi.pilot.invalid localhost"],
    "proxy-tls": ["LIBREDI_DOMAIN: edi.pilot.invalid"],
    "sftp-gateway": [
      "SFTPGO_DATA_PROVIDER__NAME: sftpgo",
      `SFTPGO_DATA_PROVIDER__PASSWORD: '${SFTPGO_PASSWORD.replaceAll("$", "$$$$").replaceAll("'", "''")}'`,
      "SFTPGO_DATA_PROVIDER__USERNAME: sftpgo",
    ],
  };
  for (const [service, password] of Object.entries(PASSWORDS)) {
    environment[service] = [
      `LIBREDI_DATABASE_URL: postgres://libredi_${service}_login:${password}@postgres:5432/libredi`,
    ];
  }
  const services = Object.entries(SERVICES).flatMap(([service, networks]) => [
    `  ${service}:`,
    "    cap_drop:",
    "      - ALL",
    ...(environment[service] === undefined
      ? []
      : ["    environment:", ...environment[service].map((line) => `      ${line}`)]),
    `    image: ${image(service)}`,
    "    networks:",
    ...networks.map((network) => `      ${network}: null`),
    "    restart: unless-stopped",
  ]);
  const networks = ["db", "edge", "egress", "work"].flatMap((network) => [
    `  ${network}:`,
    `    name: libredi_${network}`,
  ]);
  return ["name: libredi", "services:", ...services, "networks:", ...networks, ""].join("\n");
}

interface Container {
  service: string;
  state: string;
  image: string;
  imageId: string;
  hash: string;
  networks: string[];
  restarts: number;
  killed: boolean;
}
/** Writes the running containers, as `docker inspect` answers them, after a change of one. */
function containers(change: Record<string, Partial<Container>> = {}) {
  const lines = Object.entries(SERVICES).map(([service, networks]) => {
    const c: Container = {
      service,
      state: service === "migrate" ? "exited" : "running",
      image: image(service),
      imageId: "sha256:1",
      hash: `hash-of-${service}`,
      networks,
      restarts: 0,
      killed: false,
      ...change[service],
    };
    const named = c.networks.map((network) => `libredi_${network} `).join("");
    return `${service}|id-${service}|${c.state}|${c.image}|${c.imageId}|${c.hash}|${named}|${c.restarts}|${c.killed}`;
  });
  write("containers", lines);
}
const write = (name: string, lines: string[]) =>
  writeFileSync(join(world, name), lines.length === 0 ? "" : `${lines.join("\n")}\n`);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const MIGRATIONS = ["CREATE TABLE one ();\n", "CREATE TABLE two ();\n", "CREATE TABLE three ();\n"];
const ENDPOINTS = [
  "pass\ttest/erp\tfolder answers (list)\t",
  "pass\tproduction/ops-mail\tsmtp answers (dns, tcp, tls, authentication)\t",
  "pass\tintake/production\tthe api takes the connectors' token\t",
];

/** An installation with nothing wrong, which a test then changes. */
beforeEach(() => {
  for (const path of [install, world]) rmSync(path, { recursive: true, force: true });
  for (const path of [
    world,
    join(install, "scripts"),
    join(install, "packages/db/migrations"),
    join(install, "config/alerts"),
    join(install, "backups"),
  ]) {
    mkdirSync(path, { recursive: true });
  }
  copyFileSync(join(root, "scripts/diagnose.sh"), join(install, "scripts/diagnose.sh"));
  script(
    "check-stack.sh",
    "Services\n  ok       api: 1 running, healthy\nQueues\n  ok       every queue is drained, and no dead letter waits\nBackups\n  ok       the last backup is 3 h 0 min old\n\nOK: nothing needs a person",
  );
  script("check-postgres.sh", "");
  script(
    "check-storage.sh",
    "check-storage: the database volume is 12% full, 40960 MiB free\ncheck-storage: the archive volume is 12% full, 40960 MiB free",
  );
  writeFileSync(
    join(install, ".env"),
    "LIBREDI_VERSION=1.2.3\nLIBREDI_ARCHIVE_PATH=/srv/archive\n",
  );
  writeFileSync(
    join(install, ".libredi-install"),
    "version=v1.2.3\nfrom=release\nstate=complete\n",
  );
  writeFileSync(
    join(install, "config/sftp-host-keys"),
    "256 SHA256:PinnedByThePartners 127.0.0.1 (ED25519)\n",
  );
  MIGRATIONS.forEach((sql, i) => {
    writeFileSync(join(install, `packages/db/migrations/000${i + 1}_step.sql`), sql);
  });
  writeFileSync(join(world, "stack.yaml"), stackYaml());
  write(
    "hashes",
    Object.keys(SERVICES).map((service) => `${service} hash-of-${service}`),
  );
  write(
    "applied",
    MIGRATIONS.map((sql, i) => `${i + 1}|${sha256(sql)}`),
  );
  write("passwords", [
    ...Object.entries(PASSWORDS).map(([service, p]) => `libredi_${service}_login ${p}`),
    `libredi ${OWNER_PASSWORD}`,
    `sftpgo ${SFTPGO_PASSWORD}`,
  ]);
  write("databases", []);
  write("endpoints", ENDPOINTS);
  write("channels", ["production|ops-mail"]);
  containers();
});

/** A stand-in of a script that diagnose.sh runs: what it prints, its arguments kept. */
function script(name: string, output: string, status = 0) {
  const path = join(install, "scripts", name);
  writeFileSync(
    path,
    `#!/bin/sh\necho "$*" >"${world}/${name}.args"\ncat <<'EOF'\n${output}\nEOF\nexit ${status}\n`,
  );
  chmodSync(path, 0o755);
}

const DAY = 86_400_000;
const opensslDate = (at: number) => new Date(at).toUTCString().replace(/^\w+, /, "");
function diagnose(env: Record<string, string> = {}, args: string[] = []) {
  const result = spawnSync("sh", [join(install, "scripts/diagnose.sh"), ...args], {
    cwd: folder,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      HOME: folder,
      TMPDIR: folder,
      WORLD: world,
      STUB_HANG: "",
      STUB_STARTS: opensslDate(Date.now() - 30 * DAY),
      STUB_ENDS: opensslDate(Date.now() + 60 * DAY),
      ...env,
    },
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}
/** The lines of a check, without the padding of its level. */
const of = (out: string, check: string) =>
  out
    .split("\n")
    .map((line) => line.replace(/^(\w+) +/, "$1 "))
    .filter((line) => /^(pass|warn|fail) /.test(line) && line.slice(5).startsWith(`${check}: `));

describe("scripts/diagnose.sh", () => {
  it("passes every check of a healthy installation", () => {
    const run = diagnose();
    expect(run.err).toBe("");
    expect(run.out.split("\n")).toEqual([
      "pass  installation: v1.2.3, installed with install.sh",
      "pass  images: every container runs the image of Libredi 1.2.3",
      "pass  settings: every container runs with the settings of .env and the Compose files",
      "pass  networks: every container is on its networks, and on no other",
      "pass  services: api: 1 running, healthy",
      "pass  queues: every queue is drained, and no dead letter waits",
      "pass  backups: the last backup is 3 h 0 min old",
      "pass  postgresql: connections, transactions, transaction ids and WAL are within their bounds",
      "pass  storage: the database volume is 12% full, 40960 MiB free",
      "pass  storage: the archive volume is 12% full, 40960 MiB free",
      "pass  migrations: the 3 migrations of this version are applied",
      "pass  role api: libredi_api_login logs in to the database libredi",
      "pass  role worker: libredi_worker_login logs in to the database libredi",
      "pass  role connectors: libredi_connectors_login logs in to the database libredi",
      "pass  role owner: libredi logs in to the database libredi",
      "pass  role sftp-gateway: sftpgo logs in to the database sftpgo",
      "pass  clocks: 7 containers agree with this machine, whose clock is synchronised",
      "pass  proxy: http://127.0.0.1:18080 answers for the api (its database included), the MCP server and the console",
      expect.stringMatching(
        /^pass {2}https: https:\/\/edi\.pilot\.invalid answers with a trusted certificate, for (59|60) days more$/,
      ),
      "pass  sftp: the gateway answers with the host keys partners pin",
      "pass  endpoint intake/production: the api takes the connectors' token",
      "pass  endpoint production/ops-mail: smtp answers (dns, tcp, tls, authentication)",
      "pass  endpoint test/erp: folder answers (list)",
      "pass  alert channels: every channel of the alerts names an endpoint of the connectors",
      "",
      "0 failed, 0 warnings, 24 passed",
      "",
    ]);
    expect(run.status).toBe(0);
    expect(readFileSync(join(world, "check-storage.sh.args"), "utf8")).toBe(
      "--verbose --archive /srv/archive\n",
    );

    expect(diagnose({}, ["--quiet"])).toEqual({ status: 0, out: "", err: "" });
  });

  it("never puts a password on a command line, in its output, or in a file it leaves", () => {
    const run = diagnose({}, ["--json"]);
    const argv = readFileSync(join(world, "argv"), "utf8");
    expect(argv).toContain("--username=libredi_api_login");
    for (const password of [...Object.values(PASSWORDS), SFTPGO_PASSWORD, OWNER_PASSWORD]) {
      expect(run.out).not.toContain(password);
      expect(argv).not.toContain(password);
    }
    expect(spawnSync("find", [folder, "-name", "tmp.*"], { encoding: "utf8" }).stdout).toBe("");
  });

  it("writes one JSON document with --json, whatever the texts hold", () => {
    write("endpoints", ['fail\ttest/x\tquote " and \\ and \u001b[31mred‮\tnext "step"']);
    const run = diagnose({}, ["--json"]);
    const report = JSON.parse(run.out);
    expect(report).toMatchObject({
      schemaVersion: 1,
      version: "1.2.3",
      status: "fail",
      // The channel of the alerts names an endpoint that the connectors no longer have.
      counts: { fail: 2, warn: 0 },
    });
    expect(Number.isNaN(Date.parse(report.at))).toBe(false);
    expect(report.checks).toHaveLength(report.counts.pass + 2);
    expect(report.checks).toContainEqual({
      check: "endpoint test/x",
      status: "fail",
      message: 'quote " and \\ and [31mred',
      next: 'next "step"',
    });
    expect(report.checks[0]).toEqual({
      check: "installation",
      status: "pass",
      message: "v1.2.3, installed with install.sh",
      next: null,
    });
    expect(run.status).toBe(1);
  });

  it("ends with a status of 0 on warnings, and prints only them with --quiet", () => {
    const run = diagnose({ STUB_NTP: "no" }, ["--quiet"]);
    expect(run).toMatchObject({ status: 0, err: "" });
    expect(run.out).toBe(
      "warn  clocks: the clock of this machine is not synchronised -> sudo timedatectl set-ntp true, or your own NTP client\n0 failed, 1 warnings, 23 passed\n",
    );
  });

  it("hands over what check-stack.sh says, with what to do apart", () => {
    script(
      "check-stack.sh",
      [
        "Services",
        "  PROBLEM  api: 1 of 1 replicas not healthy (running, unhealthy): docker compose logs api",
        "Queues",
        "  PROBLEM  messages_dlq: 3 dead letters wait for a person (docs/operations.md#the-dead-letter-queue)",
        "Messages",
        "  PROBLEM  production: 2 failed messages wait for a person (the console, Messages, failed)",
        "  PROBLEM  production: 1 messages stuck in a step for more than an hour",
        "Alerts",
        "  note     no compose.monitoring.yaml: nothing tells you of an outage (docs/monitoring.md)",
        "4 problems need a person",
      ].join("\n"),
      1,
    );
    const run = diagnose({}, ["--backups", join(install, "backups")]);
    expect(of(run.out, "services")).toEqual([
      "fail services: api: 1 of 1 replicas not healthy (running, unhealthy) -> docker compose logs api",
    ]);
    expect(of(run.out, "queues")).toEqual([
      "fail queues: messages_dlq: 3 dead letters wait for a person -> docs/operations.md#the-dead-letter-queue",
    ]);
    // A message that failed is for a person; the installation works.
    expect(of(run.out, "messages")).toEqual([
      "warn messages: production: 2 failed messages wait for a person (the console, Messages, failed) -> docs/operations.md#a-failed-message-and-replay",
      "fail messages: production: 1 messages stuck in a step for more than an hour -> docs/operations.md#a-failed-message-and-replay",
    ]);
    expect(of(run.out, "alerts")).toEqual([
      "warn alerts: no compose.monitoring.yaml: nothing tells you of an outage -> docs/monitoring.md",
    ]);
    expect(run.status).toBe(1);
    expect(readFileSync(join(world, "check-stack.sh.args"), "utf8")).toBe(
      `--backups ${join(install, "backups")}\n`,
    );
  });

  it("says so when check-stack.sh stops on its way, whatever it said before", () => {
    script("check-stack.sh", "Services\n  ok       api: 1 running, healthy\nQueues", 1);
    const run = diagnose();
    expect(of(run.out, "services")).toEqual([
      "pass services: api: 1 running, healthy",
      "fail services: scripts/check-stack.sh did not end, and some parts are not checked: Queues -> scripts/check-stack.sh",
    ]);
  });

  it("says so when one of the scripts it runs breaks, instead of passing over it", () => {
    for (const name of ["check-stack.sh", "check-postgres.sh", "check-storage.sh"]) {
      script(name, "sh: out of memory", 137);
    }
    const run = diagnose();
    expect(of(run.out, "services")[0]).toMatch(/^fail services: .*out of memory/);
    expect(of(run.out, "postgresql")[0]).toMatch(/^fail postgresql: .*did not end \(137\)/);
    expect(of(run.out, "storage")[0]).toMatch(/^fail storage: .*did not end \(137\)/);
  });

  it("hands over the figures of PostgreSQL and of the volumes", () => {
    script(
      "check-postgres.sh",
      "check-postgres: WARNING: 190 connections of 197: past 80 %\ncheck-postgres: WARNING: 3 jobs in the dead-letter queue messages_dlq (docs/operations.md)",
      1,
    );
    script(
      "check-storage.sh",
      "check-storage: CRITICAL: the database volume is 97% full, 900 MiB free (alert at 90%)\ncheck-storage: WARNING: the archive volume is 85% full, 9000 MiB free (alert at 80%)",
      1,
    );
    const run = diagnose();
    // The queues are check-stack.sh's: said once.
    expect(of(run.out, "postgresql")).toEqual([
      "warn postgresql: 190 connections of 197: past 80 % -> docs/operations.md#postgresql",
    ]);
    expect(of(run.out, "storage").map((line) => line.slice(0, 40))).toEqual([
      "fail storage: the database volume is 97%",
      "warn storage: the archive volume is 85% ",
    ]);
  });

  it("says whether the database can go back in time, where that is on", () => {
    script("pitr-check.sh", "");
    expect(of(diagnose().out, "recovery")).toEqual([]);
    writeFileSync(
      join(install, ".env"),
      "LIBREDI_VERSION=1.2.3\nLIBREDI_ARCHIVE_PATH=/srv/archive\nCOMPOSE_FILE=compose.yaml:compose.pitr.yaml\n",
    );
    expect(of(diagnose().out, "recovery")[0]).toMatch(/^pass recovery: the log .* is archived/);
    script("pitr-check.sh", "pitr-check: WARNING: there is no base backup", 1);
    expect(of(diagnose().out, "recovery")).toEqual([
      "warn recovery: there is no base backup -> docs/point-in-time-recovery.md",
    ]);
    script("pitr-check.sh", "pitr-check: PostgreSQL does not archive its log", 2);
    expect(of(diagnose().out, "recovery")[0]).toMatch(
      /^fail recovery: PostgreSQL does not archive/,
    );
    script("pitr-check.sh", "pitr-check: the last check still runs: does it hang?", 2);
    expect(of(diagnose().out, "recovery")[0]).toMatch(/^warn recovery: the last check still runs/);
    script("pitr-check.sh", "sh: out of memory", 137);
    expect(of(diagnose().out, "recovery")[0]).toMatch(/^fail recovery: .*did not end \(137\)/);
    // Its database does not answer: said once, by the check of PostgreSQL.
    expect(of(diagnose({ STUB_DB_DOWN: "1" }).out, "recovery")).toEqual([]);
  });

  it("finds an installation that did not end, or whose images are another version's", () => {
    writeFileSync(join(install, ".libredi-install"), "version=v1.3.0\nstate=incomplete\n");
    expect(of(diagnose().out, "installation")[0]).toMatch(
      /^fail installation: the install or the upgrade to v1\.3\.0 did not end/,
    );
    writeFileSync(join(install, ".libredi-install"), "version=v1.3.0\nstate=complete\n");
    expect(of(diagnose().out, "installation")[0]).toMatch(
      /^fail installation: the files are those of v1\.3\.0, and \.env runs the images of 1\.2\.3/,
    );
    writeFileSync(join(install, ".libredi-install"), "version=images:1.2.3\nstate=complete\n");
    expect(of(diagnose().out, "installation")[0]).toMatch(/^pass/);
    rmSync(join(install, ".libredi-install"));
    expect(of(diagnose().out, "installation")[0]).toMatch(/^pass installation: a checkout/);
  });

  it("finds a container of another image, or of settings changed since", () => {
    containers({
      worker: { image: image("worker", "1.2.2") },
      api: { hash: "hash-of-before" },
    });
    const run = diagnose();
    expect(of(run.out, "images")).toEqual([
      "fail images: not the images of 1.2.3: worker (ghcr.io/imapanda/libredi-worker:1.2.2) -> docker compose up --detach --wait, after the checks of docs/upgrades.md when the version changed",
    ]);
    expect(of(run.out, "settings")).toEqual([
      "warn settings: the settings changed since these services started: api -> docker compose up --detach --wait",
    ]);
    // The check of the archive, which runs in a container of `migrate` with settings of its own.
    containers();
    appendFileSync(
      join(world, "containers"),
      `migrate|id-check|running|${image("migrate", "1.2.2")}|sha256:1|hash-of-its-own|libredi_other |0|false|True\n`,
    );
    const meanwhile = diagnose().out;
    expect(of(meanwhile, "settings")[0]).toMatch(/^pass settings/);
    expect(of(meanwhile, "images")[0]).toMatch(/^pass images/);
    expect(of(meanwhile, "networks")[0]).toMatch(/^pass networks/);
    containers();
    expect(of(diagnose({ STUB_IMAGE_ID: "sha256:2" }).out, "images")[0]).toMatch(
      /^warn images: an image pulled since is not the one that runs: api connectors/,
    );
  });

  it("finds a container off its networks, on one too many, or that keeps stopping", () => {
    containers({
      translator: { networks: ["work", "db"] },
      worker: { restarts: 7, killed: true },
    });
    const extra = diagnose();
    expect(of(extra.out, "networks")[0]).toMatch(
      /^warn networks: on a network that the Compose files do not give them: translator \(libredi_db\)/,
    );
    expect(of(extra.out, "restarts")[0]).toMatch(
      /^warn restarts: .*: worker \(7 restarts\) worker \(out of memory\)/,
    );
    containers({ worker: { networks: ["db"] } });
    expect(of(diagnose().out, "networks")[0]).toMatch(
      /^fail networks: not on the networks they need: worker \(libredi_work\)/,
    );
  });

  it("finds no container at all", () => {
    write("containers", []);
    const run = diagnose();
    expect(of(run.out, "images")).toEqual([
      "fail images: no container of this stack exists -> docker compose up --detach --wait",
    ]);
    expect(of(run.out, "endpoints")[0]).toMatch(
      /^fail endpoints: not checked: the connectors do not run/,
    );
    expect(run.status).toBe(1);
  });

  it("says what keeps the connectors from starting, as they say it", () => {
    const asked = () => existsSync(join(world, "asked"));
    containers({ connectors: { state: "restarting" } });
    write("check-config", [
      'endpoint "zanzibar": sftp.password: The secret was sealed to sealing key k1, which is not in LIBREDI_SEAL_PRIVATE_KEYS',
      "the intake token cannot be read",
      "The connectors would not start as they should: 2 to fix in /etc/libredi/connectors.json, or in the secrets it names.",
    ]);
    const refused = diagnose();
    expect(refused.status).toBe(1);
    expect(of(refused.out, "connectors")).toEqual([
      'fail connectors: they do not start: endpoint "zanzibar": sftp.password: The secret was sealed to sealing key k1, which is not in LIBREDI_SEAL_PRIVATE_KEYS -> docs/connectors.md#checking-a-configuration',
      "fail connectors: they do not start: the intake token cannot be read -> docs/connectors.md#checking-a-configuration",
    ]);
    expect(of(refused.out, "endpoints")[0]).toMatch(/^fail endpoints: not checked/);

    write("check-config", ["OK: the connectors would start, with 3 endpoints."]);
    const good = diagnose();
    expect(of(good.out, "connectors")).toEqual([]);
    expect(of(good.out, "endpoints")).toEqual([
      "fail endpoints: not checked: the connectors do not run, and their configuration is not why -> docker compose logs --tail 50 connectors",
    ]);

    // Connectors from before check-config take it for nothing, and would start: never with the stack.
    rmSync(join(world, "asked"));
    const old = diagnose({ STUB_OLD_CONNECTORS: "1" });
    expect(of(old.out, "endpoints")[0]).toMatch(/the connectors do not run -> docker compose logs/);
    expect(asked()).toBe(false);
    // Nor without the database: Compose would make the networks of a stack that is down.
    diagnose({ STUB_DB_DOWN: "1" });
    expect(asked()).toBe(false);
    containers();
    diagnose();
    expect(asked()).toBe(false);
  });

  it("compares the migrations of the database with the files of the version", () => {
    write("applied", [`1|${sha256(MIGRATIONS[0] as string)}`]);
    expect(of(diagnose().out, "migrations")[0]).toMatch(
      /^fail migrations: not applied: 0002 0003 -> docker compose up/,
    );
    write("applied", [...MIGRATIONS.map((sql, i) => `${i + 1}|${sha256(sql)}`), "4|ab", "5|cd"]);
    expect(of(diagnose().out, "migrations")[0]).toMatch(
      /^fail migrations: the database has migrations that this version does not know: 0004 0005/,
    );
    write(
      "applied",
      MIGRATIONS.map((sql, i) => `${i + 1}|${sha256(i === 1 ? "other" : sql)}`),
    );
    expect(of(diagnose().out, "migrations")[0]).toMatch(
      /^fail migrations: applied with another text than this version's: 0002/,
    );
    rmSync(join(install, "packages/db/migrations"), { recursive: true });
    expect(of(diagnose().out, "migrations")[0]).toMatch(/^fail migrations: the folder .* is empty/);
  });

  it("names the rotation that did not end, and the command that goes on with it", () => {
    mkdirSync(join(install, ".rotation/work.left"), { recursive: true });
    writeFileSync(join(install, ".rotation/lock"), "");
    writeFileSync(join(install, ".rotation/replicas"), "worker=5\n");
    expect(of(diagnose().out, "rotation")[0]).toMatch(
      /^warn rotation: files of a run that was killed, which can hold secrets: \.rotation\/work\.left -> /,
    );
    rmSync(join(install, ".rotation/work.left"), { recursive: true });
    expect(of(diagnose().out, "rotation")).toEqual([]);
    writeFileSync(join(install, ".rotation/service-secret"), "CONNECTORS_API_SECRET=x\n# whole\n");
    expect(of(diagnose().out, "rotation")[0]).toMatch(
      /^warn rotation: stopped before its end: service-secret -> run scripts\/rotate\.sh service-secret again/,
    );
    rmSync(join(install, ".rotation/service-secret"));
    writeFileSync(
      join(install, ".rotation/sftp-host-keys"),
      "COMMAND=sftp-host-keys --switch\nDOING=switch\n# whole\n",
    );
    expect(of(diagnose().out, "rotation")[0]).toContain(
      "run scripts/rotate.sh sftp-host-keys --switch again",
    );
    rmSync(join(install, ".rotation"), { recursive: true });
  });

  it("names the databases that a restore left behind, with their size", () => {
    write("databases", ["libredi_before_20270102031500|9 GB", "sftpgo_restoring|12 MB"]);
    const run = diagnose();
    expect(of(run.out, "databases set aside")[0]).toMatch(
      /^warn .*: libredi_before_20270102031500 \(9 GB\) sftpgo_restoring \(12 MB\) -> once the restored/,
    );
    expect(run.status).toBe(0);
  });

  it("logs in to the database with the role and the password of each service", () => {
    write("passwords", [`libredi_api_login ${PASSWORDS.api}`, "sftpgo another"]);
    const run = diagnose({ STUB_NOT_MEMBER: "libredi_api_login" });
    expect(of(run.out, "role api")[0]).toMatch(
      /^fail role api: libredi_api_login logs in, and is not/,
    );
    expect(of(run.out, "role worker")[0]).toMatch(
      /^fail role worker: libredi_worker_login cannot log in: .*password authentication failed.* -> docker compose up --detach --wait: migrate sets/,
    );
    expect(of(run.out, "role sftp-gateway")[0]).toMatch(/^fail .* SFTPGO_DB_PASSWORD/);
  });

  it("tries the password a service runs with, and the ones of .env that nothing sets again", () => {
    // .env changed, and the services not started again: they work, and the next start sets it.
    writeFileSync(
      join(world, "env.id-worker"),
      `PATH=/bin\nLIBREDI_DATABASE_URL=postgres://libredi_worker_login:before-the-change@postgres:5432/libredi\n`,
    );
    write("passwords", [
      `libredi_api_login ${PASSWORDS.api}`,
      "libredi_worker_login before-the-change",
      `libredi_connectors_login ${PASSWORDS.connectors}`,
      "libredi another-owner-password",
      `sftpgo ${SFTPGO_PASSWORD}`,
    ]);
    const run = diagnose();
    expect(of(run.out, "role worker")[0]).toMatch(/^pass/);
    expect(of(run.out, "role owner")[0]).toMatch(
      /^fail role owner: libredi cannot log in: .* -> set the same POSTGRES_PASSWORD in the database and in \.env before the next start/,
    );
    expect(run.out + run.err).not.toContain("before-the-change");
  });

  it("says what it could not check when the database does not answer", () => {
    const run = diagnose({ STUB_DB_DOWN: "1" });
    for (const check of ["migrations", "role api", "alert channels"]) {
      expect(of(run.out, check)).toEqual([]);
    }
    expect(of(run.out, "postgresql")).toEqual([
      "fail postgresql: PostgreSQL does not answer: the migrations, the roles of the services and the alert channels are not checked -> docker compose ps postgres; docker compose logs --tail 50 postgres (docs/operations.md#postgresql)",
    ]);
    expect(run.status).toBe(1);
  });

  it.each([
    ["compose ps", "images", /could not be listed within 1 s/],
    ["pg_isready", "postgresql", /PostgreSQL does not answer/],
    ["--host=postgres", "role api", /cannot log in/],
    ["date +%s", "clocks", /no container told its time/],
  ])("gives up on a call that hangs (%s), says so, and goes on", (hang, check, said) => {
    const started = Date.now();
    const run = diagnose({ STUB_HANG: hang, CHECK_STACK_TIMEOUT: "1" });
    expect(of(run.out, check)[0]).toMatch(said);
    expect(of(run.out, "installation")).toHaveLength(1);
    expect(run.out).toMatch(/\d+ failed, \d+ warnings, \d+ passed\n$/);
    expect(Date.now() - started).toBeLessThan(40_000);
  });

  it("does not take a list of containers that failed for a stack that does not exist", () => {
    const run = diagnose({ STUB_PS_FAILS: "1" });
    expect(of(run.out, "images")[0]).toMatch(/^fail images: the containers could not be listed/);
    expect(run.out).not.toContain("no container of this stack exists");
  });

  it("looks at every replica of a service", () => {
    containers();
    const lines = readFileSync(join(world, "containers"), "utf8").trimEnd().split("\n");
    const worker = lines.find((line) => line.startsWith("worker|")) as string;
    write("containers", [
      ...lines,
      worker.replace("id-worker", "id-worker-2").replace(":1.2.3", ":1.2.2"),
      worker.replace("id-worker", "id-worker-3").replace("libredi_work ", ""),
    ]);
    const run = diagnose();
    expect(of(run.out, "images")[0]).toMatch(
      /worker \(ghcr\.io\/imapanda\/libredi-worker:1\.2\.2\)/,
    );
    expect(of(run.out, "networks")[0]).toMatch(/they need: worker \(libredi_work\)/);
    expect(of(run.out, "clocks")[0]).toMatch(/9 containers agree/);
  });

  it("finds clocks apart, and says when it cannot know whether NTP runs", () => {
    expect(of(diagnose({ STUB_SKEW: "-90" }).out, "clocks")[0]).toMatch(
      /^fail clocks: clocks apart from this machine's: api \(-90 s\)/,
    );
    expect(of(diagnose({ STUB_NTP: "" }).out, "clocks")[0]).toMatch(/^warn clocks: .*not known/);
  });

  it("finds what the proxy does not route", () => {
    expect(of(diagnose({ STUB_BROKEN: "/api/readyz" }).out, "proxy")).toEqual([
      "fail proxy: on http://127.0.0.1:18080, not answered as they should: /api/readyz (503) -> docker compose ps, then docker compose logs --tail 50 proxy api mcp web",
    ]);
  });

  it("finds a certificate that is refused, or that was not renewed in its time", () => {
    const https = (env: Record<string, string>) => of(diagnose(env).out, "https")[0];
    expect(https({ STUB_TLS_ERROR: "SSL certificate problem: certificate has expired" })).toMatch(
      /^fail https: https:\/\/edi\.pilot\.invalid: \(60\) SSL certificate problem: certificate has expired/,
    );
    const at = (before: number, after: number) => ({
      STUB_STARTS: opensslDate(Date.now() - before * DAY),
      STUB_ENDS: opensslDate(Date.now() + after * DAY),
    });
    expect(https(at(70, 20))).toMatch(/^warn https: .* its renewal is late/);
    expect(https(at(85, 5))).toMatch(/^fail https: .* was not renewed/);
    // A certificate of six days is renewed in days, not in weeks.
    expect(https(at(3, 3))).toMatch(/^pass https/);
    expect(https({ STUB_ENDS: "someday" })).toMatch(/^warn https: .*cannot be read/);
  });

  it("finds an SFTP gateway whose host keys are not the ones partners pin", () => {
    const sftp = (env: Record<string, string> = {}) => of(diagnose(env).out, "sftp")[0];
    expect(sftp({ STUB_HOST_KEY: "MadeAgain" })).toMatch(
      /^fail sftp: the gateway does not present 1 of the host keys partners pin/,
    );
    expect(sftp({ STUB_NO_SFTP: "1" })).toMatch(/^fail sftp: .* does not answer on port 2022/);
    rmSync(join(install, "config/sftp-host-keys"));
    expect(sftp()).toMatch(
      /^warn sftp: .* not recorded.* -> ssh-keyscan -p 2022 ::1 2>\/dev\/null \| ssh-keygen -lf - >\.\/config\/sftp-host-keys/,
    );
  });

  it("says when the connectors run an older configuration, or gave up on an endpoint", () => {
    mkdirSync(join(install, "config/connectors"), { recursive: true });
    writeFileSync(join(install, "config/connectors/connectors.json"), "{}");
    expect(of(diagnose().out, "connectors")).toEqual([]);
    const old = diagnose({ STUB_STARTED: "2020-01-01T00:00:00.123456789Z" });
    expect(of(old.out, "connectors")).toEqual([
      "warn connectors: connectors.json was written after they started: they run with the one before -> docker compose restart connectors",
    ]);
    const stopped =
      '{"level":"error","msg":"polling stopped: fix it","err":"no","endpoint":"retail"}';
    const gone = diagnose({ STUB_LOGS: `${stopped}\n${stopped}` });
    expect(of(gone.out, "connectors")[0]).toMatch(
      /^fail connectors: these endpoints are not polled since an error that they do not try again: retail -> /,
    );
    expect(gone.status).toBe(1);
    expect(of(diagnose({ STUB_LOGS_FAIL: "1" }).out, "connectors")[0]).toMatch(
      /^warn connectors: their log since they started could not be read within 20 s/,
    );
  });

  it("does not pass what it could not compare", () => {
    const images = diagnose({ STUB_IMAGE_ID: "" });
    expect(of(images.out, "images")[0]).toMatch(
      /^warn images: the image that these services run is not/,
    );
    const settings = diagnose({ STUB_NO_HASHES: "1" });
    expect(of(settings.out, "settings")[0]).toMatch(
      /^fail settings: Compose did not say within 20 s/,
    );
    // The program broke after some lines: 2 without the line that the configuration has.
    write("endpoints", ["pass\ttest/first\tsftp answers\t"]);
    const broken = diagnose({ STUB_ENDPOINTS_EXIT: "2" });
    expect(of(broken.out, "endpoints")[0]).toMatch(/^fail endpoints: the test stopped on its way/);
    expect(of(broken.out, "alert channels")[0]).toMatch(/^warn alert channels: not checked/);
    write("endpoints", ["fail\tconfiguration\tarchiveDir is required\tfix it"]);
    const refused = diagnose({ STUB_ENDPOINTS_EXIT: "2" });
    expect(of(refused.out, "endpoints")).toEqual([]);
    expect(of(refused.out, "endpoint configuration")[0]).toMatch(/^fail/);
    write("endpoints", ENDPOINTS);
  });

  it("hands over what the connectors find of their endpoints", () => {
    write("endpoints", [
      "fail\ttest/acme\tThe server refused the credentials (authentication, AUTHENTICATION_FAILED)\tcheck the user",
      "warn\tproduction/ops-mail\tthe server's certificate expires in 9 days\task",
    ]);
    const run = diagnose({ STUB_ENDPOINTS_EXIT: "1" });
    expect(of(run.out, "endpoint test/acme")).toEqual([
      "fail endpoint test/acme: The server refused the credentials (authentication, AUTHENTICATION_FAILED) -> check the user",
    ]);
    expect(of(run.out, "endpoint production/ops-mail")[0]).toMatch(/^warn/);
    expect(of(run.out, "alert channels")[0]).toMatch(/^pass/);

    write("endpoints", []);
    expect(of(diagnose().out, "endpoints")[0]).toMatch(
      /^warn endpoints: .* no endpoint and no intake/,
    );
    // The connectors of an earlier version do not know the command: they log, and stop.
    write("endpoints", ['{"level":"error","msg":"cannot listen"}']);
    expect(of(diagnose({ STUB_ENDPOINTS_EXIT: "1" }).out, "endpoints")[0]).toMatch(
      /^fail endpoints: .*could not test their endpoints \(exit 1\)/,
    );
    // Stopped by its time limit: what it found stays, and what it did not is said.
    write("endpoints", ["pass\ttest/first\tsftp answers\t", "pass\ttest/cut sh"]);
    const late = diagnose({ STUB_ENDPOINTS_EXIT: "124" });
    expect(of(late.out, "endpoint test/first")[0]).toMatch(/^pass/);
    expect(of(late.out, "endpoints")[0]).toMatch(/^fail endpoints: stopped after 180 s/);
    write("endpoints", ENDPOINTS);
    const skipped = diagnose({}, ["--skip-endpoints"]);
    expect(of(skipped.out, "endpoints")[0]).toMatch(/^warn endpoints: not checked/);
    expect(skipped.out).not.toContain("endpoint test/erp");
  });

  it("finds alerts sent through an endpoint the connectors do not have", () => {
    write("channels", ["production|ops-mail", "test|ops-mail"]);
    expect(of(diagnose().out, "alert channels")[0]).toMatch(
      /^fail alert channels: .*: test\/ops-mail -> add them to connectors\.json/,
    );
    // Without settings saved through the api, those of the file count.
    write("channels", []);
    expect(of(diagnose().out, "alert channels")[0]).toMatch(/^warn alert channels: no channel/);
    writeFileSync(
      join(install, "config/alerts/alerts.json"),
      JSON.stringify({ environments: { production: { channels: [{ endpoint: "gone" }] } } }),
    );
    expect(of(diagnose().out, "alert channels")[0]).toMatch(
      /^fail alert channels: .*: production\/gone/,
    );
  });

  it("says that the alerts of the file are not checked, rather than that there is none", () => {
    write("channels", []);
    writeFileSync(join(install, "config/alerts/alerts.json"), "{ not json");
    expect(of(diagnose().out, "alert channels")[0]).toMatch(/alerts\.json is not valid JSON/);
    expect(of(diagnose({ STUB_NO_SETTINGS: "1" }).out, "alert channels")[0]).toMatch(/^warn/);
    // A machine without jq: the programs that the script needs, and no other.
    const few = join(folder, "few");
    mkdirSync(few);
    for (const tool of "sh awk sed grep date stat sort tail head cat cut tr mktemp rm timeout sha256sum id uname dirname basename sleep wc".split(
      " ",
    )) {
      symlinkSync(
        spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim(),
        join(few, tool),
      );
    }
    const run = diagnose({ PATH: `${bin}:${few}` });
    expect(run.err).toBe("");
    expect(of(run.out, "alert channels")[0]).toMatch(/^warn alert channels: .* it takes jq/);
  });

  it("never prints the value that Compose could not read", () => {
    const run = diagnose({
      STUB_BAD_ENV:
        'The "w0rd" variable is not set.\ninvalid interpolation format for services.worker.environment.PARTNER_PASSWORD.\nYou may need to escape any $ with another $.\npa$w0rd${',
    });
    expect(run.out).toMatch(
      /^fail {2}settings: Compose cannot read the stack of .*: invalid interpolation format for services\.worker\.environment\.PARTNER_PASSWORD/,
    );
    expect(run.out + run.err).not.toContain("w0rd");
    const other = diagnose({ STUB_BAD_ENV: "something else: w0rd" });
    expect(other.out).toContain("docker compose config --quiet says why");
    expect(other.out).not.toContain("w0rd");
  });

  it("shows a text as it is, without the characters that show nothing", () => {
    script(
      "check-stack.sh",
      "Services\n  ok       a\u200bb\u202ec\u2028d\u2066e\u061cf\ufeffg é\nOK: nothing needs a person",
    );
    expect(diagnose().out).toContain("pass  services: abcdefg é\n");
    writeFileSync(
      join(install, ".env"),
      `${readFileSync(join(install, ".env"), "utf8")}LIBREDI_VERSION=1.2\u202e.3"x\n`,
    );
    const { version } = JSON.parse(diagnose({}, ["--json"]).out) as { version: string };
    expect(version).toBe("1.2.3x");
  });

  it("writes JSON that a program reads even when a text is not UTF-8", () => {
    script("check-stack.sh", "Services\n  ok       Noël BYTES\nOK: nothing needs a person");
    const path = join(install, "scripts/check-stack.sh");
    const [before, after] = readFileSync(path, "latin1").split("BYTES") as [string, string];
    writeFileSync(path, `${before}\x9b31m \xe9 \xe2\x28${after}`, "latin1");
    const run = spawnSync("sh", [join(install, "scripts/diagnose.sh"), "--json"], {
      env: {
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        HOME: folder,
        TMPDIR: folder,
        WORLD: world,
        STUB_HANG: "",
      },
    });
    const text = new TextDecoder("utf-8", { fatal: true }).decode(run.stdout);
    expect(JSON.parse(text).checks).toContainEqual(
      expect.objectContaining({ check: "services", message: "Noël ?31m ? ?(" }),
    );
  });

  it("stops with one line when Docker or the settings cannot be read", () => {
    const down = diagnose({ STUB_DOCKER_DOWN: "1" });
    expect(down.out).toMatch(/^fail {2}docker: Docker does not answer: permission denied/);
    expect(down.out).toContain("1 failed, 0 warnings, 0 passed");
    expect(down.status).toBe(1);
    const settings = diagnose({ STUB_BAD_ENV: "required variable LIBREDI_UID is missing" }, [
      "--json",
    ]);
    expect(JSON.parse(settings.out)).toMatchObject({
      status: "fail",
      checks: [{ check: "settings", status: "fail", next: expect.stringContaining("init-env.sh") }],
    });
  });

  it("refuses a wrong option before anything runs, and explains itself with --help", () => {
    for (const args of [["--nope"], ["--backups"], ["--backups", "/nowhere"]]) {
      const run = diagnose({}, args);
      expect(run.status).toBe(2);
      expect(run.err).toMatch(/^diagnose: /);
      expect(run.out).toBe("");
    }
    expect(existsSync(join(world, "argv"))).toBe(false);
    const help = diagnose({}, ["--help"]);
    expect(help.status).toBe(0);
    expect(help.out).toContain("--skip-endpoints  do not connect");
    expect(help.out).not.toContain("set -eu");
  });
});
