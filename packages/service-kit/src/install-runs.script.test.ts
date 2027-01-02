// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are shell scripts, not templates
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/*
 * scripts/install.sh run for real in a folder, with stand-ins for docker, curl and uname, and a
 * checkout or a release made here: a second installation on a machine, an upgrade that is stopped
 * and taken up, and the way back to an older version. Its options and dry runs are in
 * install.script.test.ts; the real install, on a fresh machine, is scripts/test-install.sh.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const script = join(root, "scripts/install.sh");
const folder = mkdtempSync(join(tmpdir(), "libredi-install-runs-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
const release = join(folder, "release");
mkdirSync(bin);
mkdirSync(release);

function executable(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

// Records every call, with the version of .env that a `docker compose up` runs. cosign, in its
// container, finds every signature good: the digest it says is made from the image and its tag.
executable(
  "docker",
  `line="docker $*"
case "$*" in
  "compose up "*)
    line="$line [$(sed -n 's/^LIBREDI_VERSION=//p' .env)]"
    # Compose would take these before the ones of .env.
    line="$line\${LIBREDI_VERSION:-}\${LIBREDI_DIGEST_API:-}\${COMPOSE_FILE:-}\${COMPOSE_PROFILES:-}" ;;
esac
echo "$line" >>"$CALLS"
case "$*" in
  "run "*" verify ghcr.io/"*)
    digest=$(printf %s "\${*#* verify }" | sha256sum | cut -d ' ' -f 1)
    printf '[{"critical":{"image":{"docker-manifest-digest":"sha256:%s"}}}]\\n' "$digest" ;;
  "version --format {{.Server.Version}}") echo 29.1.3 ;;
  "compose version --short") echo 2.40.3 ;;
  "ps --all --filter label=com.docker.compose.project=\${STUB_PROJECT:-none} "*) echo "$STUB_PROJECT_DIR" ;;
  "volume ls "*) echo "$STUB_VOLUME"; exit "\${STUB_LIST_FAILS:-0}" ;;
  "ps --all "*) exit "\${STUB_LIST_FAILS:-0}" ;;
  *libredi_migrations.applied*) echo "\${STUB_MIGRATION-2}" ;;
  "compose up "*) [ -z "\${STUB_UP_FAILS:-}" ] || exit 1 ;;
  "compose config --images migrate") echo "postgres:18"
    # As Compose does: the environment wins over .env.
    was=$(sed -n 's/^LIBREDI_DIGEST_API=//p' .env)
    echo "ghcr.io/imapanda/libredi-api:$LIBREDI_VERSION\${LIBREDI_DIGEST_API-$was}" ;;
  "compose ps --quiet postgres") echo c0ffee ;;
  *"--entrypoint grep "*) exit "\${STUB_KNOWS_PLAN:-1}" ;;
  "run --rm --network none "*" check-config") [ -z "\${STUB_KNOWS_CONFIG:-}" ] || { echo "CONNECTORS_CONFIG names no configuration to check"; exit 2; } ;;
  "compose config --images connectors") echo "postgres:18"; echo "ghcr.io/imapanda/libredi-connectors:$LIBREDI_VERSION" ;;
  *" connectors check-config") echo "$COMPOSE_FILE" >"$CALLS.files"; cat "\${COMPOSE_FILE##*:}" >>"$CALLS.files"
    [ -z "\${STUB_COMPOSE_FAILS:-}" ] || { echo "network_mode: no such container" >&2; exit 1; }
    [ -z "\${STUB_CONFIG_SAYS:-}" ] || { printf '%s\\n' "$STUB_CONFIG_SAYS" "The connectors would not start as they should: 1 to fix"; exit 1; }
    echo "OK: the connectors would start, with 2 endpoints." ;;
  *"migrate.js --plan") echo "the database is at migration 21, 13 to apply"; exit "\${STUB_PLAN:-0}" ;;
  "compose config --quiet") [ -z "\${STUB_CONFIG_FAILS:-}" ] || { echo "undefined network edge" >&2; exit 1; } ;;
esac
exit 0`,
);
executable(
  "curl",
  `out=""; url=""
while [ "$#" -gt 0 ]; do
  case "$1" in --output) out=$2; shift ;; https://*) url=$1 ;; esac
  shift
done
case "$url" in */releases/download/*) cp "$RELEASE/\${url##*/}" "$out" ;; esac`,
);
executable("uname", `case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac`);

function write(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
}

