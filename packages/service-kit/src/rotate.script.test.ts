import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * scripts/rotate.sh on a small model of an installation, which stand-ins for docker, curl and
 * ssh-keyscan keep in files: the roles of PostgreSQL and their passwords, the settings each running
 * container was made with, the stored secrets and the key each is sealed to, the tokens of the api,
 * the volume of the SFTP gateway's host keys. The model refuses what the real parts refuse: a service
 * whose password is not the one of its role, a public key without its private key.
 *
 * Each rotation is also killed (SIGKILL, as a lost machine would) before every call to Docker, and
 * before every step inside its containers: what must hold then is checked, and the same command must
 * finish the work.
 */
vi.setConfig({ testTimeout: 180_000 });

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const folder = mkdtempSync(join(tmpdir(), "libredi-rotate-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
mkdirSync(bin);
const install = join(folder, "libredi");
const world = join(folder, "world");

function stub(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}`);
  chmodSync(join(bin, name), 0o755);
}
// Counts a step, and kills the script with all it started when the test says so.
const TICK = `tick() {
  n=$(($(cat "$WORLD/ticks") + 1)); echo "$n" >"$WORLD/ticks"
  # The script, and what runs in a session of its own.
  [ "$n" != "\${STOP_AT:-0}" ] || { kill -KILL -"$(cat "$WORLD/pid")" 2>/dev/null; kill -KILL 0; }
}
`;
stub(
  "docker",
  `${TICK}
echo "$*" >>"$WORLD/argv"
tick
env_of() { sed -n "s/^$1=//p" "$INSTALL/.env" | tail -n 1; }
running() { sed -n "s/^$2=//p" "$WORLD/running/$1" 2>/dev/null; }
role() { sed -n "s/^$1 //p" "$WORLD/roles"; }
set_role() { grep -v "^$1 " "$WORLD/roles" >"$WORLD/roles.new"; echo "$1 $2" >>"$WORLD/roles.new"; mv "$WORLD/roles.new" "$WORLD/roles"; }
id_of() { first=\${1%%,*}; echo "\${first%%:*}"; }
case "$*" in
  "compose config --services") printf '%s\\n' postgres migrate api worker connectors proxy $STUB_GATEWAY ;;
  "compose config") echo "name: libredi"; echo "        source: \${STUB_MOUNTED:-/nothing}" ;;
  "compose ps --all --quiet sftp-gateway") echo id-sftp-gateway ;;
  "inspect --format {{.Image}} id-sftp-gateway") echo sha256:gateway ;;
  "compose config --images postgres") echo ghcr.io/imapanda/libredi-postgres:1 ;;
  "compose ps --quiet worker") [ -z "\${STUB_PS_FAILS:-}" ] || exit 1; seq "$(cat "$WORLD/workers")" | sed '/^0$/d;s/^/id-worker-/' ;;
  "compose ps --quiet "*) echo "id-\${*##* }" ;;
  "compose port proxy 80") echo "\${STUB_API_PORT-127.0.0.1:18080}" ;;
  "compose port sftp-gateway 2022") echo "\${STUB_SFTP_PORT-0.0.0.0:2022}" ;;
  "ps --quiet --filter "*) [ -z "\${STUB_STRAY_GATEWAY:-}" ] || echo id-stray ;;
  "volume ls "*) echo libredi_sftpgo-keys ;;
  *" pg_isready "*) [ -z "\${STUB_DB_DOWN:-}" ] ;;
  "compose up --detach --wait "*)
    [ -z "\${STUB_UP_FAILS:-}" ] || { echo "no space left on device" >&2; exit 1; }
    # The terminal is closed, and Ctrl-C was pressed: to the group of the script.
    [ -z "\${STUB_SIGNALS:-}" ] || { kill -HUP -"$(cat "$WORLD/pid")"; kill -INT -"$(cat "$WORLD/pid")"; sleep 0.3; }
    # Compose stops what it replaces, then starts the new ones: as many as it is told, or one.
    echo 0 >"$WORLD/workers"
    tick
    workers=\${*#*--scale worker=}; [ "$workers" != "$*" ] || workers=1
    echo "\${workers%% *}" >"$WORLD/workers"
    # migrate logs in as the owner, then gives each service the password of .env.
    [ "$(role libredi)" = "$(env_of POSTGRES_PASSWORD)" ] || { echo "service migrate didn't complete successfully" >&2; exit 1; }
    for service in api worker connectors; do
      set_role "libredi_\${service}_login" "$(env_of "LIBREDI_$(echo $service | tr a-z A-Z)_DB_PASSWORD")"
      cp "$INSTALL/.env" "$WORLD/running/$service"
    done
    # The connectors stop on a public key that is not the one of their first private key, and on a
    # stored secret that none of their keys opens.
    private=$(running connectors LIBREDI_SEAL_PRIVATE_KEYS)
    [ "$(id_of "$private")" = "$(id_of "$(running connectors LIBREDI_SEAL_PUBLIC_KEY)")" ] || { echo "connectors: not the public key" >&2; exit 1; }
    while read -r key; do
      case ",$private" in *",$key:"*) ;; *) echo "connectors: cannot open a secret" >&2; exit 1 ;; esac
    done <"$WORLD/sealed"
    if [ -n "$STUB_GATEWAY" ]; then
      [ "$(role sftpgo)" = "$(env_of SFTPGO_DB_PASSWORD)" ] || { echo "sftp-gateway: password authentication failed" >&2; exit 1; }
    fi ;;
  "compose restart sftp-gateway") rm -rf "$WORLD/presented"; cp -R "$WORLD/keys" "$WORLD/presented" ;;
  "compose restart connectors") cp "$INSTALL/config/secrets/intake-token" "$WORLD/running/token" ;;
  "exec --env PGPASSWORD "*)
    name=\${*#*--username=}; name=\${name%% *}
    [ "$(role "$name")" = "$PGPASSWORD" ] || [ "$name" = "\${STUB_STILL:-}" ] ;;
  "compose exec -T postgres psql "*)
    sql=$(cat)
    case "$sql" in
      *pg_roles*) grep -c '^sftpgo ' "$WORLD/roles" || : ;;
      *"ALTER ROLE"*)
        [ -z "\${STUB_ALTER_FAILS:-}" ] || { echo "ERROR:  disk full" >&2; exit 1; }
        printf '%s\\n' "$sql" >"$WORLD/alter.sql"
        printf '%s\\n' "$sql" | sed -n "s/^ALTER ROLE \\([a-z_]*\\) PASSWORD '\\(.*\\)';$/\\1 \\2/p" >"$WORLD/altered"
        while read -r name password; do set_role "$name" "$password"; done <"$WORLD/altered" ;;
      *endpoint_secrets*) wanted=\${sql#*<> \\'}; wanted=\${wanted%%\\'*}; grep -cvx "$wanted" "$WORLD/sealed" || : ;;
      *) echo "unexpected query" >&2; exit 9 ;;
    esac ;;
  "compose exec -T api node "*)
    old=$(cat)
    answer() { if [ "$1" = "$(running connectors CONNECTORS_API_SECRET)" ]; then echo 400; else echo 401; fi; }
    echo "$(answer "$(running api CONNECTORS_API_SECRET)") \${STUB_OLD_ANSWER:-$(answer "$old")}" ;;
  "compose run --rm --no-deps -T connectors seal-public-key") echo "LIBREDI_SEAL_PUBLIC_KEY=$(id_of "$LIBREDI_SEAL_PRIVATE_KEYS"):public" ;;
  "compose run --rm -T connectors rewrap-secrets")
    [ -z "\${STUB_REWRAP_FAILS:-}" ] || { echo '{"level":"error","msg":"some secrets could not be rewrapped"}'; exit 1; }
    sed "s/.*/$(id_of "$(env_of LIBREDI_SEAL_PRIVATE_KEYS)")/" "$WORLD/sealed" >"$WORLD/sealed.new"; mv "$WORLD/sealed.new" "$WORLD/sealed" ;;
  "compose exec -T connectors /connectors check-endpoints")
    [ -z "\${STUB_NO_CHECK:-}" ] || { printf 'fail\\tconfiguration\\tthe folder /drop does not exist\\tnext\\n'; exit 2; }
    id=$(cut -d_ -f2 "$WORLD/running/token")
    if jq -e --arg id "$id" 'any(.[]; .id == $id and .revokedAt == null)' "$WORLD/tokens.json" >/dev/null && [ -z "\${STUB_REFUSED:-}" ]; then
      printf 'pass\\tintake/test\\tthe api takes it\\t\\n'
    else
      printf 'fail\\tintake/test\\tthe api refuses the intake token\\tnext\\n'; exit 1
    fi ;;
  "run --rm --init --interactive "*"--entrypoint age "*) cat >/dev/null
    file=\${*#*--volume }; file=\${file%%:*}
    ! grep -v '^#' "$file" | grep -qv '^age1[a-z0-9]*$' || { echo 'age: error: malformed recipient' >&2; exit 1; } ;;
  "run --rm --init --interactive "*"--entrypoint sh "*)
    [ -z "\${STUB_NO_VOLUME:-}" ] || { echo "Error response from daemon: no such image" >&2; exit 125; }
    for program; do :; done
    cd "$WORLD/keys"
    KEYS='id_rsa id_ecdsa id_ed25519'; export KEYS
    { cat "$WORLD/steps.sh"; printf '%s\\n' "$program"; } >"$WORLD/program.sh"
    exec sh -eu "$WORLD/program.sh" ;;
  *) echo "unexpected: docker $*" >&2; exit 9 ;;
