import { spawnSync } from "node:child_process";
import {
  chmodSync,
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

// Records every call; answers the version questions from STUB_* variables.
executable(
  "docker",
  `echo "docker $*" >>"$CALLS"
case "$*" in
  "version --format {{.Server.Version}}") [ -n "\${STUB_NO_DOCKER:-}" ] && exit 1; echo "\${STUB_DOCKER:-29.1.3}" ;;
  "compose version --short") echo "\${STUB_COMPOSE:-2.40.3}" ;;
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
    (call) => !/^docker (version|compose version)|^curl .*api\.github/.test(call),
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
    expect(unkeyed.err).toContain("--upgrade backs up first, encrypted: give --backup-recipients");
    expect(unkeyed.calls).toEqual([]);

    const keys = join(folder, "backup-recipients.txt");
    writeFileSync(keys, "age1example\n");
    const upgrade = install(["--dir", installed, "--version", "v1.1.0", "--upgrade", "--dry-run"], {
      LIBREDI_BACKUP_RECIPIENTS: keys,
    });
    expect(upgrade.status).toBe(0);
    expect(upgrade.out).toContain(
      "Backing up Libredi v1.0.0 before replacing it with the release v1.1.0",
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
    const result = install(["--dir", kept, "--version", "v1.0.0", "--dry-run"]);
    expect(result.status).toBe(0);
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
      "must be your own files, not links",
    );
    const linkInConfig = join(folder, "link-in-config");
    mkdirSync(join(linkInConfig, "config"), { recursive: true });
    writeFileSync(join(linkInConfig, ".env"), "POSTGRES_PASSWORD=x\n");
    symlinkSync("/etc/hostname", join(linkInConfig, "config", "connectors.json"));
    expect(install(["--dir", linkInConfig, "--version", "v1.0.0", "--dry-run"]).err).toContain(
      "holds links",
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
    // checks), its SHA256SUMS and a signature file; and a stand-in for cosign.
    const release = join(folder, "release");
    const withCosign = join(folder, "cosign-bin");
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
      mkdirSync(withCosign);
      writeFileSync(
        join(withCosign, "cosign"),
        `#!/bin/sh\necho "cosign $*" >>"$CALLS"\n[ -z "\${STUB_COSIGN_STATUS:-}" ] || echo "stub cosign: no" >&2\nexit "\${STUB_COSIGN_STATUS:-0}"\n`,
      );
      chmodSync(join(withCosign, "cosign"), 0o755);
    });
    let n = 0;
    const run = (sums: string, env: Record<string, string> = {}, cosign = true) => {
      writeFileSync(join(release, "SHA256SUMS"), sums);
      n += 1;
      const dir = join(folder, `release-install-${n}`);
      return {
        dir,
        ...install(
          ["--dir", dir, "--version", "v1.0.0"],
          // Without the stand-in, a PATH of the system's tools only: no cosign of the host.
          { STUB_RELEASE: release, ...(cosign ? {} : { PATH: `${bin}:/usr/bin:/bin` }), ...env },
          cosign ? `${withCosign}:` : "",
        ),
      };
    };

    it("checks the archive against SHA256SUMS, and SHA256SUMS against its signature", () => {
      const result = run(good);
      expect(result.out).toContain(
        "libredi-1.0.0.tar.gz matches SHA256SUMS, signed by imapanda/libredi's release workflow",
      );
      const cosign = result.calls.find((call) => call.startsWith("cosign verify-blob"));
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
        "cosign could not check that SHA256SUMS of v1.0.0 is signed by imapanda/libredi's release workflow",
      );
      // What cosign said is shown.
      expect(result.err).toContain("stub cosign: no");
      expect(existsSync(result.dir)).toBe(false);
    });

    it("says that the signature was not checked when cosign is not installed", () => {
      const result = run(good, {}, false);
      expect(result.out).toContain(
        "libredi-1.0.0.tar.gz matches SHA256SUMS; install cosign to check the signature",
      );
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
});