/** The files of a version that knows the migrations up to `newest`, with scripts that say what ran. */
function files(path: string, newest: number, installer?: string): string {
  write(join(path, "compose.yaml"), `# knows ${newest}\nservices: {}\n`);
  write(join(path, "compose.images.yaml"), "services: {}\n");
  for (let n = 1; n <= newest; n += 1) {
    write(join(path, "packages/db/migrations", `${String(n).padStart(4, "0")}_step.sql`), "");
  }
  write(
    join(path, "scripts/init-env.sh"),
    `cd "$(dirname "$0")/.."\n[ -f .env ] || printf 'POSTGRES_PASSWORD=x\\nLIBREDI_ADMIN_TOKEN=\\n' >.env\n`,
  );
  write(
    join(path, "scripts/check-upgrade.sh"),
    'echo "check" >>"$CALLS"\nexit "${STUB_CHECK:-0}"\n',
  );
  write(
    join(path, "scripts/backup.sh"),
    'echo "backup $*" >>"$CALLS"\n[ -z "${STUB_BACKUP_FAILS:-}" ] || exit 1\nwhile [ $# -gt 0 ]; do [ "$1" != --out ] || mkdir -p "$2"; shift; done\n',
  );
  write(join(path, "scripts/upgrade-checks/senders.sql"), "");
  if (newest > 2) write(join(path, `scripts/upgrade-checks/from-${newest}.sql`), "");
  write(join(path, "scripts/verify-backup.sh"), 'echo "verify $*" >>"$CALLS"\n');
  if (installer !== undefined) write(join(path, "scripts/install.sh"), installer);
  return path;
}

/** Publishes those files as the release `version`. */
function publish(version: string, newest: number, installer?: string): void {
  const name = `libredi-${version}`;
  files(join(release, name), newest, installer);
  const made = spawnSync(
    "sh",
    ["-c", `tar -czf ${name}.tar.gz ${name} && sha256sum ${name}.tar.gz >SHA256SUMS`],
    { cwd: release, encoding: "utf8" },
  );
  if (made.status !== 0) throw new Error(made.stderr);
  write(join(release, "SHA256SUMS.sigstore.json"), "{}\n");
}

let n = 0;
let dir = "";
beforeEach(() => {
  n += 1;
  dir = join(folder, `installation-${n}`);
});