esac
`,
);
stub(
  "curl",
  `${TICK}
tick
output=""; config=""; method=GET; data=""; typed=""
echo "$*" >>"$WORLD/argv"
while [ $# -gt 0 ]; do
  case "$1" in
    --output) output=$2; shift 2 ;;
    --config) config=$2; shift 2 ;;
    --request) method=$2; shift 2 ;;
    --data-binary) data=\${2#@}; shift 2 ;;
    --header) typed=1; shift 2 ;;
    --max-time | --write-out) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
by=$(sed -n 's/^header = "Authorization: Bearer libredi_\\([0-9a-f]*\\)_.*/\\1/p' "$config")
tokens="$WORLD/tokens.json"
# The api refuses a JSON body that is empty.
[ -z "$typed" ] || [ -n "$data" ] || { printf 400; exit; }
jq -e --arg id "$by" 'any(.[]; .id == $id and .revokedAt == null)' "$tokens" >/dev/null || { printf 401; exit; }
case "$method \${url#http://127.0.0.1:18080/api}" in
  "GET /auth/me") jq --arg id "$by" 'first(.[] | select(.id == $id))' "$tokens" >"$output"; printf 200 ;;
  "GET /tokens") jq '{items: .}' "$tokens" >"$output"; printf 200 ;;
  "POST /tokens")
    id=$(printf '%016x' $(($(jq length "$tokens") + 4096)))
    cp "$data" "$WORLD/asked.json"
    jq --arg id "$id" --slurpfile asked "$data" '. + [$asked[0] + {id: $id, createdAt: "2030-01-01T00:00:00.000Z", expiresAt: "2031-01-01T00:00:00.000Z", revokedAt: null}]' "$tokens" >"$tokens.new"
    mv "$tokens.new" "$tokens"
    printf '{"token":{"id":"%s"},"secret":"libredi_%s_%s"}' "$id" "$id" NewSecretOfTheConnectorsNewSecretOfTheConne >"$output"
    [ -z "\${STUB_ODD_ANSWER:-}" ] || echo '{"token":{}}' >"$output"
    printf 201 ;;
  "DELETE /tokens/"*)
    jq --arg id "\${url##*/}" 'map(if .id == $id then .revokedAt = "now" else . end)' "$tokens" >"$tokens.new"; mv "$tokens.new" "$tokens"; printf 204 ;;
  *) printf 404 ;;
esac
`,
);
stub(
  "ssh-keyscan",
  `[ -z "\${STUB_WRONG_KEYS:-}" ] || { cat "$WORLD/wrong.pub" | sed 's/^/[127.0.0.1]:2022 /'; exit; }
