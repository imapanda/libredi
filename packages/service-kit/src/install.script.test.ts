import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/*
 * scripts/install.sh with stand-ins for docker, curl and uname: its options, its prerequisites, its
 * dry run and what it does with a folder that is already there. The real install, on a fresh
 * machine, is scripts/test-install.sh (CI: install.yml).
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const script = join(root, "scripts/install.sh");
const folder = mkdtempSync(join(tmpdir(), "libredi-install-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
mkdirSync(bin);

function executable(name: string, body: string): void {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

// Records every call; answers the version questions from STUB_* variables. cosign, which checks the
// signatures, runs in a container: it refuses the image named STUB_UNSIGNED, and says the digest
// behind the tag as cosign does, or what STUB_COSIGN_OUTPUT holds.
executable(
  "docker",
  `echo "docker $*" >>"$CALLS"
case "$*" in
  "run "*" verify-blob "*)
    [ -z "\${STUB_COSIGN_STATUS:-}" ] || echo "stub cosign: no" >&2
    exit "\${STUB_COSIGN_STATUS:-0}" ;;
  "run "*" verify ghcr.io/"*)
    image=\${*#* verify ghcr.io/imapanda/libredi-}; image=\${image%%:*}
    if [ "$image" = "\${STUB_UNSIGNED:-}" ]; then echo "stub cosign: no signature on $image" >&2; exit 1; fi
    digest=$(printf %s "$image" | sha256sum | cut -d ' ' -f 1)
    entry="{\\"critical\\":{\\"image\\":{\\"docker-manifest-digest\\":\\"sha256:$digest\\"}}}"
    printf '%s\\n' "\${STUB_COSIGN_OUTPUT-[$entry,$entry]}" ;;
  "compose pull"*)
    echo "pull LIBREDI_VERSION=\${LIBREDI_VERSION:-} api=\${LIBREDI_DIGEST_API:-}" >>"$CALLS"
    if [ -f .env ]; then sed 's/^/.env at the pull: /' .env >>"$CALLS"; fi ;;
  "version --format {{.Server.Version}}") [ -n "\${STUB_NO_DOCKER:-}" ] && exit 1; echo "\${STUB_DOCKER:-29.1.3}" ;;
  "compose version --short") echo "\${STUB_COMPOSE:-2.40.3}" ;;
  # A database of the first migration.
  *libredi_migrations.applied*) echo 1 ;;
  # Images from before migrate --plan.
  "compose config --images migrate") echo ghcr.io/imapanda/libredi-api:stub ;;
  *"--entrypoint grep "*) exit 1 ;;
esac
exit 0`,
);
executable(
  "curl",
  `echo "curl $*" >>"$CALLS"
case "$*" in
  *api.github.com*) [ -n "\${STUB_LATEST:-}" ] || exit 22; printf '{\\n  "tag_name": "%s",\\n  "name": "x"\\n}\\n' "$STUB_LATEST" ;;
  */releases/download/*)
    # The files of a release, from the folder STUB_RELEASE: --output <file> <url>.
    out=""; url=""
    while [ "$#" -gt 0 ]; do
      case "$1" in --output) out=$2; shift ;; https://*) url=$1 ;; esac
      shift
    done
    [ -f "$STUB_RELEASE/\${url##*/}" ] || exit 22
    cp "$STUB_RELEASE/\${url##*/}" "$out" ;;
