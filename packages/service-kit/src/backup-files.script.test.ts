import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/*
 * scripts/restore.sh and scripts/verify-backup.sh only take the files that the signed SHA256SUMS
 * lists. The signature covers that list, not the folder: a file added beside it (a dump of the SFTP
 * gateway in a backup that has none, encrypted to the public keys backup.txt names) must be refused
 * before anything runs. docker is a stand-in that records its calls; the round trip with a real
 * stack is scripts/smoke-compose.sh and the restore drill of the E2E.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const folder = mkdtempSync(join(tmpdir(), "libredi-backup-files-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const tools = ["ssh-keygen", "sha256sum"].every(
  (tool) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0,
);

const bin = join(folder, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "docker"), '#!/bin/sh\necho "$*" >>"$DOCKER_LOG"\nexit 1\n');
chmodSync(join(bin, "docker"), 0o755);

function run(command: string, args: string[], cwd = folder): void {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`);
}

const key = join(folder, "sign");
if (tools) run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", key]);

/** A plaintext backup as backup.sh writes it, its checksums signed, plus the files of `extra`. */
function backup(extra: Record<string, string> = {}): string {
  const path = mkdtempSync(join(folder, "backup-"));
  writeFileSync(join(path, "backup.txt"), "Libredi backup\n");
  writeFileSync(join(path, "database.dump"), "a fictitious dump\n");
  writeFileSync(join(path, "roles.sql"), "SELECT 1;\n");
  mkdirSync(join(path, "archive-objects"));
  run("sh", ["-c", "sha256sum backup.txt database.dump roles.sql >SHA256SUMS"], path);
  run("ssh-keygen", ["-q", "-Y", "sign", "-f", key, "-n", "libredi-backup", "SHA256SUMS"], path);
  for (const [name, content] of Object.entries(extra)) writeFileSync(join(path, name), content);
  return path;
}

function script(name: "restore.sh" | "verify-backup.sh", path: string) {
  const log = join(folder, `docker-${Math.random().toString(36).slice(2)}.log`);
  writeFileSync(log, "");
  const args = name === "restore.sh" ? ["--yes"] : [];
  const result = spawnSync(
    "sh",
    [join(root, "scripts", name), path, "--signer", `${key}.pub`, ...args],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, DOCKER_LOG: log },
    },
  );
  // verify-backup.sh removes its throwaway container on exit, whatever happened.
  const calls = readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("rm "));
  return { status: result.status, stderr: result.stderr, calls };
}

describe.skipIf(!tools)("restoring and verifying a backup", () => {
  for (const name of ["restore.sh", "verify-backup.sh"] as const) {
    it(`${name} goes on with a backup whose files are all listed`, () => {
      const result = script(name, backup());
      expect(result.stderr).not.toContain("do not list");
      expect(result.calls.length).toBeGreaterThan(0);
    });

    it(`${name} refuses a file the signed checksums do not list, before running anything`, () => {
      const result = script(name, backup({ "sftpgo.dump": "a forged dump\n" }));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("checksums do not list");
      expect(result.stderr).toContain("sftpgo.dump");
      expect(result.calls).toEqual([]);
    });
  }

  it("restore.sh refuses an unlisted file with a name that differs only by spaces", () => {
    const result = script("restore.sh", backup({ " database.dump": "a forged dump\n" }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("checksums do not list");
  });
});
