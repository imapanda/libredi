import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/*
 * What every script that an operator runs does with a wrong command line, and with --help: it says
 * so, and touches nothing. Then scripts/new-admin-token.sh, and the inputs scripts/backup.sh refuses
 * before it starts (a backup itself is made and restored by scripts/smoke-compose.sh). docker is a
 * stand-in that records that it was called.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const folder = mkdtempSync(join(tmpdir(), "libredi-operator-scripts-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
const install = join(folder, "libredi");
const called = join(folder, "called");

beforeEach(() => {
  for (const path of [bin, install, called]) rmSync(path, { recursive: true, force: true });
  mkdirSync(bin);
  mkdirSync(join(install, "scripts"), { recursive: true });
  writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$*" >>"${called}"\nexit 1\n`);
  chmodSync(join(bin, "docker"), 0o755);
});

function run(name: string, args: string[] = [], env: Record<string, string> = {}) {
  copyFileSync(join(root, "scripts", name), join(install, "scripts", name));
  const result = spawnSync("sh", [join(install, "scripts", name), ...args], {
    cwd: folder,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, HOME: folder, ...env },
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}

const SCRIPTS = [
  "backup.sh",
  "check-go-live.sh",
  "check-postgres.sh",
  "check-stack.sh",
  "check-storage.sh",
  "check-upgrade.sh",
  "diagnose.sh",
  "init-env.sh",
  "install.sh",
  "new-admin-token.sh",
  "probe.sh",
  "prune-backups.sh",
  "restore.sh",
  "rotate.sh",
  "support-bundle.sh",
  "verify-backup.sh",
];

describe.each(SCRIPTS)("scripts/%s", (name) => {
  it("explains itself with --help, and does nothing else", () => {
    const help = run(name, ["--help"]);
    expect(help).toMatchObject({ status: 0, err: "" });
    expect(help.out).toContain(name === "install.sh" ? "sh install.sh" : `scripts/${name}`);
    expect(help.out).not.toMatch(/^#|set -eu|shellcheck/m);
    expect(help.out.trim().split("\n").length).toBeGreaterThan(5);
    expect(existsSync(called)).toBe(false);
  });

  it("refuses an option it does not have, says which, and does nothing", () => {
    writeFileSync(join(install, ".env"), "LIBREDI_ADMIN_TOKEN=before\n");
    const wrong = run(name, ["--no-such-option"]);
    expect(wrong.status).toBe(2);
    expect(wrong.err).toContain("--no-such-option");
    expect(wrong.err).toMatch(/Usage: scripts\/|usage: sh install\.sh/);
    expect(wrong.out).toBe("");
    expect(existsSync(called)).toBe(false);
    expect(readFileSync(join(install, ".env"), "utf8")).toBe("LIBREDI_ADMIN_TOKEN=before\n");
  });
});

describe("scripts/new-admin-token.sh", () => {
  const env = () => readFileSync(join(install, ".env"), "utf8");
  const TOKEN = /^LIBREDI_ADMIN_TOKEN=(libredi_[0-9a-f]{16}_[A-Za-z0-9_-]{43})$/gm;
  const tokens = () => [...env().matchAll(TOKEN)].map((match) => match[1] as string);

  it("replaces the token, each time it runs, and keeps the rest of .env", () => {
    writeFileSync(join(install, ".env"), "A=1\nLIBREDI_ADMIN_TOKEN=old&/\\1\nB=x=y\n", {
      mode: 0o644,
    });
    const first = run("new-admin-token.sh");
    expect(first.status, first.err).toBe(0);
    const [token] = tokens();
    expect(env()).toBe(`A=1\nLIBREDI_ADMIN_TOKEN=${token}\nB=x=y\n`);
    expect(statSync(join(install, ".env")).mode & 0o777).toBe(0o600);
    expect(run("new-admin-token.sh").status).toBe(0);
    expect(tokens()).toHaveLength(1);
    expect(tokens()[0]).not.toBe(token);
  });

  it("leaves one token when .env had none, or several", () => {
    writeFileSync(join(install, ".env"), "A=1");
    run("new-admin-token.sh");
    expect(env()).toMatch(/^A=1\nLIBREDI_ADMIN_TOKEN=libredi_/);
    // Compose takes the last one: a new first line would change nothing.
    writeFileSync(join(install, ".env"), "LIBREDI_ADMIN_TOKEN=\nA=1\nLIBREDI_ADMIN_TOKEN=old\n");
    run("new-admin-token.sh");
    expect(tokens()).toHaveLength(1);
    expect(env()).not.toContain("old");
  });

  it("prints no token, and gives it to no program as an argument", () => {
    for (const tool of ["awk", "sed", "mv", "chown"]) {
      const real = spawnSync("sh", ["-c", `command -v ${tool}`], {
        encoding: "utf8",
      }).stdout.trim();
      writeFileSync(join(bin, tool), `#!/bin/sh\necho "$*" >>"${called}"\nexec ${real} "$@"\n`);
      chmodSync(join(bin, tool), 0o755);
    }
    writeFileSync(join(install, ".env"), "LIBREDI_ADMIN_TOKEN=old\n");
    const { out, err } = run("new-admin-token.sh");
    const [token] = tokens();
    expect(token).toBeDefined();
    expect(out + err + readFileSync(called, "utf8")).not.toContain(token);
  });

  it("waits for a rotation that is writing .env", () => {
    writeFileSync(join(install, ".env"), "LIBREDI_ADMIN_TOKEN=old\n");
    mkdirSync(join(install, ".rotation"));
    copyFileSync(
      join(root, "scripts/new-admin-token.sh"),
      join(install, "scripts/new-admin-token.sh"),
    );
    const held = spawnSync(
      "flock",
      [join(install, ".rotation/lock"), "sh", join(install, "scripts/new-admin-token.sh")],
      { encoding: "utf8" },
    );
    expect(held.status).toBe(1);
    expect(held.stderr).toContain("scripts/rotate.sh is changing .env");
    expect(env()).toBe("LIBREDI_ADMIN_TOKEN=old\n");
  });

  it("leaves .env as it was when it cannot write, and says why", () => {
    expect(run("new-admin-token.sh").err).toContain("run scripts/init-env.sh first");
    writeFileSync(join(install, ".env"), "LIBREDI_ADMIN_TOKEN=old\n");
    const shell = run("new-admin-token.sh", [], { LIBREDI_ADMIN_TOKEN: "x" });
    expect(shell.status).toBe(1);
    expect(shell.err).toContain("is set in this shell, and wins over .env");
    // No place to write the new file, as on a full disk.
    mkdirSync(join(install, ".env.new"));
    expect(run("new-admin-token.sh").status).toBe(1);
    expect(env()).toBe("LIBREDI_ADMIN_TOKEN=old\n");
  });
});

describe("scripts/backup.sh refuses before it starts", () => {
  const recipients = () => {
    const path = join(folder, "recipients.txt");
    writeFileSync(path, "age1example\n");
    return path;
  };
  const refused = (args: string[], said: RegExp | string) => {
    const result = run("backup.sh", args);
    expect(result.status).toBe(1);
    expect(result.err).toMatch(said);
    expect(existsSync(called)).toBe(false);
  };

  it("a place where it cannot write", () => {
    refused(
      ["--recipients", recipients(), "--out", join(folder, "none/b")],
      /cannot write in .*none/,
    );
  });

  it("a place inside what it backs up", () => {
    const config = join(folder, "config-folder");
    mkdirSync(join(config, "backups"), { recursive: true });
    const out = join(config, "backups/b1");
    refused(
      ["--recipients", recipients(), "--config", config, "--out", out],
      /is inside .*config-folder/,
    );
    const archive = join(folder, "archive-folder");
    mkdirSync(join(archive, "objects"), { recursive: true });
    refused(
      [
        "--recipients",
        recipients(),
        "--no-config",
        "--archive",
        archive,
        "--out",
        join(archive, "objects/b1"),
      ],
      /is inside .*archive-folder\/objects/,
    );
  });

  it("a signing key that would ask for its passphrase in the middle of the night", () => {
    const key = join(folder, "with-passphrase");
    rmSync(key, { force: true });
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "a passphrase", "-C", "", "-f", key]);
    refused(
      ["--recipients", recipients(), "--no-config", "--sign-key", key, "--out", join(folder, "b2")],
      /is not a private key without a passphrase/,
    );
  });

  it("an option without its value, by its name", () => {
    const result = run("backup.sh", ["--out"]);
    expect(result.status).toBe(2);
    expect(result.err).toMatch(/^backup: --out needs a value\nUsage: /);
  });
});