esac
exit 0`,
);
executable(
  "uname",
  `case "$1" in -s) echo "\${STUB_UNAME_S:-Linux}" ;; -m) echo "\${STUB_UNAME_M:-x86_64}" ;; esac`,
);

function install(args: string[], env: Record<string, string> = {}, extraPath = "") {
  const calls = join(folder, `calls-${Math.random().toString(36).slice(2)}`);
  writeFileSync(calls, "");
  const result = spawnSync("sh", [script, ...args], {
    encoding: "utf8",
    cwd: folder,
    env: {
      PATH: `${extraPath}${bin}:${process.env["PATH"] ?? ""}`,
      HOME: folder,
      CALLS: calls,
      ...env,
    },
  });
  return {
    status: result.status,
    out: result.stdout,
    err: result.stderr,
    calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
  };
}

/** The calls that change something: anything but the questions about versions. */
function changes(calls: string[]): string[] {
  return calls.filter(
    (call) =>
      !/^docker (version|compose version|ps --all|volume ls)|^curl .*api\.github/.test(call),
  );
}

describe("scripts/install.sh", () => {
  it("checks the prerequisites and stops there with --check", () => {
    const ok = install(["--check"]);
    expect([ok.status, ok.err]).toEqual([0, ""]);
    expect(ok.out).toContain("Docker 29.1.3, Compose 2.40.3");
    expect(ok.out).toContain("Everything Libredi needs is here.");
    expect(changes(ok.calls)).toEqual([]);
  });

  it.each([
    [{ STUB_DOCKER: "27.5.1" }, "Docker 27.5.1 is too old: Libredi needs Docker Engine 28"],
    [{ STUB_COMPOSE: "2.20.3" }, "Docker Compose 2.20.3 is too old: Libredi needs 2.24"],
    [{ STUB_NO_DOCKER: "1" }, "cannot talk to Docker"],
    [{ STUB_UNAME_S: "Darwin" }, "this script installs on Linux"],
    [{ STUB_UNAME_M: "riscv64" }, "unsupported processor riscv64"],
  ])("refuses a machine without what it needs (%o)", (env, message) => {
    const result = install(["--check"], env);
    expect(result.status).toBe(1);
    expect(result.err).toContain(message);
  });

  it.each([
    [["--port", "0"], "--port must be between 1 and 65535"],
    [["--port", "80a"], "--port expects a number"],
    [["--version", "1.0"], "--version expects a release such as v1.0.0"],
    [["--version", "v1.0.0;id"], "--version expects a release"],
    [["--domain", "edi example.org"], "--domain expects a host name"],
    [["--domain", "localhost"], "--domain expects a host name"],
    [["--email", "ops@example.org\nacme_ca http://x"], "--email expects an address"],
    [["--build"], "--build needs --source"],
    [["--source", "/nowhere"], "is not a checkout of Libredi"],
    [["--source", root], "--source needs --build, --images <tag>, or a --version"],
    [["--dir", "/"], "--dir must name a folder"],
  ])("refuses the options %j before it does anything", (args, message) => {
    const result = install(args);
    expect(result.status).toBe(1);
    expect(result.err).toContain(message);
    expect(result.calls).toEqual([]);
  });

  it("refuses an option it does not know", () => {
    const result = install(["--yes"]);
    expect(result.status).toBe(2);
    expect(result.err).toContain("unknown argument --yes");
  });

  it("says what it would do with --dry-run, and changes nothing", () => {
    const dir = join(folder, "dry");
    const result = install([
      "--source",
      root,
      "--build",
      "--dir",
      dir,
      "--domain",
      "EDI.Example.org",
      "--email",
      "ops@example.org",
      "--sftp",
      "--dry-run",
    ]);
    expect([result.status, result.err]).toEqual([0, ""]);
    expect(existsSync(dir)).toBe(false);
    expect(changes(result.calls)).toEqual([]);
    for (const line of [
      `would copy the files of ${root} into ${dir}`,
      "would run scripts/init-env.sh",
      "would set SFTPGO_DB_PASSWORD in .env",
      "would set LIBREDI_DOMAIN in .env",
      "would set LIBREDI_TLS_BIND in .env",
      "would write tls-extra.caddy",
      "would set COMPOSE_PROFILES in .env",
      `would run: docker compose up --build --detach --wait --wait-timeout 900, in ${dir}`,
      `would create an admin token (test and production, 90 days) into ${dir}/first-admin-token`,
      "Dry run: nothing was changed.",
    ]) {
      expect(result.out).toContain(line);
    }
  });

  it("installs the latest release by default, and its published images", () => {
    const dir = join(folder, "latest");
    const result = install(["--dir", dir, "--dry-run"], { STUB_LATEST: "v1.2.3" });
    expect(result.status).toBe(0);
    expect(result.out).toContain(
      "would download https://github.com/imapanda/libredi/releases/download/v1.2.3/libredi-1.2.3.tar.gz, check it against SHA256SUMS and its signature,",
    );
    expect(result.out).toContain("would set LIBREDI_VERSION in .env");
    expect(result.out).toContain("Pulling the images 1.2.3 of Libredi from ghcr.io/imapanda");
    expect(result.out).toContain(`would run: docker compose pull --quiet, in ${dir}`);
  });

  it("runs the published images of a tag with the files of a checkout", () => {
    const dir = join(folder, "images");
    const result = install(["--source", root, "--images", "edge", "--dir", dir, "--dry-run"]);
    expect([result.status, result.err]).toEqual([0, ""]);
    expect(result.out).toContain("would set LIBREDI_VERSION in .env");
    expect(result.out).toContain("Pulling the images edge of Libredi from ghcr.io/imapanda");
    for (const [args, message] of [
      [["--images", "edge"], "--images goes with --source"],
      [["--source", root, "--images", "edge", "--build"], "--images goes with --source"],
      [["--source", root, "--images", "edge;id"], "--images expects a tag of the images"],
      [["--source", root, "--images", "-rf"], "--images expects a tag of the images"],
    ] as const) {
      const refused = install([...args, "--dir", dir, "--dry-run"]);
      expect([refused.status, refused.calls]).toEqual([1, []]);
      expect(refused.err).toContain(message);
    }
  });

  it("asks for a --version while there is no release", () => {
    const result = install(["--dir", join(folder, "none"), "--dry-run"]);
    expect(result.status).toBe(1);
    expect(result.err).toContain("no release found: choose one with --version");
  });

  it("refuses a folder that holds something else, and another version without --upgrade", () => {
    const other = join(folder, "other");
    mkdirSync(other);
    writeFileSync(join(other, "notes.txt"), "mine");
    const taken = install(["--dir", other, "--version", "v1.0.0", "--dry-run"]);
    expect(taken.status).toBe(1);
    expect(taken.err).toContain(`${other} exists and is not a Libredi installation`);

    const installed = join(folder, "installed");
    mkdirSync(installed);
    writeFileSync(join(installed, ".libredi-install"), "version=v1.0.0\nfrom=release\n");
    const newer = install(["--dir", installed, "--version", "v1.1.0", "--dry-run"]);
    expect(newer.status).toBe(1);
    expect(newer.err).toContain("Libredi v1.0.0 (release) is installed");
    expect(newer.err).toContain("run again with --upgrade");

    const again = install(["--dir", installed, "--version", "v1.0.0", "--dry-run"]);
    expect(again.status).toBe(0);
    expect(again.out).toContain("The files of Libredi v1.0.0 are already in");

    // The backup before an upgrade is encrypted (scripts/backup.sh): keys, or plaintext by choice.
    const unkeyed = install(["--dir", installed, "--version", "v1.1.0", "--upgrade", "--dry-run"]);
    expect(unkeyed.status).toBe(1);
    expect(unkeyed.err).toContain(
      "the upgrade from Libredi v1.0.0 (release) backs up first, encrypted: give --backup-recipients",
    );
    expect(changes(unkeyed.calls)).toEqual([]);

    const keys = join(folder, "backup-recipients.txt");
    writeFileSync(keys, "age1example\n");
    const upgrade = install(["--dir", installed, "--version", "v1.1.0", "--upgrade", "--dry-run"], {
      LIBREDI_BACKUP_RECIPIENTS: keys,
    });
    expect(upgrade.status).toBe(0);
    expect(upgrade.out).toContain(
      "Stopping the services that take files (api worker connectors), and backing up Libredi v1.0.0 (release)",
    );
    expect(upgrade.out).toContain(
      `would run: scripts/backup.sh --recipients ${keys} --out backups/before-v1.1.0-`,
    );

    const plaintext = install([
      "--dir",
      installed,
      "--version",
      "v1.1.0",
      "--upgrade",
      "--backup-plaintext",
      "--dry-run",
    ]);
    expect(plaintext.out).toContain("would run: scripts/backup.sh --plaintext --out backups/");
  });

  it("upgrades in the order of docs/upgrades.md, and keeps a pending backup", () => {
    const dir = join(folder, "upgrade-order");
    mkdirSync(dir);
    writeFileSync(
      join(dir, ".libredi-install"),
      "version=images:sha-1111111\nfrom=source\nstate=complete\n",
    );
    writeFileSync(
      join(dir, ".env"),
      "POSTGRES_PASSWORD=x\nCOMPOSE_PROFILES=tls,sftp\nLIBREDI_ADMIN_TOKEN=\n",
    );
    const args = ["--source", root, "--images", "sha-2222222", "--dir", dir, "--dry-run"];
    // Other images than the installed ones: an upgrade, with its backup.
    const refused = install(args);
    expect(refused.status).toBe(1);
    expect(refused.err).toContain("Libredi images:sha-1111111 (source) is installed");
    const upgrade = install([...args, "--upgrade", "--backup-plaintext"]);
    expect([upgrade.status, upgrade.err]).toEqual([0, ""]);
    const order = [
      `would copy the files of ${root} into ${dir}`,
      "would run the checks before an upgrade of the source",
      "would check the signature of each image sha-2222222, and run it by its digest",
      "Pulling the images sha-2222222, while Libredi images:sha-1111111 (source) runs",
      `would run: docker compose pull --quiet, in ${dir}`,
      "Stopping the services that take files (api worker connectors sftp-gateway)",
      `would run: docker compose stop api worker connectors sftp-gateway, in ${dir}`,
      "would run: scripts/backup.sh --plaintext --out backups/before-sha-2222222-",
      "Starting the stack",
    ].map((line) => upgrade.out.indexOf(line));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);

    // An upgrade whose backup was not taken yet: the next run takes it, without --upgrade.
    writeFileSync(
      join(dir, ".libredi-install"),
      "version=images:sha-2222222\nfrom=source\nstate=incomplete\nprevious=images:sha-1111111 (source)\n",
    );
    const unkeyed = install(args.filter((arg) => arg !== "--upgrade"));
    expect(unkeyed.status).toBe(1);
    expect(unkeyed.err).toContain(
      "the upgrade from Libredi images:sha-1111111 (source) backs up first",
    );
    const resumed = install([...args, "--backup-plaintext"]);
    expect(resumed.status).toBe(0);
    expect(resumed.out).toContain("and backing up Libredi images:sha-1111111 (source)");

    // Once the backup is taken, it is not taken again, unless its folder is gone.
    writeFileSync(
      join(dir, ".libredi-install"),
      "version=images:sha-2222222\nfrom=source\nstate=incomplete\nprevious=images:sha-1111111 (source)\nbackup=backups/before-x\n",
    );
    const gone = install([...args, "--backup-plaintext"]);
    expect(gone.out).toContain("and backing up Libredi images:sha-1111111 (source)");
    mkdirSync(join(dir, "backups", "before-x"), { recursive: true });
    const after = install(args);
    expect(after.status).toBe(0);
    expect(after.out).not.toContain("backing up");

    // Towards other images while it is under way: what it replaces, and its backup, stay.
    const elsewhere = ["--source", root, "--images", "sha-3333333", "--dir", dir, "--dry-run"];
    const unasked = install(elsewhere);
    expect(unasked.status).toBe(1);
    expect(unasked.err).toContain(
      "an upgrade of Libredi images:sha-1111111 (source) to images:sha-2222222 is under way",
    );
    const moved = install([...elsewhere, "--upgrade"]);
    expect([moved.status, moved.err]).toEqual([0, ""]);
    expect(moved.out).not.toContain("backing up");
  });

  it("keeps the files added to COMPOSE_FILE, shadow mode's first of all, at an upgrade", () => {
    const dir = join(folder, "upgrade-overlays");
    mkdirSync(dir);
    writeFileSync(
      join(dir, ".libredi-install"),
      "version=images:sha-1111111\nfrom=source\nstate=complete\n",
    );
    const upgrade = (composeFile: string, how = ["--images", "sha-2222222"]) => {
      writeFileSync(join(dir, ".env"), `POSTGRES_PASSWORD=x\nCOMPOSE_FILE=${composeFile}\n`);
      const args = ["--source", root, ...how, "--dir", dir, "--dry-run"];
      const result = install([...args, "--upgrade", "--backup-plaintext"]);
      expect([result.status, result.err]).toEqual([0, ""]);
      return result.out;
    };
    const overlays = "compose.shadow.yaml:compose.monitoring.yaml";
    // Nothing to change: the line is what this script writes.
    const kept = upgrade(`compose.yaml:compose.images.yaml:${overlays}:compose.override.yaml`);
    expect(kept).toContain("COMPOSE_FILE keeps compose.shadow.yaml compose.monitoring.yaml\n");
    expect(kept).not.toContain("would set COMPOSE_FILE in .env");
    // From a release to a build of the sources, and quoted by hand without compose.override.yaml.
    for (const [before, how] of [
      [`compose.yaml:compose.images.yaml:${overlays}:compose.override.yaml`, ["--build"]],
      [`"compose.yaml:compose.images.yaml:${overlays}"`, ["--images", "sha-2222222"]],
    ] as const) {
      const moved = upgrade(before, [...how]);
      expect(moved).toContain("COMPOSE_FILE keeps compose.shadow.yaml compose.monitoring.yaml\n");
      expect(moved).toContain("would set COMPOSE_FILE in .env");
    }
    // None added: nothing said, and nothing to change.
    const plain = upgrade("compose.yaml:compose.images.yaml:compose.override.yaml");
    expect(plain).not.toContain("COMPOSE_FILE");
  });

  it("refuses an older release than the one installed, unless asked", () => {
    const dir = join(folder, "downgrade");
    mkdirSync(dir);
    const installed = (version: string) =>
      writeFileSync(
        join(dir, ".libredi-install"),
        `version=${version}\nfrom=release\nstate=complete\n`,
      );
    const run = (version: string, ...more: string[]) =>
      install([
        "--dir",
        dir,
        "--version",
        version,
        "--upgrade",
        "--backup-plaintext",
        "--dry-run",
        ...more,
      ]);
    installed("v1.1.0");
    const older = run("v1.0.0");
    expect(older.status).toBe(1);
    expect(older.err).toContain("Libredi v1.1.0 is installed in");
    expect(older.err).toContain("and v1.0.0 is older");
    expect(run("v1.0.0", "--allow-downgrade").status).toBe(0);
    expect(run("v1.2.0").status).toBe(0);
    // The order of Semantic Versioning, pre-releases included.
    installed("v1.0.0");
    expect(run("v1.0.0-rc.1").status).toBe(1);
    installed("v1.0.0-rc.2");
    expect(run("v1.0.0-rc.10").status).toBe(0);
    expect(run("v1.0.0").status).toBe(0);
    expect(run("v1.0.0-rc.1").status).toBe(1);
    expect(run("v1.0.0-beta.9").status).toBe(1);
  });

  it("switches to the new version only once the old one is backed up and the backup checked", () => {
    const dir = join(folder, "switch-after-backup");
    mkdirSync(dir);
    writeFileSync(join(dir, ".libredi-install"), "version=v1.0.0\nfrom=release\nstate=complete\n");
    writeFileSync(
      join(dir, ".env"),
      "POSTGRES_PASSWORD=x\nLIBREDI_VERSION=1.0.0\nLIBREDI_ADMIN_TOKEN=\n",
    );
    const plaintext = install([
      "--dir",
      dir,
      "--version",
      "v1.1.0",
      "--upgrade",
      "--backup-plaintext",
      "--dry-run",
    ]);
    expect([plaintext.status, plaintext.err]).toEqual([0, ""]);
    const at = (line: string) => plaintext.out.indexOf(line);
    expect(at("would set LIBREDI_VERSION in .env")).toBeGreaterThan(
      at("would run: scripts/verify-backup.sh backups/before-v1.1.0-"),
    );
    expect(at("would run: scripts/verify-backup.sh")).toBeGreaterThan(
      at("would run: scripts/backup.sh --plaintext"),
    );
    expect(plaintext.out.split("would set LIBREDI_VERSION in .env").length).toBe(2);

    // Encrypted, without the private key here: its checksums only, and it says so.
    const keys = join(folder, "switch-recipients.txt");
    writeFileSync(keys, "age1example\n");
    const encrypted = install([
      "--dir",
      dir,
      "--version",
      "v1.1.0",
      "--upgrade",
      "--backup-recipients",
      keys,
      "--dry-run",
    ]);
    expect(encrypted.status).toBe(0);
    expect(encrypted.out).toContain("Checking the checksums of the backup (give --backup-identity");
    const identity = join(folder, "switch-identity.txt");
    writeFileSync(identity, "AGE-SECRET-KEY-EXAMPLE\n");
    const restored = install([
      "--dir",
      dir,
      "--version",
      "v1.1.0",
      "--upgrade",
      "--backup-recipients",
      keys,
      "--backup-identity",
      identity,
      "--dry-run",
    ]);
    expect(restored.out).toContain(`would run: scripts/verify-backup.sh backups/before-v1.1.0-`);
    expect(restored.out).toContain(`--identity ${identity}`);
  });

  it("starts a first installation that did not finish again, with another version", () => {
    const dir = join(folder, "unfinished");
    mkdirSync(dir);
    writeFileSync(
      join(dir, ".libredi-install"),
      "version=v1.0.0\nfrom=release\nstate=incomplete\n",
    );
    const result = install(["--dir", dir, "--version", "v1.1.0", "--dry-run"]);
    expect([result.status, result.err]).toEqual([0, ""]);
    expect(result.out).not.toContain("backing up");
    expect(result.out).toContain("would download");
  });

  it("refuses a marker that holds something else than what it writes", () => {
    const dir = join(folder, "odd-marker");
    mkdirSync(dir);
    writeFileSync(
      join(dir, ".libredi-install"),
      "version=v1.0.0\x1b[2J\nfrom=release\nstate=complete\n",
    );
    const control = install(["--dir", dir, "--version", "v1.0.0", "--dry-run"]);
    expect(control.status).toBe(1);
    expect(control.err).toContain("holds something else than what this script writes");
    writeFileSync(
      join(dir, ".libredi-install"),
      "version=v1.0.0\nfrom=release\nstate=incomplete\nprevious=v0.9.0 (release)\nbackup=/etc\n",
    );
    const outside = install(["--dir", dir, "--version", "v1.0.0", "--dry-run"]);
    expect(outside.status).toBe(1);
    expect(outside.err).toContain("names a backup outside");
  });

  it("runs the checks of the new version first, and stops while the old one runs (#551)", () => {
    // A version whose checks answer STUB_CHECK, over an installation of other images.
    const source = join(folder, "checked-source");
    mkdirSync(join(source, "scripts"), { recursive: true });
    writeFileSync(join(source, "compose.yaml"), "services: {}\n");
    writeFileSync(join(source, "scripts/init-env.sh"), "exit 0\n");
    mkdirSync(join(source, "packages/db/migrations"), { recursive: true });
    writeFileSync(join(source, "packages/db/migrations/0001_step.sql"), "");
    writeFileSync(
      join(source, "scripts/check-upgrade.sh"),
      'echo "check $LIBREDI_STACK_DIR" >>"$CALLS"\nexit "$STUB_CHECK"\n',
    );
    writeFileSync(join(source, "scripts/backup.sh"), 'echo "backup $*" >>"$CALLS"\n');
    const dir = join(folder, "checked");
    mkdirSync(dir);
    writeFileSync(
      join(dir, ".libredi-install"),
      "version=images:sha-1111111\nfrom=source\nstate=complete\n",
    );
    writeFileSync(join(dir, ".env"), "POSTGRES_PASSWORD=x\n");
    const upgrade = (check: string) =>
      install(
        [
          "--source",
          source,
          "--images",
          "sha-2222222",
          "--dir",
          dir,
          "--upgrade",
          "--backup-plaintext",
        ],
        // Another stack named in the caller's environment: the checks run on this installation's.
        { STUB_CHECK: check, LIBREDI_STACK_DIR: "/srv/another-stack" },
      );
    for (const [check, said] of [
      [
        "1",
        "would refuse what is listed above. Libredi images:sha-1111111 (source) still runs: fix it",
      ],
      ["2", "cannot run the checks before an upgrade on the database"],
    ] as const) {
      const stopped = upgrade(check);
      expect(stopped.status).toBe(1);
      expect(stopped.err).toContain(said);
      expect(stopped.calls).toContain(`check ${dir}`);
      // Nothing pulled, stopped or backed up: the old version runs as it did.
      expect(stopped.calls.filter((call) => /compose (pull|stop|up)|^backup/.test(call))).toEqual(
        [],
      );
    }
  });

  it("replaces a release with a checkout only with --upgrade, after a backup", () => {
    const installed = join(folder, "release-then-source");
    mkdirSync(installed);
    writeFileSync(
      join(installed, ".libredi-install"),
      "version=v1.0.0\nfrom=release\nstate=complete\n",
    );
    const refused = install(["--dir", installed, "--source", root, "--build", "--dry-run"]);
    expect(refused.status).toBe(1);
    expect(refused.err).toContain("Libredi v1.0.0 (release) is installed");
    const upgrade = install([
      "--dir",
      installed,
      "--source",
      root,
      "--build",
      "--upgrade",
      "--backup-plaintext",
      "--dry-run",
    ]);
    expect(upgrade.status).toBe(0);
    expect(upgrade.out).toContain(
      "would run: scripts/backup.sh --plaintext --out backups/before-source-",
    );
    expect(upgrade.out).toContain(`would copy the files of ${root} into ${installed}`);
  });

  it("takes up a run that failed after copying the files", () => {
    const failed = join(folder, "failed");
    mkdirSync(failed);
    writeFileSync(
      join(failed, ".libredi-install"),
      "version=v1.0.0\nfrom=release\nstate=incomplete\n",
    );
    writeFileSync(join(failed, "compose.yaml"), "services: {}\n");
    const retry = install(["--dir", failed, "--version", "v1.0.0", "--dry-run"]);
    expect(retry.status).toBe(0);
    expect(retry.out).not.toContain("Backing up");
    expect(retry.out).toContain(
      "would download https://github.com/imapanda/libredi/releases/download/v1.0.0/libredi-1.0.0.tar.gz",
    );
  });

  it("installs into a folder of only the .env and configuration kept from a lost machine", () => {
    const kept = join(folder, "kept");
    mkdirSync(join(kept, "config", "connectors"), { recursive: true });
    writeFileSync(join(kept, ".env"), "POSTGRES_PASSWORD=x\nLIBREDI_ADMIN_TOKEN=libredi_kept\n");
    writeFileSync(join(kept, "compose.override.yaml"), "services: {}\n");
    chmodSync(join(kept, ".env"), 0o644);
    const result = install(["--dir", kept, "--version", "v1.0.0", "--dry-run"]);
    expect(result.status).toBe(0);
    // A dry run changes nothing, not even the mode of .env.
    expect(statSync(join(kept, ".env")).mode & 0o777).toBe(0o644);
    expect(result.out).toContain(`would run: chmod 600 ${kept}/.env`);
    expect(result.out).toContain("the .env and configuration of an earlier installation");
    expect(result.out).toContain("keeps .env and adds the settings it lacks");
    // Only PostgreSQL starts, for the restore: nothing takes partners' files into a database the
    // restore replaces. Its tokens come back with its backup: no new one.
    expect(result.out).toContain("docker compose up --detach --wait --wait-timeout 600 postgres");
    expect(result.out).toContain("docker compose create");
    expect(result.out).not.toMatch(/docker compose up --detach --wait --wait-timeout 600$/m);
    expect(result.out).toContain("waits for the restore");
    expect(result.out).not.toContain("would create an admin token");

    // Until restore.sh marks it done, a run again prepares the restore again, and starts nothing.
    writeFileSync(
      join(kept, ".libredi-install"),
      "version=v1.0.0\nfrom=release\nstate=awaiting-restore\ntoken=kept\n",
    );
    expect(install(["--dir", kept, "--version", "v1.0.0", "--dry-run"]).out).toContain(
      "waits for the restore",
    );
    // Once restored, the installation is like any other: its tokens are those of the backup.
    writeFileSync(
      join(kept, ".libredi-install"),
      "version=v1.0.0\nfrom=release\nstate=complete\ntoken=kept\n",
    );
    const restored = install(["--dir", kept, "--version", "v1.0.0", "--dry-run"]);
    expect(restored.out).not.toContain("waits for the restore");
    expect(restored.out).toContain("skipped: the .env is an earlier installation's");

    const mixed = join(folder, "kept-and-more");
    mkdirSync(mixed);
    writeFileSync(join(mixed, ".env"), "POSTGRES_PASSWORD=x\n");
    writeFileSync(join(mixed, "notes.txt"), "something else\n");
    expect(install(["--dir", mixed, "--version", "v1.0.0", "--dry-run"]).err).toContain(
      "is not a Libredi installation",
    );
    const noEnv = join(folder, "config-only");
    mkdirSync(join(noEnv, "config"), { recursive: true });
    expect(install(["--dir", noEnv, "--version", "v1.0.0", "--dry-run"]).err).toContain(
      "is not a Libredi installation",
    );
    const emptyEnv = join(folder, "empty-env");
    mkdirSync(emptyEnv);
    writeFileSync(join(emptyEnv, ".env"), "");
    expect(install(["--dir", emptyEnv, "--version", "v1.0.0", "--dry-run"]).err).toContain(
      "is not a Libredi installation",
    );
    // Links to elsewhere are refused: install.sh writes .env and reads the configuration.
    const linked = join(folder, "linked-env");
    mkdirSync(linked);
    symlinkSync(join(kept, ".env"), join(linked, ".env"));
    expect(install(["--dir", linked, "--version", "v1.0.0", "--dry-run"]).err).toContain(
      "hold links or special files",
    );
    // Nor a link as the override, which is code that Docker runs, or a special file anywhere.
    const linkedOverride = join(folder, "linked-override");
    mkdirSync(linkedOverride);
    writeFileSync(join(linkedOverride, ".env"), "POSTGRES_PASSWORD=x\n");
    symlinkSync(join(kept, "compose.override.yaml"), join(linkedOverride, "compose.override.yaml"));
    expect(install(["--dir", linkedOverride, "--version", "v1.0.0", "--dry-run"]).err).toContain(
      "hold links or special files",
    );
    const fifo = join(folder, "fifo-in-config");
    mkdirSync(join(fifo, "config"), { recursive: true });
    writeFileSync(join(fifo, ".env"), "POSTGRES_PASSWORD=x\n");
    expect(spawnSync("mkfifo", [join(fifo, "config", "pipe")]).status).toBe(0);
    expect(install(["--dir", fifo, "--version", "v1.0.0", "--dry-run"]).err).toContain(
      "hold links or special files",
    );
    const linkInConfig = join(folder, "link-in-config");
    mkdirSync(join(linkInConfig, "config"), { recursive: true });
    writeFileSync(join(linkInConfig, ".env"), "POSTGRES_PASSWORD=x\n");
    symlinkSync("/etc/hostname", join(linkInConfig, "config", "connectors.json"));
    expect(install(["--dir", linkInConfig, "--version", "v1.0.0", "--dry-run"]).err).toContain(
      "hold links or special files",
    );
  });

  it("creates the first admin token once, even after its file is deleted", () => {
    const done = join(folder, "token-done");
    mkdirSync(done);
    writeFileSync(
      join(done, ".libredi-install"),
      "version=v1.0.0\nfrom=release\nstate=complete\ntoken=created\n",
    );
    const again = install(["--dir", done, "--version", "v1.0.0", "--dry-run"]);
    expect(again.status).toBe(0);
    expect(again.out).toContain("already created, and");
    expect(again.out).not.toContain("would create an admin token");

    const empty = join(folder, "no-bootstrap");
    mkdirSync(empty);
    writeFileSync(
      join(empty, ".libredi-install"),
      "version=v1.0.0\nfrom=release\nstate=complete\n",
    );
    writeFileSync(join(empty, ".env"), "POSTGRES_PASSWORD=x\nLIBREDI_ADMIN_TOKEN=\n");
    const skipped = install(["--dir", empty, "--version", "v1.0.0", "--dry-run"]);
    expect(skipped.status).toBe(0);
    expect(skipped.out).toContain("skipped: LIBREDI_ADMIN_TOKEN is empty in .env");
  });
  describe("the files of a release", () => {
    // A release: an archive without compose.images.yaml (so that the install stops right after the
    // checks), its SHA256SUMS and a signature file.
    const release = join(folder, "release");
    let good = "";
    beforeAll(() => {
      mkdirSync(join(release, "libredi-1.0.0"), { recursive: true });
      writeFileSync(join(release, "libredi-1.0.0", "compose.yaml"), "services: {}\n");
      const tar = spawnSync("tar", ["-czf", "libredi-1.0.0.tar.gz", "libredi-1.0.0"], {
        cwd: release,
      });
      expect(tar.status).toBe(0);
      rmSync(join(release, "libredi-1.0.0"), { recursive: true });
      writeFileSync(join(release, "SHA256SUMS.sigstore.json"), "{}\n");
      const sum = spawnSync("sha256sum", ["libredi-1.0.0.tar.gz"], {
        cwd: release,
        encoding: "utf8",
      });
      expect(sum.status).toBe(0);
      good = sum.stdout;
    });
    let n = 0;
    const run = (sums: string, env: Record<string, string> = {}, args: string[] = []) => {
      writeFileSync(join(release, "SHA256SUMS"), sums);
      n += 1;
      const dir = join(folder, `release-install-${n}`);
      return {
        dir,
        ...install(["--dir", dir, "--version", "v1.0.0", ...args], {
          STUB_RELEASE: release,
          ...env,
        }),
      };
    };

    it("checks the archive against SHA256SUMS, and SHA256SUMS against its signature", () => {
      const result = run(good);
      expect(result.out).toContain(
        "libredi-1.0.0.tar.gz matches SHA256SUMS, signed by imapanda/libredi's release workflow",
      );
      const cosign = result.calls.find((call) => call.includes(" verify-blob "));
      // In a container of the pinned image that can change nothing here.
      expect(cosign).toMatch(
        /^docker run .*--rm --read-only .*--cap-drop ALL .*\/signed:ro ghcr\.io\/sigstore\/cosign\/cosign:v[\d.]+@sha256:[0-9a-f]{64} verify-blob /,
      );
      expect(cosign).toContain(
        "--certificate-identity https://github.com/imapanda/libredi/.github/workflows/bundle.yml@refs/heads/main",
      );
      expect(cosign).toContain(
        "--certificate-oidc-issuer https://token.actions.githubusercontent.com",
      );
      // The checks passed: what stops it is the archive of the test, which is not a release.
      expect(result.err).toContain("v1.0.0 has no compose.images.yaml");
    });

    it("installs nothing from an archive that does not match SHA256SUMS", () => {
      const result = run(good.replace(/^./, (c) => (c === "0" ? "1" : "0")));
      expect(result.status).toBe(1);
      expect(result.err).toContain("libredi-1.0.0.tar.gz does not match SHA256SUMS");
      expect(existsSync(result.dir)).toBe(false);
      const unlisted = run("");
      expect(unlisted.err).toContain("instead of nothing");
    });

    it("installs nothing when the signature of SHA256SUMS is not the release workflow's", () => {
      const result = run(good, { STUB_COSIGN_STATUS: "1" });
      expect(result.status).toBe(1);
      expect(result.err).toContain(
        "could not check that SHA256SUMS of v1.0.0 is signed by imapanda/libredi's release workflow: not installed",
      );
      // What cosign said is shown.
      expect(result.err).toContain("stub cosign: no");
      expect(existsSync(result.dir)).toBe(false);
    });

    it("skips the signature only when asked, and says so", () => {
      const result = run(good, { STUB_COSIGN_STATUS: "1" }, ["--skip-signatures"]);
      expect(result.out).toContain(
        "libredi-1.0.0.tar.gz matches SHA256SUMS, whose signature was NOT checked (--skip-signatures)",
      );
      expect(result.calls.filter((call) => call.includes("cosign"))).toEqual([]);
    });

    it("stops when a file of the release is missing", () => {
      rmSync(join(release, "SHA256SUMS.sigstore.json"));
      try {
        const result = run(good);
        expect(result.status).toBe(1);
        expect(result.err).toContain("cannot download SHA256SUMS.sigstore.json of v1.0.0");
      } finally {
        writeFileSync(join(release, "SHA256SUMS.sigstore.json"), "{}\n");
      }
    });
  });

  describe("the images of a release", () => {
    const images = ["api", "connectors", "mcp", "postgres", "proxy", "translator", "web", "worker"];
    const digest = (image: string) => `@sha256:${createHash("sha256").update(image).digest("hex")}`;
    const setting = (image: string) => `LIBREDI_DIGEST_${image.toUpperCase()}`;
    /** A checkout small enough to copy, run with the published images of a tag or a version. */
    const source = join(folder, "small-source");
    beforeAll(() => {
      mkdirSync(join(source, "scripts"), { recursive: true });
      writeFileSync(join(source, "compose.yaml"), "services: {}\n");
      writeFileSync(
        join(source, "scripts/init-env.sh"),
        'cd "$(dirname "$0")/.." && [ -f .env ] || printf "POSTGRES_PASSWORD=x\\n" >.env\n',
      );
      writeFileSync(join(source, "scripts/backup.sh"), 'echo "backup" >>"$CALLS"; mkdir -p "$3"\n');
      writeFileSync(join(source, "scripts/verify-backup.sh"), "exit 0\n");
      // An upgrade compares them with the database's.
      mkdirSync(join(source, "packages/db/migrations"), { recursive: true });
      writeFileSync(join(source, "packages/db/migrations/0001_first.sql"), "");
    });
    const env = (dir: string) =>
      Object.fromEntries(
        readFileSync(join(dir, ".env"), "utf8")
          .trim()
          .split("\n")
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      );
    const order = (calls: string[], pattern: RegExp) =>
      calls.findIndex((call) => pattern.test(call));

    it.each([
      [["--version", "v1.2.3"], "1.2.3", "refs/tags/v1.2.3"],
      [["--images", "edge"], "edge", "refs/heads/main"],
    ])(
      "checks the signature of each one before the pull, and runs the digests (%j)",
      (args, tag, ref) => {
        const dir = join(folder, `signed-${tag}`);
        const result = install(["--source", source, ...args, "--dir", dir]);
        const checks = result.calls.filter((call) => call.includes(" verify ghcr.io/"));
        expect(
          checks.map((call) =>
            /libredi-([a-z]+:\S+) .*--certificate-identity (\S+)/.exec(call)?.slice(1),
          ),
        ).toEqual(
          images.map((image) => [
            `${image}:${tag}`,
            `https://github.com/imapanda/libredi/.github/workflows/images.yml@${ref}`,
          ]),
        );
        expect(order(result.calls, /compose pull/)).toBeGreaterThan(
          result.calls.lastIndexOf(checks.at(-1) ?? ""),
        );
        expect(env(dir)).toMatchObject({
          LIBREDI_VERSION: tag,
          ...Object.fromEntries(images.map((image) => [setting(image), digest(image)])),
        });
        expect(result.out).toContain(
          `the images ${tag} are signed by imapanda/libredi's images workflow`,
        );
      },
    );

    it.each(images)("pulls and starts nothing when %s is not signed", (image) => {
      const dir = join(folder, `unsigned-${image}`);
      const result = install(["--source", source, "--version", "v1.2.3", "--dir", dir], {
        STUB_UNSIGNED: image,
      });
      expect(result.status).toBe(1);
      expect(result.err).toContain(
        `could not check that ghcr.io/imapanda/libredi-${image}:1.2.3 is signed by imapanda/libredi's images workflow`,
      );
      expect(result.err).toContain(`stub cosign: no signature on ${image}`);
      expect(order(result.calls, /compose (pull|up|create)/)).toBe(-1);
      // Nor does a `docker compose up` by hand: no version is written.
      expect(env(dir)["LIBREDI_VERSION"]).toBeUndefined();
    });

    it.each([
      ["nothing", ""],
      ["no digest", "[{}]"],
      [
        "two digests",
        `"docker-manifest-digest":"sha256:${"a".repeat(64)}" "docker-manifest-digest":"sha256:${"b".repeat(64)}"`,
      ],
    ])("pulls nothing when cosign passes but says %s", (_what, output) => {
      const dir = join(folder, `digest-${_what.replace(" ", "-")}`);
      const result = install(["--source", source, "--version", "v1.2.3", "--dir", dir], {
        STUB_COSIGN_OUTPUT: output,
      });
      expect(result.status).toBe(1);
      expect(result.err).toContain("did not say one digest: nothing was pulled or started");
      expect(order(result.calls, /compose (pull|up)/)).toBe(-1);
    });

    it("upgrades to the checked digests, and keeps the old ones until the backup", () => {
      const dir = join(folder, "upgrade-digests");
      mkdirSync(dir);
      writeFileSync(
        join(dir, ".libredi-install"),
        "version=images:sha-1111111\nfrom=source\nstate=complete\n",
      );
      writeFileSync(
        join(dir, ".env"),
        // No new line at the end, a comment that names a setting, and a value with what sed would read.
        "# LIBREDI_VERSION=x\nPOSTGRES_PASSWORD=a=b\\1&/\nLIBREDI_VERSION=sha-1111111\nLIBREDI_DIGEST_API=@sha256:old",
      );
      const args = ["--source", source, "--images", "sha-2222222", "--dir", dir, "--upgrade"];
      const refused = install([...args, "--backup-plaintext"], { STUB_UNSIGNED: "worker" });
      expect(refused.status).toBe(1);
      expect(order(refused.calls, /compose (pull|stop)|^backup/)).toBe(-1);
      expect(env(dir)).toMatchObject({
        LIBREDI_VERSION: "sha-1111111",
        LIBREDI_DIGEST_API: "@sha256:old",
      });

      const upgraded = install([...args, "--backup-plaintext"]);
      // The pull has the new images in its environment, while .env still has the old ones.
      expect(upgraded.calls).toContain(`pull LIBREDI_VERSION=sha-2222222 api=${digest("api")}`);
      expect(upgraded.calls).toContain(".env at the pull: LIBREDI_VERSION=sha-1111111");
      expect(upgraded.calls).toContain(".env at the pull: LIBREDI_DIGEST_API=@sha256:old");
      expect(order(upgraded.calls, /^backup/)).toBeGreaterThan(
        order(upgraded.calls, /compose pull/),
      );
      expect(env(dir)).toMatchObject({
        LIBREDI_VERSION: "sha-2222222",
        LIBREDI_DIGEST_API: digest("api"),
        LIBREDI_DIGEST_WORKER: digest("worker"),
        "# LIBREDI_VERSION": "x",
        POSTGRES_PASSWORD: "a=b\\1&/",
      });
      expect(
        readFileSync(join(dir, ".env"), "utf8").match(/^LIBREDI_(VERSION|DIGEST_\w+)=/gm),
      ).toHaveLength(9);
    });

    it("keeps the digests it checked when the same release is installed again", () => {
      const dir = join(folder, "again");
      const args = ["--source", source, "--version", "v1.2.3", "--dir", dir];
      install(args);
      // Sigstore out of reach, or --skip-signatures: what was checked stays checked.
      for (const more of [[], ["--skip-signatures"]]) {
        const again = install([...args, ...more], { STUB_UNSIGNED: "api" });
        expect(again.out).toContain("the images 1.2.3 were checked before");
        expect(again.calls.filter((call) => call.includes("cosign"))).toEqual([]);
        expect(again.calls).toContain(`.env at the pull: LIBREDI_DIGEST_API=${digest("api")}`);
      }
      // One digest lost: they are all checked again.
      const text = readFileSync(join(dir, ".env"), "utf8");
      writeFileSync(join(dir, ".env"), text.replace(digest("web"), ""));
      const repaired = install(args);
      expect(repaired.calls.filter((call) => call.includes(" verify "))).toHaveLength(8);
      expect(env(dir)[setting("web")]).toBe(digest("web"));
    });

    it("checks the images again when the digests of .env are those of another version", () => {
      const dir = join(folder, "by-hand");
      const args = ["--source", source, "--dir", dir];
      install([...args, "--version", "v1.2.3"]);
      expect(env(dir)).toMatchObject({ LIBREDI_VERSION: "1.2.3", LIBREDI_DIGESTS_OF: "1.2.3" });
      // The version changed by hand, or by an install.sh that knows no digests: then the command
      // that puts it right, which must not take the digests of 1.2.3 for those of 1.2.4.
      const text = readFileSync(join(dir, ".env"), "utf8");
      writeFileSync(
        join(dir, ".env"),
        text
          .replace("LIBREDI_VERSION=1.2.3", "LIBREDI_VERSION=1.2.4")
          .replaceAll(/^(LIBREDI_DIGEST_\w+=@sha256:).*$/gm, `$1${"1".repeat(64)}`),
      );
      const upgrade = [...args, "--version", "v1.2.4", "--upgrade", "--backup-plaintext"];
      const refused = install(upgrade, { STUB_UNSIGNED: "api" });
      expect(refused.status).not.toBe(0);
      expect(refused.out).not.toContain("were checked before");
      const upgraded = install(upgrade);
      expect(upgraded.calls.filter((call) => call.includes(" verify "))).toHaveLength(8);
      expect(env(dir)).toMatchObject({
        LIBREDI_VERSION: "1.2.4",
        LIBREDI_DIGESTS_OF: "1.2.4",
        LIBREDI_DIGEST_API: digest("api"),
      });
    });

    it("gives cosign the proxy of the shell, and says when a release runs by tag", () => {
      const old = join(folder, "old-source");
      cpSync(source, old, { recursive: true });
      const overlay = `services: { api: { image: libredi-api:\${LIBREDI_VERSION} } }\n`;
      writeFileSync(join(old, "compose.images.yaml"), overlay);
      const result = install([
        "--source",
        old,
        "--version",
        "v1.0.0",
        "--dir",
        join(folder, "old"),
      ]);
      expect(result.out).toContain("images workflow: this release runs them by tag all the same");
      const check = result.calls.find((call) => call.includes(" verify "));
      expect(check).toContain("docker run --env HTTPS_PROXY --env https_proxy --env NO_PROXY");
    });

    it("runs them by tag with --skip-signatures, without the digests of before", () => {
      const dir = join(folder, "skipped");
      install(["--source", source, "--images", "edge", "--dir", dir]);
      expect(env(dir)[setting("api")]).toBe(digest("api"));
      const result = install([
        "--source",
        source,
        "--images",
        "edge",
        "--dir",
        dir,
        "--skip-signatures",
      ]);
      expect(result.out).toContain("the signatures of the images were NOT checked");
      expect(result.calls.filter((call) => call.includes("cosign"))).toEqual([]);
      for (const image of images) expect(env(dir)[setting(image)]).toBe("");
    });
  });
});