function install(
  args: string[],
  env: Record<string, string> = {},
  umask = "022",
  path: string = script,
) {
  const calls = join(folder, `calls-${n}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(calls, "");
  const result = spawnSync(
    "sh",
    ["-c", `umask ${umask} && exec sh "$@"`, "sh", path, "--dir", dir, ...args],
    {
      encoding: "utf8",
      cwd: folder,
      // The system's tools only: no cosign of the machine that runs the tests.
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: folder, CALLS: calls, RELEASE: release, ...env },
    },
  );
  return {
    status: result.status,
    out: result.stdout,
    err: result.stderr,
    calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
    // The Compose files that the question to the connectors was asked with, and the last of them.
    extra: existsSync(`${calls}.files`) ? readFileSync(`${calls}.files`, "utf8") : "",
  };
}
const setting = (name: string): string | undefined =>
  new RegExp(`^${name}=(.*)$`, "m").exec(readFileSync(join(dir, ".env"), "utf8"))?.[1];
const marker = () => readFileSync(join(dir, ".libredi-install"), "utf8");
/** The calls that stop, start, pull or back up something, without their options. */
const steps = (calls: string[]): string[] =>
  calls
    .filter((call) =>
      /^docker compose (stop|start|up|pull|create)|^(check|backup|verify)/.test(call),
    )
    .map((call) => call.replace(/^docker compose /, "").replace(/ --\S+( \d+)?/g, ""));

const checkout = files(join(folder, "checkout"), 2);
const fromCheckout = (tag: string): string[] => ["--source", checkout, "--images", tag];

describe("the environment of whoever runs it", () => {
  it("does not choose what the installation runs: .env does", () => {
    const exported = {
      LIBREDI_VERSION: "9.9.9",
      LIBREDI_DIGEST_API: `@sha256:${"0".repeat(64)}`,
      COMPOSE_FILE: "other.yaml",
      COMPOSE_PROFILES: "sftp",
    };
    const result = install(fromCheckout("edge"), exported);
    expect([result.status, result.err]).toEqual([0, ""]);
    const started = result.calls.filter((call) => call.startsWith("docker compose up "));
    expect(started.length).toBeGreaterThan(0);
    for (const call of started) expect(call).toMatch(/ \[edge\]$/);
    expect(setting("LIBREDI_DIGEST_API")).not.toBe(exported.LIBREDI_DIGEST_API);
  });
});

describe("a second installation on the same machine", () => {
  it("takes a project name of its own, which .env keeps", () => {
    const first = install([...fromCheckout("edge"), "--project", "libredi-test"]);
    expect([first.status, first.err]).toEqual([0, ""]);
    expect(setting("COMPOSE_PROJECT_NAME")).toBe("libredi-test");
    // Said again or not, the next runs keep it.
    expect(install(fromCheckout("edge")).status).toBe(0);
    expect(install([...fromCheckout("edge"), "--project", "libredi-test"]).status).toBe(0);
    expect(setting("COMPOSE_PROJECT_NAME")).toBe("libredi-test");
    // Another name would leave its volumes, and so its data, behind.
    const renamed = install([...fromCheckout("edge"), "--project", "other"]);
    expect(renamed.status).toBe(1);
    expect(renamed.err).toContain("is the project libredi-test, whose volumes hold its data");
    // Compose takes the one of the environment before the one of .env.
    const exported = install(fromCheckout("edge"), { COMPOSE_PROJECT_NAME: "other" });
    expect(exported.status).toBe(1);
    expect(exported.err).toContain("not other (--project, or COMPOSE_PROJECT_NAME");
  });

  it.each(["Libredi", "-x", "a b", "a;id", "x".repeat(64)])("refuses the name %j", (project) => {
    const result = install([...fromCheckout("edge"), "--project", project]);
    expect(result.status).toBe(1);
    expect(result.err).toContain("--project expects lower-case letters");
    expect(result.calls).toEqual([]);
  });

  it("refuses the name of an installation that is already there, from another folder", () => {
    // The first line is a container that another tool made, without a folder.
    const there = { STUB_PROJECT: "libredi", STUB_PROJECT_DIR: "\n/srv/libredi" };
    const refused = install(fromCheckout("edge"), there);
    expect(refused.status).toBe(1);
    expect(refused.err).toContain(
      "the project libredi already runs on this machine, from /srv/libredi",
    );
    expect(existsSync(dir)).toBe(false);
    expect(install([...fromCheckout("edge"), "--project", "libredi-test"], there).status).toBe(0);
  });

  it.each(["./", ".//", "x/../", "./x/.././"])(
    "knows its own folder, however it is written: %s",
    (before) => {
      // From the folder of the tests: the last --dir counts.
      const again = [...fromCheckout("edge"), "--dir", `${before}installation-${n}/.`];
      expect(install(again, { STUB_UP_FAILS: "1" }).status).toBe(1);
      const there = { STUB_PROJECT: "libredi", STUB_PROJECT_DIR: dir };
      const taken = install(again, there);
      expect([taken.status, taken.err]).toEqual([0, ""]);
      expect(marker()).toContain("state=complete\n");
    },
  );

  it("is taken up after a first run that stopped early, and never takes the other one over", () => {
    const production = { STUB_PROJECT: "libredi", STUB_PROJECT_DIR: "/srv/libredi" };
    const broken = files(join(folder, `checkout-broken-${n}`), 2);
    write(join(broken, "scripts/init-env.sh"), "echo 'no room left' >&2; exit 1\n");
    const test = ["--project", "libredi-test"];
    const stopped = install(["--source", broken, "--images", "edge", ...test], production);
    expect(stopped.status).toBe(1);
    expect(marker()).toContain("state=incomplete\nproject=libredi-test\n");
    // Without the option, it is still that project.
    const again = install(fromCheckout("edge"), production);
    expect([again.status, again.err]).toEqual([0, ""]);
    expect(setting("COMPOSE_PROJECT_NAME")).toBe("libredi-test");

    // The same, when the run that stopped had no name of its own and the other came since.
    dir = `${dir}-unnamed`;
    expect(install(["--source", broken, "--images", "edge"]).status).toBe(1);
    const taken = install(fromCheckout("edge"), production);
    expect(taken.status).toBe(1);
    expect(taken.err).toContain("already runs on this machine, from /srv/libredi");
    expect(steps(taken.calls)).toEqual([]);
  });

  it("does not go on when it cannot tell", () => {
    const blind = install(fromCheckout("edge"), { STUB_LIST_FAILS: "1" });
    expect(blind.status).toBe(1);
    expect(blind.err).toContain("cannot list the containers of this machine");
    expect(existsSync(dir)).toBe(false);
  });

  it("keeps the name that the environment of its first run gave", () => {
    expect(install(fromCheckout("edge"), { COMPOSE_PROJECT_NAME: "from-env" }).status).toBe(0);
    expect(setting("COMPOSE_PROJECT_NAME")).toBe("from-env");
  });

  it("takes its own containers for its own", () => {
    const result = install(fromCheckout("edge"), {
      STUB_PROJECT: "libredi",
      STUB_PROJECT_DIR: dir,
    });
    expect([result.status, result.err]).toEqual([0, ""]);
  });

  it("refuses a new .env for the database that an earlier installation left", () => {
    const left = { STUB_VOLUME: "libredi_postgres-data" };
    const refused = install(fromCheckout("edge"), left);
    expect(refused.status).toBe(1);
    expect(refused.err).toContain(
      "libredi_postgres-data holds the database of an earlier installation",
    );
    expect(existsSync(dir)).toBe(false);
    // With the .env kept from it, the passwords are the same: it is a recovery.
    write(join(dir, ".env"), "POSTGRES_PASSWORD=x\n", 0o600);
    const kept = install(fromCheckout("edge"), left);
    expect(kept.status).toBe(0);
    expect(kept.out).toContain("waits for the restore");
  });
});

describe("tls-extra.caddy, which the HTTPS proxy reads as anyone would", () => {
  it("is readable by all, even written under a strict umask", () => {
    const result = install([...fromCheckout("edge"), "--email", "ops@example.org"], {}, "077");
    expect([result.status, result.err]).toEqual([0, ""]);
    expect(readFileSync(join(dir, "tls-extra.caddy"), "utf8")).toContain("email ops@example.org");
    expect(statSync(join(dir, "tls-extra.caddy")).mode & 0o777).toBe(0o644);
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
  });

  it("is made so when it was kept from a lost machine, for its owner only", () => {
    write(join(dir, ".env"), "POSTGRES_PASSWORD=x\nLIBREDI_TLS_EXTRA=./tls-extra.caddy\n", 0o600);
    const written =
      "# Written by scripts/install.sh --email: the address...\nemail ops@example.org\n";
    write(join(dir, "tls-extra.caddy"), written, 0o600);
    const result = install(fromCheckout("edge"));
    expect([result.status, result.err]).toEqual([0, ""]);
    expect(statSync(join(dir, "tls-extra.caddy")).mode & 0o777).toBe(0o644);
  });

  it("stays closed when it is the operator's own, which may hold a secret, and says what to do", () => {
    write(join(dir, ".env"), "POSTGRES_PASSWORD=x\n", 0o600);
    write(join(dir, "tls-extra.caddy"), "acme_dns example a-token\n", 0o600);
    const result = install(fromCheckout("edge"));
    expect(result.status).toBe(0);
    expect(result.err).toContain("the HTTPS proxy cannot read");
    expect(statSync(join(dir, "tls-extra.caddy")).mode & 0o777).toBe(0o600);
  });
});

describe("an upgrade", () => {
  const upgrade = [...fromCheckout("sha-2222222"), "--upgrade", "--backup-plaintext"];
  const installed = (token = "") => {
    expect(install(fromCheckout("sha-1111111")).status).toBe(0);
    if (token !== "") {
      write(
        join(dir, ".libredi-install"),
        `version=images:sha-1111111\nfrom=source\nstate=complete\ntoken=${token}\n`,
      );
    }
  };

  it("stops, with what Compose says, when the override does not fit the new version", () => {
    installed();
    const stopped = install(upgrade, { STUB_CONFIG_FAILS: "1" });
    expect(stopped.status).toBe(1);
    expect(stopped.err).toContain("undefined network edge");
    expect(stopped.err).toContain("most often compose.override.yaml names something");
    // Before the pull and the stop: the old version runs as it did.
    expect(steps(stopped.calls)).toEqual(["check"]);
    expect(install(upgrade).status).toBe(0);
  });

  it("waits for a rotation of the secrets that did not end, which would leave services that cannot log in", () => {
    installed();
    mkdirSync(join(dir, ".rotation"), { recursive: true });
    write(join(dir, ".rotation/lock"), "");
    write(join(dir, ".rotation/service-secret"), "CONNECTORS_API_SECRET=x\n");
    const stopped = install(upgrade);
    expect(stopped.status).toBe(1);
    expect(stopped.err).toContain("run scripts/rotate.sh service-secret there again first");
    expect(steps(stopped.calls)).toEqual([]);
    rmSync(join(dir, ".rotation/service-secret"));
    expect(install(upgrade).status).toBe(0);
  });

  // #875: a check that lists something left the old version in a folder of the new one.
  it("changes no file of the installation before the checks have passed", () => {
    installed();
    const before = readFileSync(join(dir, "compose.yaml"), "utf8");
    const newer = files(join(folder, `newer-${n}`), 3);
    const args = ["--source", newer, "--images", "sha-3333333", "--upgrade", "--backup-plaintext"];
    const stopped = install(args, { STUB_CHECK: "1" });
    expect(stopped.status).toBe(1);
    expect(stopped.err).toContain("none of its files changed");
    expect(steps(stopped.calls)).toEqual(["check"]);
    expect(readFileSync(join(dir, "compose.yaml"), "utf8")).toBe(before);
    expect(existsSync(join(dir, "scripts/upgrade-checks/from-3.sql"))).toBe(false);
    expect(marker()).toContain("state=complete");
    expect(install(args).status).toBe(0);
    expect(readFileSync(join(dir, "compose.yaml"), "utf8")).not.toBe(before);
  });

  // #876: what the new connectors refuse showed once the database was migrated.
  it("asks the new connectors whether they would start, before it stops anything", () => {
    installed();
    const args = [...fromCheckout("sha-4444444"), "--upgrade", "--backup-plaintext"];
    const refused = {
      STUB_KNOWS_CONFIG: "1",
      STUB_CONFIG_SAYS: "deliver.concurrency must be from 1 to 16",
    };
    const stopped = install(args, refused);
    expect(stopped.status).toBe(1);
    expect(stopped.out).toContain("    deliver.concurrency must be from 1 to 16");
    expect(stopped.err).toContain("the connectors of the source");
    expect(steps(stopped.calls)).toEqual(["check", "pull"]);
    // The new image, in the network of the PostgreSQL that runs, in a project beside it.
    const asked = stopped.calls.find((call) => call.endsWith("connectors check-config"));
    expect(asked).toMatch(/^docker compose --project-name \S+-check run --rm --no-deps -T /);
    expect(stopped.extra).toContain('image: "ghcr.io/imapanda/libredi-connectors:sha-4444444"');
    expect(stopped.extra).toContain('network_mode: "container:c0ffee"');
    expect(stopped.extra).toMatch(
      /^compose\.yaml:compose\.images\.yaml:compose\.override\.yaml:\//,
    );
    // Its folder has the new files by now, which the old images do not start with.
    expect(stopped.err).toContain(`no \`docker compose up\` in ${dir} until this has passed`);
    // What was accepted of the data is not what nobody has read yet of the connectors.
    const other = install([...args, "--accept-checks"], refused);
    expect(other.status).toBe(1);
    expect(other.err).toContain("--accept-connectors goes on all the same");
    expect(install([...args, "--accept-connectors"], refused).status).toBe(0);
    const good = [...fromCheckout("sha-4545454"), "--upgrade", "--backup-plaintext"];
    const fine = install(good, { STUB_KNOWS_CONFIG: "1" });
    expect(fine.status).toBe(0);
    expect(fine.out).toContain("    OK: the connectors would start, with 2 endpoints.");
  });

  // The older version's own check looked at the stack of its own folder, which is a temporary one here.
  it("gives up an upgrade that stopped half-way, with no check of the data of the version that runs", () => {
    installed();
    const stopped = install(upgrade, { STUB_KNOWS_CONFIG: "1", STUB_CONFIG_SAYS: "no" });
    expect(stopped.status).toBe(1);
    expect(marker()).toContain("state=incomplete\nprevious=images:sha-1111111 (source)");
    const back = [...fromCheckout("sha-1111111"), "--upgrade", "--backup-plaintext"];
    const given = install(back, { STUB_CHECK: "2" });
    expect([given.status, given.err]).toEqual([0, ""]);
    expect(steps(given.calls)).not.toContain("check");
    expect(setting("LIBREDI_VERSION")).toBe("sha-1111111");
    expect(marker()).toContain("version=images:sha-1111111\n");
    expect(marker()).toContain("state=complete");
  });

  it("goes on when the new connectors cannot say, and never asks a version that would start instead", () => {
    installed();
    const old = install(upgrade);
    expect(old.status).toBe(0);
    expect(old.out).toContain("they cannot say: a version from before check-config");
    expect(old.calls.join("\n")).not.toContain("connectors check-config");
    // Compose could not ask, which it says with 1 as well.
    const args = [...fromCheckout("sha-5555555"), "--upgrade", "--backup-plaintext"];
    const silent = install(args, { STUB_KNOWS_CONFIG: "1", STUB_COMPOSE_FAILS: "1" });
    expect(silent.status).toBe(0);
    expect(silent.out).toContain("they did not answer: network_mode: no such container");
  });

  // #820, #821: migrate refused once the services were stopped and the backup taken.
  it("learns that the migrations would hold the tables too long while the old version runs", () => {
    installed();
    const before = setting("LIBREDI_DIGEST_API");
    expect(before).toMatch(/^@sha256:[0-9a-f]{64}$/);
    const plan = (env: Record<string, string>) =>
      install(upgrade, { STUB_KNOWS_PLAN: "0", ...env });
    const long = plan({ STUB_PLAN: "1" });
    expect(long.status).toBe(1);
    expect(long.out).toContain("the database is at migration 21, 13 to apply");
    expect(long.err).toContain("set LIBREDI_MIGRATE_MAX_WAIT_SECONDS in .env");
    expect(steps(long.calls)).toEqual(["check", "pull"]);
    const asked = long.calls.find((call) => call.endsWith("migrate.js --plan"));
    // The new version's own image, by the digest that was checked and not by the one that runs, in
    // the network of the database that runs, and no password in sight.
    expect(asked).toContain("--network container:c0ffee");
    expect(asked).toMatch(
      / ghcr\.io\/imapanda\/libredi-api:sha-2222222@sha256:[0-9a-f]{64} node dist\/migrate\.js/,
    );
    expect(asked).not.toContain(before);
    expect(setting("LIBREDI_DIGEST_API")).toBe(before);
    expect(asked).not.toContain("POSTGRES_PASSWORD");
    expect(asked).toMatch(/--env PGPASSWORD --env/);
    // An error is not a plan.
    const broken = plan({ STUB_PLAN: "3" });
    expect(broken.status).toBe(1);
    expect(broken.err).toContain("cannot ask the source");
    expect(steps(broken.calls)).toEqual(["check", "pull"]);
    expect(plan({}).status).toBe(0);
  });

  it("never runs the migrate of a version that takes --plan for nothing: it would migrate", () => {
    installed();
    const result = install(upgrade);
    expect(result.status).toBe(0);
    expect(result.out).toContain("it cannot say: a version from before migrate --plan");
    expect(result.calls.filter((call) => call.includes("migrate.js --plan"))).toEqual([]);
  });

  it.each([
    ["", "./data/archive"],
    ["LIBREDI_ARCHIVE_PATH=\n", "./data/archive"],
    ["LIBREDI_ARCHIVE_PATH=/srv/edi/archive\n", "/srv/edi/archive"],
  ])("backs up the archive that Compose uses, with the setting %j", (line, path) => {
    installed();
    write(join(dir, ".env"), `POSTGRES_PASSWORD=x\nLIBREDI_ADMIN_TOKEN=\n${line}`, 0o600);
    const backed = install(upgrade).calls.find((call) => call.startsWith("backup "));
    expect(backed).toMatch(new RegExp(` --archive ${path}$`));
    // Empty, there is nothing to back up, and backup.sh would take it for a wrong folder.
    if (path.startsWith("/")) return;
    dir = `${dir}-empty`;
    installed();
    mkdirSync(join(dir, "data/archive"), { recursive: true });
    const empty = install(upgrade);
    expect(empty.status).toBe(0);
    expect(empty.out).toContain("the archive is empty");
    expect(empty.calls.find((call) => call.startsWith("backup "))).not.toContain("--archive");
  });

  it("goes on with --accept-checks, once the operator has read what the checks list", () => {
    installed();
    const stopped = install(upgrade, { STUB_CHECK: "1" });
    expect(stopped.status).toBe(1);
    expect(stopped.err).toContain("run it again with --accept-checks");
    expect(stopped.err).toContain("Libredi images:sha-1111111 (source) still runs: fix it");
    expect(steps(stopped.calls)).toEqual(["check"]);
    const accepted = install([...upgrade, "--accept-checks"], { STUB_CHECK: "1" });
    expect([accepted.status, accepted.err]).toEqual([0, ""]);
    expect(accepted.out).toContain("going on with what is listed above, as --accept-checks says");
    expect(setting("LIBREDI_VERSION")).toBe("sha-2222222");
    // A check that could not run is not one that lists something.
    installedAgain("sha-2222222");
    const broken = install(
      [...fromCheckout("sha-3333333"), "--upgrade", "--backup-plaintext", "--accept-checks"],
      { STUB_CHECK: "2" },
    );
    expect(broken.status).toBe(1);
    expect(broken.err).toContain("cannot run the checks before an upgrade");
  });
  const installedAgain = (tag: string) => expect(marker()).toContain(`version=images:${tag}\n`);

  // #656: such a machine was asked to restore a backup over its good database.
  it.each([
    // Nothing changed yet: the old version is as complete as it was.
    ["the checks listed something", { STUB_CHECK: "1" }, "complete"],
    ["the backup failed", { STUB_BACKUP_FAILS: "1" }, "incomplete"],
    ["the new version did not start", { STUB_UP_FAILS: "1" }, "incomplete"],
  ])("is taken up on a machine recovered before, when %s", (_when, failure, state) => {
    installed("kept");
    const stopped = install(upgrade, failure);
    expect(stopped.status).toBe(1);
    expect(marker()).toContain(`state=${state}\n`);
    const resumed = install(upgrade);
    expect([resumed.status, resumed.err]).toEqual([0, ""]);
    expect(resumed.out).not.toContain("waits for the restore");
    expect(steps(resumed.calls).at(-1)).toBe("up [sha-2222222]");
    expect(marker()).toMatch(/state=complete\ntoken=kept\n$/);
  });
});