for key in id_rsa id_ecdsa id_ed25519; do sed 's/^/[127.0.0.1]:2022 /' "$WORLD/presented/$key.pub"; done`,
);

// A disk shared with other work can take seconds to write what it holds.
stub("sync", 'echo "sync $*" >>"$WORLD/argv"\n');

const KEYS = ["id_rsa", "id_ecdsa", "id_ed25519"] as const;
const ORIGINAL_KEYS = join(folder, "original-keys");
mkdirSync(ORIGINAL_KEYS);
for (const name of KEYS) {
  const type = name.slice(3);
  const made = spawnSync("ssh-keygen", [
    "-q",
    "-t",
    type,
    "-N",
    "",
    "-C",
    "",
    "-f",
    join(ORIGINAL_KEYS, name),
  ]);
  if (made.status !== 0) throw new Error(`ssh-keygen: ${String(made.stderr)}`);
}
const read = (...path: string[]) => readFileSync(join(...path), "utf8");
const keysIn = (path: string) => KEYS.map((name) => read(path, name));
const setting = (name: string, file = join(install, ".env")) =>
  new RegExp(`^${name}=(.*)$`, "m").exec(read(file))?.[1];
const roles = () =>
  Object.fromEntries(
    read(world, "roles")
      .trim()
      .split("\n")
      .map((line) => line.split(" ") as [string, string]),
  );
const ROLES: Record<string, string> = {
  libredi: "POSTGRES_PASSWORD",
  libredi_api_login: "LIBREDI_API_DB_PASSWORD",
  libredi_worker_login: "LIBREDI_WORKER_DB_PASSWORD",
  libredi_connectors_login: "LIBREDI_CONNECTORS_DB_PASSWORD",
  sftpgo: "SFTPGO_DB_PASSWORD",
};
const OLD_TOKEN = `libredi_00000000000000aa_${"o".repeat(43)}`;
const ADMIN_TOKEN = `libredi_00000000000000bb_${"a".repeat(43)}`;

beforeEach(() => {
  for (const path of [install, world]) rmSync(path, { recursive: true, force: true });
  for (const path of ["scripts", "config/secrets", "config/connectors"]) {
    mkdirSync(join(install, path), { recursive: true });
  }
  mkdirSync(join(world, "running"), { recursive: true });
  copyFileSync(join(root, "scripts/rotate.sh"), join(install, "scripts/rotate.sh"));
  const env = [
    "# The settings of an installation.",
    ...Object.values(ROLES).map((name) => `${name}=old-${name.toLowerCase()}`),
    "LIBREDI_PORT=8080",
    "CONNECTORS_API_SECRET=old-service-secret",
    "LIBREDI_SEAL_PRIVATE_KEYS=2026-01:b2xkIHByaXZhdGUga2V5IG9mIHRoZSB0ZXN0cyEhISE=",
    "LIBREDI_SEAL_PUBLIC_KEY=2026-01:public",
    "",
  ].join("\n");
  writeFileSync(join(install, ".env"), env, { mode: 0o600 });
  for (const service of ["api", "worker", "connectors"]) {
    writeFileSync(join(world, "running", service), env);
  }
  writeFileSync(
    join(world, "roles"),
    `${Object.entries(ROLES)
      .map(([role, name]) => `${role} old-${name.toLowerCase()}`)
      .join("\n")}\n`,
  );
  writeFileSync(join(world, "sealed"), "2026-01\n2026-01\n2026-01\n");
  writeFileSync(join(world, "ticks"), "0\n");
  writeFileSync(join(world, "workers"), "5\n");
  // Each step of a program run in the gateway's volume can be the last one too.
  writeFileSync(
    join(world, "steps.sh"),
    `${TICK}${["mv", "cp", "rm", "mkdir"].map((c) => `${c}() { tick; command ${c} "$@"; }`).join("\n")}\n`,
  );
  for (const path of ["keys", "presented"]) {
    mkdirSync(join(world, path));
    for (const name of readdirSync(ORIGINAL_KEYS)) {
      copyFileSync(join(ORIGINAL_KEYS, name), join(world, path, name));
    }
  }
  writeFileSync(join(install, "first-admin-token"), `${ADMIN_TOKEN}\n`);
  writeFileSync(join(install, "config/secrets/intake-token"), OLD_TOKEN, { mode: 0o600 });
  writeFileSync(join(world, "running/token"), OLD_TOKEN);
  writeFileSync(
    join(install, "config/connectors/connectors.json"),
    JSON.stringify({ intake: { token: { file: "/etc/libredi/secrets/intake-token" } } }),
  );
  const token = (id: string, name: string, role: string) => ({
    id,
    name,
    role,
    environments: ["test", "production"],
    createdAt: "2030-01-01T00:00:00.123Z",
    expiresAt: "2030-07-20T00:00:00.123Z",
    revokedAt: null,
  });
  writeFileSync(
    join(world, "tokens.json"),
    JSON.stringify([
      token("00000000000000aa", "connectors intake", "operator"),
      token("00000000000000bb", "me", "admin"),
    ]),
  );
});

function rotate(args: string[], env: Record<string, string> = {}) {
  writeFileSync(join(world, "ticks"), "0\n");
  // In a session of its own, so that killing the script with what it started spares the tests.
  const result = spawnSync(
    "setsid",
    [
      "--wait",
      "sh",
      "-c",
      'echo $$ >"$WORLD/pid"; exec sh "$@"',
      "sh",
      join(install, "scripts/rotate.sh"),
      ...args,
    ],
    {
      cwd: folder,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        HOME: folder,
        TMPDIR: world,
        WORLD: world,
        INSTALL: install,
        STUB_GATEWAY: "sftp-gateway",
        ...env,
      },
    },
  );
  return {
    status: result.status,
    out: result.stdout,
    err: result.stderr,
    steps: Number(read(world, "ticks")),
  };
}

/**
 * Runs the rotation once to count its steps, then, from a fresh installation each time, kills it at
 * each step, checks what must hold, and runs it again to its end. `last` is the step after which the
 * rotation does what another test kills already.
 */
function killedAtEachStep(
  fresh: () => void,
  args: string[],
  whenKilled: () => void,
  atTheEnd: () => void,
  last = Number.POSITIVE_INFINITY,
) {
  fresh();
  const { steps, status, err } = rotate(args);
  expect(status, err).toBe(0);
  atTheEnd();
  expect(steps).toBeGreaterThan(5);
  for (let step = 1; step <= Math.min(steps, last); step++) {
    fresh();
    const killed = rotate(args, { STOP_AT: String(step) });
    expect(killed.status, `killed at step ${step}`).not.toBe(0);
    whenKilled();
    const again = rotate(args);
    expect(again.status, `run again after step ${step}: ${again.err}`).toBe(0);
    atTheEnd();
  }
}
/** What beforeEach made, to start from it several times in one test. */
function snapshot() {
  const kept = join(folder, "kept");
  const copy = (from: string, to: string) => {
    rmSync(to, { recursive: true, force: true });
    spawnSync("cp", ["-a", from, to]);
  };
  mkdirSync(kept, { recursive: true });
  copy(install, join(kept, "libredi"));
  copy(world, join(kept, "world"));
  return () => {
    copy(join(kept, "libredi"), install);
    copy(join(kept, "world"), world);
  };
}
const nothingLeft = () => {
  expect(readdirSync(join(install, ".rotation"))).toEqual(["lock"]);
  expect(readdirSync(install)).not.toContain(".env.new");
};

describe("scripts/rotate.sh database-passwords", () => {
  const changed = () => {
    const now = roles();
    for (const [role, name] of Object.entries(ROLES)) {
      expect(now[role]).toMatch(/^[0-9a-f]{48}$/);
      expect(setting(name)).toBe(now[role]);
    }
    for (const service of ["api", "worker", "connectors"]) {
      const name = `LIBREDI_${service.toUpperCase()}_DB_PASSWORD`;
      expect(setting(name, join(world, "running", service))).toBe(now[`libredi_${service}_login`]);
    }
    nothingLeft();
  };

  it("changes every password, in .env and in PostgreSQL, and keeps the rest of .env", () => {
    const run = rotate(["database-passwords"]);
    expect(run.status, run.err).toBe(0);
    changed();
    expect(new Set(Object.values(roles())).size).toBe(5);
    expect(read(install, ".env")).toMatch(/^# The settings of an installation\.\n/);
    expect(setting("LIBREDI_PORT")).toBe("8080");
    expect(statSync(join(install, ".env")).mode & 0o777).toBe(0o600);
    // `up` without them would bring the workers back to one.
    expect(read(world, "argv")).toMatch(/compose up --detach --wait .*--scale worker=5/);
    // In one transaction, and never in PostgreSQL's log.
    const sql = read(world, "alter.sql");
    expect(sql.indexOf("log_min_error_statement = 'panic'")).toBeLessThan(sql.indexOf("BEGIN;"));
    expect(sql.match(/ALTER ROLE/g)).toHaveLength(5);
  });

  it("prints no password, and gives none on a command line", () => {
    const run = rotate(["database-passwords"]);
    const said = run.out + run.err + read(world, "argv");
    for (const password of Object.values(roles())) expect(said).not.toContain(password);
  });

  it("does not stop half-way when the terminal is closed, or on Ctrl-C", () => {
    const run = rotate(["database-passwords"], { STUB_SIGNALS: "1" });
    expect(run.status, run.err).toBe(0);
    changed();
  });

  it("says what not to do on a machine without setsid", () => {
    stub("setsid", "exit 1\n");
    const run = spawnSync("sh", [join(install, "scripts/rotate.sh"), "database-passwords"], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        HOME: folder,
        WORLD: world,
        INSTALL: install,
        STUB_GATEWAY: "sftp-gateway",
      },
    });
    rmSync(join(bin, "setsid"));
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain("do not press Ctrl-C, nor close this terminal");
  });

  it("keeps the number of containers of each service, whatever Compose had stopped", () => {
    const counts = () => Number(read(world, "workers"));
    for (const args of [["database-passwords"], ["service-secret"], ["sealing-keys"]]) {
      const fresh = snapshot();
      const { steps } = rotate(args);
      for (let step = 1; step <= steps; step++) {
        fresh();
        rotate(args, { STOP_AT: String(step) });
        if (counts() === 5) continue;
        expect(rotate(args).status).toBe(0);
        expect(counts(), `${args} stopped at step ${step}`).toBe(5);
      }
      fresh();
    }
    // The last of them has no secret under way, and is taken up like the others.
    expect(rotate(["sealing-keys"]).status).toBe(0);
    const finish = ["sealing-keys", "--finish", "--old-keys-kept"];
    const sealed = snapshot();
    const { steps } = rotate(finish);
    for (let step = 1; step <= steps; step++) {
      sealed();
      rotate(finish, { STOP_AT: String(step) });
      expect(rotate(finish).status).toBe(0);
      expect(counts(), `--finish stopped at step ${step}`).toBe(5);
      nothingLeft();
    }
    // What a run of before counted says nothing to another one.
    writeFileSync(join(install, ".rotation/replicas"), "worker=9\n");
    expect(rotate(["service-secret"]).status).toBe(0);
    expect(counts()).toBe(5);
    const blind = rotate(["database-passwords"], { STUB_PS_FAILS: "1" });
    expect(blind.status).toBe(1);
    expect(blind.err).toContain("cannot count the containers of worker");
  });

  it("finishes the work after being killed at any step", () => {
    killedAtEachStep(
      snapshot(),
      ["database-passwords"],
      () => {
        // .env is whole, and what the services run with is still known to PostgreSQL, unless the
        // change is under way, which the next run finishes.
        for (const name of Object.values(ROLES)) expect(setting(name)).toBeTruthy();
        const now = roles();
        for (const service of ["api", "worker", "connectors"]) {
          const name = `LIBREDI_${service.toUpperCase()}_DB_PASSWORD`;
          const works =
            setting(name, join(world, "running", service)) === now[`libredi_${service}_login`];
          expect(works || existsSync(join(install, ".rotation/database-passwords"))).toBe(true);
        }
      },
      changed,
    );
  });

  it.each([
    ["libredi", "of the owner"],
    ["libredi_worker_login", "of libredi_worker_login"],
    ["sftpgo", "of sftpgo"],
  ])("does not end well while the old password of %s is still taken", (role, named) => {
    const run = rotate(["database-passwords"], { STUB_STILL: role, STUB_GATEWAY: "1" });
    expect(run.status).toBe(1);
    expect(run.err).toContain(`the old password ${named} still logs in`);
    expect(rotate(["database-passwords"], { STUB_GATEWAY: "1" }).status).toBe(0);
    nothingLeft();
  });

  it("goes on with the same passwords once what stopped it is fixed", () => {
    const failed = rotate(["database-passwords"], { STUB_UP_FAILS: "1" });
    expect(failed.status).toBe(1);
    expect(failed.err).toContain("no space left on device");
    expect(failed.err).toContain("run the same command again");
    const before = roles();
    expect(rotate(["database-passwords"]).status).toBe(0);
    expect(roles()).toEqual(before);
    changed();
  });

  it("changes nothing when PostgreSQL refuses, and .env can be put right by running it again", () => {
    const before = roles();
    const failed = rotate(["database-passwords"], { STUB_ALTER_FAILS: "1" });
    expect(failed.status).toBe(1);
    expect(failed.err).toContain("ERROR:  disk full");
    expect(roles()).toEqual(before);
    expect(rotate(["database-passwords"]).status).toBe(0);
    changed();
  });

  it("starts again from nothing on a file that a power cut left without its end", () => {
    mkdirSync(join(install, ".rotation/work.stale"), { recursive: true });
    writeFileSync(join(install, ".rotation/work.stale/secret"), "x");
    writeFileSync(
      join(install, ".rotation/database-passwords"),
      "POSTGRES_PASSWORD=abc\nLIBREDI_A",
    );
    const run = rotate(["database-passwords"]);
    expect(run.status, run.err).toBe(0);
    expect(run.out).not.toContain("Going on");
    changed();
  });

  it("never sets an empty password", () => {
    const before = [read(install, ".env"), read(world, "roles")];
    stub("od", "exit 1\n");
    const run = rotate(["database-passwords"]);
    rmSync(join(bin, "od"));
    expect(run.status).toBe(1);
    expect(run.err).toContain("cannot make a secret");
    expect([read(install, ".env"), read(world, "roles")]).toEqual(before);
    nothingLeft();
  });

  it("refuses to start when it could not finish", () => {
    for (const [env, said] of [
      [{ STUB_DB_DOWN: "1" }, "PostgreSQL does not answer"],
      [{ LIBREDI_WORKER_DB_PASSWORD: "x" }, "LIBREDI_WORKER_DB_PASSWORD is set in this shell"],
      [{ STUB_GATEWAY: "", STUB_STRAY_GATEWAY: "1" }, "set COMPOSE_PROFILES in .env first"],
    ] as const) {
      const before = read(install, ".env");
      const run = rotate(["database-passwords"], { ...env });
      expect(run.status).toBe(1);
      expect(run.err).toContain(said);
      expect(read(install, ".env")).toBe(before);
      nothingLeft();
    }
  });
});

describe("scripts/rotate.sh service-secret", () => {
  it("changes it for both services, and finishes after being killed at any step", () => {
    killedAtEachStep(
      snapshot(),
      ["service-secret"],
      () => {
        // The two that run always share one secret: `up` starts both.
        expect(setting("CONNECTORS_API_SECRET", join(world, "running/api"))).toBe(
          setting("CONNECTORS_API_SECRET", join(world, "running/connectors")),
        );
      },
      () => {
        const secret = setting("CONNECTORS_API_SECRET");
        expect(secret).toMatch(/^[0-9a-f]{64}$/);
        expect(setting("CONNECTORS_API_SECRET", join(world, "running/api"))).toBe(secret);
        nothingLeft();
      },
    );
  });
});

describe("scripts/rotate.sh service-secret, at the end", () => {
  it("does not end well while the old secret is still taken", () => {
    const run = rotate(["service-secret"], { STUB_OLD_ANSWER: "400" });
    expect(run.status).toBe(1);
    expect(run.err).toContain("the connectors answered 400 to the old secret, and not 401");
    expect(rotate(["service-secret"]).status).toBe(0);
    nothingLeft();
  });
});

describe("scripts/rotate.sh connectors-token", () => {
  const tokens = () => JSON.parse(read(world, "tokens.json")) as Record<string, unknown>[];
  const inUse = () => read(world, "running/token").split("_")[1];

  it("gives the connectors a token like theirs, then revokes the old one", () => {
    const run = rotate(["connectors-token"]);
    expect(run.status, run.err).toBe(0);
    expect(JSON.parse(read(world, "asked.json"))).toEqual({
      name: "connectors intake",
      role: "operator",
      environments: ["test", "production"],
      expiresInDays: 200,
    });
    expect(tokens().find((t) => t["id"] === "00000000000000aa")?.["revokedAt"]).toBe("now");
    expect(read(install, "config/secrets/intake-token")).toMatch(
      /^libredi_[0-9a-f]{16}_NewSecret\w+$/,
    );
    expect(statSync(join(install, "config/secrets/intake-token")).mode & 0o777).toBe(0o600);
    expect(run.out + run.err + read(world, "argv")).not.toMatch(/NewSecret|ooooo|aaaaa/);
    nothingLeft();
  });

  it("never leaves the connectors with a token that the api refuses, killed at any step", () => {
    killedAtEachStep(
      snapshot(),
      ["connectors-token"],
      () => {
        const active = tokens()
          .filter((t) => t["revokedAt"] === null)
          .map((t) => t["id"]);
        expect(active).toContain(inUse());
        expect(active).toContain(read(install, "config/secrets/intake-token").split("_")[1]);
      },
      () => {
        expect(tokens().find((t) => t["id"] === inUse())?.["revokedAt"]).toBeNull();
        expect(tokens().find((t) => t["id"] === "00000000000000aa")?.["revokedAt"]).toBe("now");
        nothingLeft();
      },
    );
  });

  it("ends when the file of the old token had a space after it", () => {
    writeFileSync(join(install, "config/secrets/intake-token"), `${OLD_TOKEN} \n`);
    const run = rotate(["connectors-token"]);
    expect(run.status, run.err).toBe(0);
    nothingLeft();
  });

  it("keeps the old token when the api does not take the new one", () => {
    const run = rotate(["connectors-token"], { STUB_REFUSED: "1" });
    expect(run.status).toBe(1);
    expect(run.err).toContain("the api does not take the files of the connectors: intake/test");
    expect(tokens().find((t) => t["id"] === "00000000000000aa")?.["revokedAt"]).toBeNull();
  });

  it("leaves the token in use when it cannot read the new one, or what the connectors say", () => {
    const odd = rotate(["connectors-token"], { STUB_ODD_ANSWER: "1" });
    expect(odd.status).toBe(1);
    expect(odd.err).toContain("the one in use stays");
    expect(read(install, "config/secrets/intake-token")).toBe(OLD_TOKEN);
    nothingLeft();
    expect(rotate(["connectors-token"], { STUB_API_PORT: "" }).err).toContain(
      "the api has no port on this machine",
    );
    const silent = rotate(["connectors-token"], { STUB_NO_CHECK: "1" });
    expect(silent.status).toBe(1);
    expect(silent.err).toContain("the folder /drop does not exist");
    expect(tokens().find((t) => t["id"] === "00000000000000aa")?.["revokedAt"]).toBeNull();
  });

  it("says what it needs", () => {
    rmSync(join(install, "first-admin-token"));
    expect(rotate(["connectors-token"]).err).toContain("give one with --token-file");
    writeFileSync(join(folder, "viewer"), OLD_TOKEN);
    expect(rotate(["connectors-token", "--token-file", join(folder, "viewer")]).err).toContain(
      "is not an admin's",
    );
    writeFileSync(join(install, "first-admin-token"), "not a token\n");
    expect(rotate(["connectors-token"]).err).toContain("does not hold an api token");
    writeFileSync(
      join(install, "config/connectors/connectors.json"),
      JSON.stringify({ intake: { token: { env: "TOKEN" } } }),
    );
    expect(rotate(["connectors-token"]).err).toContain("do not take their token from a file");
  });
});

describe("scripts/rotate.sh sealing-keys", () => {
  const ids = (list = "") => list.split(",").map((entry) => entry.split(":")[0] as string);
  const sealed = () => read(world, "sealed").trim().split("\n");

  it("seals every stored secret to a new key, and keeps the old one until --finish", () => {
    const run = rotate(["sealing-keys"]);
    expect(run.status, run.err).toBe(0);
    const [id, ...old] = ids(setting("LIBREDI_SEAL_PRIVATE_KEYS"));
    expect(id).toMatch(/^\d{4}-\d\d-\d\d$/);
    expect(old).toEqual(["2026-01"]);
    expect(sealed()).toEqual([id, id, id]);
    const key = (setting("LIBREDI_SEAL_PRIVATE_KEYS") as string)
      .split(",")[0]
      ?.split(":")[1] as string;
    expect(Buffer.from(key, "base64")).toHaveLength(32);
    expect(run.out + run.err + read(world, "argv")).not.toContain(key);

    const early = rotate(["sealing-keys", "--finish"]);
    expect(early.status).toBe(1);
    expect(early.err).toContain("that only the old keys open (2026-01)");
    expect(ids(setting("LIBREDI_SEAL_PRIVATE_KEYS"))).toEqual([id, "2026-01"]);

    expect(rotate(["sealing-keys", "--finish", "--old-keys-kept"]).status).toBe(0);
    expect(ids(setting("LIBREDI_SEAL_PRIVATE_KEYS"))).toEqual([id]);
    // Stopped after it wrote .env, it starts the services again all the same.
    writeFileSync(join(world, "argv"), "");
    expect(rotate(["sealing-keys", "--finish", "--old-keys-kept"]).out).toContain("Nothing to do");
    expect(read(world, "argv")).toContain("compose up --detach --wait");

    // A second one on the same day has an id of its own.
    expect(rotate(["sealing-keys"]).status).toBe(0);
    expect(ids(setting("LIBREDI_SEAL_PRIVATE_KEYS"))).toEqual([`${id}-2`, id]);
  });

  it("leaves every stored secret open to the connectors, killed at any step", () => {
    killedAtEachStep(
      snapshot(),
      ["sealing-keys"],
      () => {
        const inEnv = ids(setting("LIBREDI_SEAL_PRIVATE_KEYS"));
        const held = ids(setting("LIBREDI_SEAL_PRIVATE_KEYS", join(world, "running/connectors")));
        for (const id of sealed()) {
          expect(inEnv).toContain(id);
          expect(held).toContain(id);
        }
        // What the api seals from now on opens too, before and after the next start.
        expect(inEnv[0]).toBe(ids(setting("LIBREDI_SEAL_PUBLIC_KEY"))[0]);
        expect(held).toContain(
          ids(setting("LIBREDI_SEAL_PUBLIC_KEY", join(world, "running/api")))[0],
        );
      },
      () => {
        const [id, ...old] = ids(setting("LIBREDI_SEAL_PRIVATE_KEYS"));
        expect(sealed()).toEqual([id, id, id]);
        expect(old).toEqual(["2026-01"]);
        nothingLeft();
      },
    );
  });

  it("does not remove an old key that a stored secret still needs", () => {
    expect(rotate(["sealing-keys"], { STUB_REWRAP_FAILS: "1" }).err).toContain(
      "could not be sealed again",
    );
    const unfinished = rotate(["sealing-keys", "--finish", "--old-keys-kept"]);
    expect(unfinished.status).toBe(1);
    expect(unfinished.err).toContain("the new key is not in place yet");
    expect(rotate(["sealing-keys"]).status).toBe(0);
    writeFileSync(join(world, "sealed"), `${read(world, "sealed")}2026-01\n`);
    const needed = rotate(["sealing-keys", "--finish", "--old-keys-kept"]);
    expect(needed.status).toBe(1);
    expect(needed.err).toContain("1 stored secrets are sealed to another key");
    expect(ids(setting("LIBREDI_SEAL_PRIVATE_KEYS"))).toContain("2026-01");
  });
});

describe("scripts/rotate.sh backup-key", () => {
  const recipients = join(folder, "recipients.txt");
  const added = join(folder, "new.pub");
  const backups = join(folder, "backups");
  beforeEach(() => {
    writeFileSync(recipients, "# The keys of the backups\nage1old");
    writeFileSync(added, "# public key\nage1pq1new\n");
    rmSync(backups, { recursive: true, force: true });
    mkdirSync(join(backups, "b1"), { recursive: true });
  });
  const backup = (...keys: string[]) =>
    writeFileSync(
      join(backups, "b1/backup.txt"),
      `created: 2030-01-01T00:00:00Z\nencryption: age, to the public keys:\n${keys.map((k) => `  ${k}\n`).join("")}signed by: nobody\n`,
    );

  it("adds a key, then removes the old one once a backup opens with the new one", () => {
    const add = ["backup-key", "--recipients", recipients, "--add", added];
    const remove = [
      "backup-key",
      "--recipients",
      recipients,
      "--remove",
      "age1old",
      "--backups",
      backups,
    ];
    // The point-in-time recovery mounts this file: PostgreSQL has the one of before until it restarts.
    expect(rotate(add, { STUB_MOUNTED: recipients }).out).toContain(
      "PostgreSQL reads this file too (point-in-time recovery)",
    );
    expect(read(recipients)).toBe("# The keys of the backups\nage1old\nage1pq1new\n");
    expect(rotate(add).out).toContain("has this key already");

    backup("age1old");
    const early = rotate(remove);
    expect(early.status).toBe(1);
    expect(early.err).toContain("not encrypted to a key that stays: make a backup first");
    expect(read(recipients)).toContain("age1old");

    backup("age1old", "age1pq1new");
    expect(rotate(remove).status).toBe(0);
    expect(read(recipients)).toBe("# The keys of the backups\nage1pq1new\n");
  });

  it("refuses what would leave the backups without a key that opens them", () => {
    const last = rotate([
      "backup-key",
      "--recipients",
      recipients,
      "--remove",
      "age1old",
      "--backups",
      backups,
    ]);
    expect(last.err).toContain("it is the only key");
    for (const [held, said] of [
      ["age1Wrong!", "age does not take these keys"],
      ["ssh-ed25519 AAAA", "does not hold an age public key"],
      ["age1a\nage1b", "must hold one public key"],
      [`AGE-SECRET-${"KEY-"}1XX`, "holds a private key"],
    ] as const) {
      writeFileSync(added, `${held}\n`);
      const run = rotate(["backup-key", "--recipients", recipients, "--add", added]);
      expect(run.status).toBe(1);
      expect(run.err).toContain(said);
      expect(read(recipients)).toBe("# The keys of the backups\nage1old");
    }
  });
});

describe("scripts/rotate.sh sftp-host-keys", () => {
  const recorded = () => read(install, "config/sftp-host-keys");

  it("prepares new keys, switches to them, and goes back", () => {
    const prepared = rotate(["sftp-host-keys", "--prepare"]);
    expect(prepared.status, prepared.err).toBe(0);
    expect(keysIn(join(world, "presented"))).toEqual(keysIn(ORIGINAL_KEYS));
    expect(keysIn(join(world, "keys"))).toEqual(keysIn(ORIGINAL_KEYS));
    const next = read(install, "config/sftp-host-keys.next");
    expect(next.match(/SHA256:/g)).toHaveLength(3);
    expect(prepared.out).toContain(next.split("\n")[0] as string);
    // Again, as after a run that was stopped: the same ones, with what to send to the partners.
    rmSync(join(install, "config/sftp-host-keys.next"));
    const again = rotate(["sftp-host-keys", "--prepare"]);
    expect(again.status, again.err).toBe(0);
    expect(again.out).toContain("prepared already");
    expect(read(install, "config/sftp-host-keys.next")).toBe(next);

    const switched = rotate(["sftp-host-keys", "--switch"]);
    expect(switched.status, switched.err).toBe(0);
    expect(recorded()).toBe(next);
    expect(existsSync(join(install, "config/sftp-host-keys.next"))).toBe(false);
    const fresh = keysIn(join(world, "presented"));
    expect(fresh).not.toEqual(keysIn(ORIGINAL_KEYS));
    for (const name of KEYS) expect(statSync(join(world, "keys", name)).mode & 0o777).toBe(0o600);
    expect(rotate(["sftp-host-keys", "--switch"]).err).toContain("no new keys are prepared");

    expect(rotate(["sftp-host-keys", "--back"]).status).toBe(0);
    expect(keysIn(join(world, "presented"))).toEqual(keysIn(ORIGINAL_KEYS));
    expect(keysIn(join(world, "keys/previous"))).toEqual(fresh);
  });

  it("forgets prepared keys with --cancel, and has nothing to go back to at first", () => {
    expect(rotate(["sftp-host-keys", "--back"]).err).toContain("there are no keys before these");
    rotate(["sftp-host-keys", "--prepare"]);
    expect(rotate(["sftp-host-keys", "--cancel"]).status).toBe(0);
    expect(existsSync(join(world, "keys/next"))).toBe(false);
    expect(keysIn(join(world, "keys"))).toEqual(keysIn(ORIGINAL_KEYS));
  });

  it("keeps the keys in use whole, killed at any step of --switch and of --back", () => {
    expect(rotate(["sftp-host-keys", "--prepare"]).status).toBe(0);
    const fresh = keysIn(join(world, "keys/next"));
    const whole = (allowed: string[][]) => () => {
      // Each key is an old one or a new one, never a part of one, and the gateway that runs still
      // presents a set it was given.
      keysIn(join(world, "keys")).forEach((key, i) => {
        expect(allowed.map((set) => set[i])).toContain(key);
      });
      expect(allowed).toContainEqual(keysIn(join(world, "presented")));
    };
    const original = keysIn(ORIGINAL_KEYS);
    killedAtEachStep(snapshot(), ["sftp-host-keys", "--switch"], whole([original, fresh]), () => {
      expect(keysIn(join(world, "presented"))).toEqual(fresh);
      expect(keysIn(join(world, "keys/previous"))).toEqual(original);
      expect(existsSync(join(world, "keys/next"))).toBe(false);
    });
    killedAtEachStep(
      snapshot(),
      ["sftp-host-keys", "--back"],
      whole([original, fresh]),
      () => {
        expect(keysIn(join(world, "presented"))).toEqual(original);
        expect(keysIn(join(world, "keys/previous"))).toEqual(fresh);
        nothingLeft();
      },
      24,
    );
  });

  it("returns to the old keys from a switch stopped anywhere, itself stopped anywhere", () => {
    expect(rotate(["sftp-host-keys", "--prepare"]).status).toBe(0);
    const fresh = keysIn(join(world, "keys/next"));
    const prepared = snapshot();
    const original = keysIn(ORIGINAL_KEYS);
    const { steps } = rotate(["sftp-host-keys", "--switch"]);
    for (let step = 1; step <= steps; step += 2) {
      prepared();
      rotate(["sftp-host-keys", "--switch"], { STOP_AT: String(step) });
      const back = rotate(["sftp-host-keys", "--back"]);
      // Before the first key was replaced there is nothing to return from, and it says so.
      if (back.status !== 0) expect(back.err, `step ${step}`).toContain("--cancel them first");
      else nothingLeft();
      expect(keysIn(join(world, "presented")), `step ${step}`).toEqual(original);
      expect(keysIn(join(world, "keys")), `step ${step}`).toEqual(original);
    }
    prepared();
    const failed = rotate(["sftp-host-keys", "--switch"], { STUB_SFTP_PORT: "" });
    expect(failed.err).toContain("no port on this machine to check");
    expect(failed.err).toContain("(or --back, which undoes it)");
    killedAtEachStep(
      snapshot(),
      ["sftp-host-keys", "--back"],
      () => {
        expect([original, fresh]).toContainEqual(keysIn(join(world, "presented")));
      },
      () => {
        expect(keysIn(join(world, "presented"))).toEqual(original);
        expect(keysIn(join(world, "keys"))).toEqual(original);
        expect(keysIn(join(world, "keys/next"))).toEqual(fresh);
        nothingLeft();
      },
    );
    const later = rotate(["sftp-host-keys", "--switch"]);
    expect(later.status, later.err).toBe(0);
    expect(keysIn(join(world, "presented"))).toEqual(fresh);
  });

  it("removes the keys before the last switch when told to, once it has ended", () => {
    rotate(["sftp-host-keys", "--prepare"]);
    expect(rotate(["sftp-host-keys", "--forget-previous"]).err).toContain("no keys before these");
    expect(rotate(["sftp-host-keys", "--switch"], { STUB_SFTP_PORT: "" }).status).toBe(1);
    expect(rotate(["sftp-host-keys", "--forget-previous"]).err).toContain("did not end");
    expect(rotate(["sftp-host-keys", "--switch"]).status).toBe(0);
    const fresh = keysIn(join(world, "presented"));
    const forgotten = rotate(["sftp-host-keys", "--forget-previous"]);
    expect(forgotten.status, forgotten.err).toBe(0);
    expect(existsSync(join(world, "keys/previous"))).toBe(false);
    expect(keysIn(join(world, "keys"))).toEqual(fresh);
    expect(rotate(["sftp-host-keys", "--back"]).err).toContain("there are no keys before these");
  });

  it("never does the opposite of what it is asked", () => {
    rotate(["sftp-host-keys", "--prepare"]);
    rotate(["sftp-host-keys", "--switch"]);
    expect(rotate(["sftp-host-keys", "--back"], { STUB_SFTP_PORT: "" }).status).toBe(1);
    for (const action of ["--switch", "--prepare", "--cancel"]) {
      const run = rotate(["sftp-host-keys", action]);
      expect(run.status).toBe(1);
      expect(run.err).toContain("--back goes on with it");
    }
    expect(rotate(["sftp-host-keys", "--back"]).status).toBe(0);
    expect(keysIn(join(world, "presented"))).toEqual(keysIn(ORIGINAL_KEYS));
  });

  it("says what it could not read or check, and not that there are no keys", () => {
    for (const action of ["--prepare", "--switch", "--back"]) {
      const run = rotate(["sftp-host-keys", action], { STUB_NO_VOLUME: "1" });
      expect(run.status).toBe(1);
      expect(run.err).toContain("host keys: Error response from daemon: no such image");
    }
    rotate(["sftp-host-keys", "--prepare"]);
    copyFileSync(join(ORIGINAL_KEYS, "id_rsa.pub"), join(world, "wrong.pub"));
    const wrong = rotate(["sftp-host-keys", "--switch"], { STUB_WRONG_KEYS: "1" });
    expect(wrong.status).toBe(1);
    expect(wrong.err).toContain("does not present the keys put in place");
  });
});

describe("scripts/rotate.sh", () => {
  it("refuses a wrong use before it touches anything, and explains itself", () => {
    for (const args of [
      [],
      ["passwords"],
      ["service-secret", "sealing-keys"],
      ["service-secret", "--finish"],
      ["sealing-keys", "--old-keys-kept"],
      ["database-passwords", "--token-file", "x"],
      ["connectors-token", "--token-file", "/nowhere"],
      ["backup-key"],
      ["backup-key", "--recipients", "/nowhere", "--add", "/nowhere"],
      ["backup-key", "--recipients", join(install, ".env"), "--remove", "age1x"],
      ["sftp-host-keys"],
      ["sftp-host-keys", "--prepare", "--switch"],
      ["service-secret", "--switch"],
    ]) {
      const run = rotate(args);
      expect(run.status, args.join(" ")).toBe(2);
      expect(run.err).toMatch(/^rotate: .*\nUsage: /);
    }
    expect(read(install, ".env")).toContain("CONNECTORS_API_SECRET=old-service-secret");
    const help = rotate(["--help"]);
    expect(help.status).toBe(0);
    expect(help.out).toContain("scripts/rotate.sh sealing-keys --finish --old-keys-kept");
    expect(help.out).not.toContain("shellcheck");
  });

  it("refuses a .env that is a link, whose file would keep the old secrets", () => {
    const real = join(folder, "env-elsewhere");
    copyFileSync(join(install, ".env"), real);
    rmSync(join(install, ".env"));
    symlinkSync(real, join(install, ".env"));
    const run = rotate(["service-secret"]);
    expect(run.status).toBe(1);
    expect(run.err).toContain(".env is a link");
    expect(read(real)).toContain("CONNECTORS_API_SECRET=old-service-secret");
  });

  it("removes the secrets that a run that was killed left in files", () => {
    mkdirSync(join(install, ".rotation/work.old"), { recursive: true });
    writeFileSync(join(install, ".env.new"), "A=secret\n");
    expect(rotate(["service-secret"]).status).toBe(0);
    nothingLeft();
  });

  it("runs one rotation at a time", () => {
    mkdirSync(join(install, ".rotation"));
    writeFileSync(join(install, ".rotation/lock"), "");
    const run = spawnSync(
      "flock",
      [join(install, ".rotation/lock"), "sh", join(install, "scripts/rotate.sh"), "service-secret"],
      {
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          WORLD: world,
          INSTALL: install,
          STUB_GATEWAY: "",
        },
      },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("another rotation is running");
  });
});