// #716: the shell reads a script as it runs it, and an upgrade puts the release's own in its place.
describe("install.sh run from the folder of the installation", () => {
  const other = "echo 'the script of the release went on' >&2; exit 9\n".repeat(2000);

  it.each(["release", "checkout"])("goes on to its end when a %s replaces it", (from) => {
    publish("1.0.0", 2);
    expect(install(["--version", "v1.0.0"]).status).toBe(0);
    const own = join(dir, "scripts/install.sh");
    write(own, readFileSync(script, "utf8"));
    let to = ["--version", "v1.1.0"];
    if (from === "release") publish("1.1.0", 3, other);
    else
      to = ["--source", files(join(folder, "checkout-with-script"), 3, other), "--images", "edge"];
    const result = install([...to, "--upgrade", "--backup-plaintext"], {}, "022", own);
    expect([result.status, result.err]).toEqual([0, ""]);
    expect(result.out).toContain("is running in");
    expect(marker()).toContain("state=complete\n");
    expect(readFileSync(own, "utf8")).toBe(other);
  });

  it("has read itself whole before it runs: its file may change in place under it", () => {
    const source = files(join(folder, `checkout-in-place-${n}`), 2);
    write(
      join(source, "scripts/init-env.sh"),
      `cd "$(dirname "$0")/.."\nprintf 'POSTGRES_PASSWORD=x\\nLIBREDI_ADMIN_TOKEN=\\n' >.env\ncat "$OTHER" >"$SELF"\n`,
    );
    const self = join(folder, `self-${n}.sh`);
    write(self, readFileSync(script, "utf8"));
    const replacement = join(folder, `other-${n}.sh`);
    write(replacement, other);
    // The file as the shell has it open: what is read here at the end was written in place.
    const held = openSync(self, "r");
    try {
      const result = install(
        ["--source", source, "--images", "edge"],
        { OTHER: replacement, SELF: self },
        "022",
        self,
      );
      expect([result.status, result.err]).toEqual([0, ""]);
      expect(marker()).toContain("state=complete\n");
      expect(readFileSync(held, "utf8")).toBe(other);
    } finally {
      closeSync(held);
    }
  });

  it.each(["release", "checkout"])("leaves the folder as closed as it was, with a %s", (from) => {
    publish("1.0.0", 2);
    const args = from === "release" ? ["--version", "v1.0.0"] : fromCheckout("edge");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    chmodSync(checkout, 0o755);
    expect(install(args).status).toBe(0);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("leaves a script that runs meanwhile, such as the backup of the night, the file it has open", () => {
    publish("1.0.0", 2);
    expect(install(["--version", "v1.0.0"]).status).toBe(0);
    const held = openSync(join(dir, "scripts/backup.sh"), "r");
    try {
      publish("1.1.0", 3);
      expect(install(["--version", "v1.1.0", "--upgrade", "--backup-plaintext"]).status).toBe(0);
      expect(statSync(join(dir, "scripts/backup.sh")).ino).not.toBe(fstatSync(held).ino);
    } finally {
      closeSync(held);
    }
  });
});

describe("the way back to an older release", () => {
  const go = (version: string, more: string[] = [], env: Record<string, string> = {}) =>
    install(["--version", `v${version}`, ...more], env);
  const back = ["--upgrade", "--allow-downgrade", "--backup-plaintext"];
  const onNewer = () => {
    publish("1.1.0", 3);
    expect(go("1.1.0").status).toBe(0);
    publish("1.0.0", 2);
  };

  it("is refused while the database is the newer one's, and changes nothing", () => {
    onNewer();
    const before = readFileSync(join(dir, "compose.yaml"), "utf8");
    const refused = go("1.0.0", back, { STUB_MIGRATION: "3" });
    expect(refused.status).toBe(1);
    expect(refused.err).toContain(
      "the database has the migration 3, and the release v1.0.0 knows them up to 2: restore a backup",
    );
    expect(steps(refused.calls)).toEqual([]);
    expect(readFileSync(join(dir, "compose.yaml"), "utf8")).toBe(before);
    expect(marker()).toBe("version=v1.1.0\nfrom=release\nstate=complete\n");
    // Files without migrations say nothing of what they know.
    publish("0.9.0", 0);
    const unknown = go("0.9.0", back, { STUB_MIGRATION: "3" });
    expect(unknown.status).toBe(1);
    expect(unknown.err).toContain("the release v0.9.0 has no migrations");
    publish("1.0.0", 2);
    const unread = go("1.0.0", back, { STUB_MIGRATION: "" });
    expect(unread.status).toBe(1);
    expect(unread.err).toContain("cannot read the migrations of the database");
  });

  it("is refused too when a run towards the newer one stopped after it migrated the database", () => {
    publish("1.0.0", 2);
    expect(go("1.0.0").status).toBe(0);
    publish("1.2.0", 4);
    const stopped = go("1.2.0", ["--upgrade", "--backup-plaintext"], { STUB_UP_FAILS: "1" });
    expect(stopped.status).toBe(1);
    expect(marker()).toMatch(/previous=v1\.0\.0 \(release\)\nbackup=/);
    publish("1.1.0", 3);
    const refused = go("1.1.0", back, { STUB_MIGRATION: "4" });
    expect(refused.status).toBe(1);
    expect(refused.err).toContain("the database has the migration 4");
    // The same one again goes on, even with PostgreSQL down after the start that failed.
    publish("1.2.0", 4);
    expect(go("1.2.0", [], { STUB_MIGRATION: "" }).status).toBe(0);
  });

  it("starts the older one on a database restored to it", () => {
    onNewer();
    const result = go("1.0.0", back, { STUB_MIGRATION: "2" });
    expect([result.status, result.err]).toEqual([0, ""]);
    // Without the checks of the older one: a restore brought its own data back.
    expect(steps(result.calls)).toEqual([
      "pull",
      "stop api worker connectors",
      expect.stringMatching(/^backup backups\/before-v1\.0\.0-/),
      expect.stringMatching(/^verify backups\/before-v1\.0\.0-/),
      "up [1.0.0]",
    ]);
    expect(readFileSync(join(dir, "compose.yaml"), "utf8")).toContain("# knows 2");
    // The checks of the newer version went with it.
    expect(readdirSync(join(dir, "scripts/upgrade-checks"))).toEqual(["senders.sql"]);
  });

  it("says that the services are to stay stopped, and runs the older one from then on", () => {
    onNewer();
    const stopped = go("1.0.0", back, { STUB_KNOWS_PLAN: "0", STUB_PLAN: "1" });
    expect(stopped.status).toBe(1);
    expect(stopped.err).toContain("leave the services stopped");
    expect(stopped.err).not.toContain("still runs");
    // A `docker compose up` by hand, to correct it, does not migrate the database forward.
    expect(setting("LIBREDI_VERSION")).toBe("1.0.0");
  });

  it("never starts the newer one again on it, when a step fails", () => {
    onNewer();
    const failed = go("1.0.0", back, { STUB_BACKUP_FAILS: "1" });
    expect(failed.status).toBe(1);
    expect(failed.err).toContain("the services stay stopped");
    expect(steps(failed.calls).filter((call) => /^(start|up)/.test(call))).toEqual([]);
    // Towards a newer one, they are.
    dir = `${dir}-forward`;
    expect(go("1.0.0").status).toBe(0);
    publish("1.1.0", 3);
    const forward = go("1.1.0", ["--upgrade", "--backup-plaintext"], { STUB_BACKUP_FAILS: "1" });
    expect(forward.err).toContain("Libredi v1.0.0 (release) is started again");
    expect(steps(forward.calls).at(-1)).toBe("start api worker connectors");
  });
});
