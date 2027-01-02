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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/*
 * What docs/threat-model.md and docs/backup.md say a backup leaves out (#674): `.env`, whose private
 * sealing keys open the stored secrets that the same backup holds, and the secrets of the
 * configuration folder unless --config-secrets. scripts/backup.sh runs here on a stack of its own, a
 * folder with fictitious secrets, with a stand-in for docker; its bytes are then searched.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "libredi-backup-contents-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const stack = join(folder, "stack");
const write = (name: string, content: string) => {
  const path = join(stack, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
mkdirSync(join(stack, "scripts"), { recursive: true });
copyFileSync(join(root, "scripts/backup.sh"), join(stack, "scripts/backup.sh"));
write(
  ".env",
  ["POSTGRES_PASSWORD", "LIBREDI_SEAL_PRIVATE_KEYS", "LIBREDI_ADMIN_TOKEN"]
    .map((name) => `${name}=in-dot-env-${name}\n`)
    .join(""),
);
write("config/connectors/connectors.json", '{"endpoints":["kept"]}');
write("config/secrets/intake-token", "in-config-secrets");
write("config/alertmanager/smtp-password", "in-alertmanager");
write("recipients.txt", "age1fictitious\n");

// Answers as a stack without an SFTP gateway does; `age` gives back what it reads.
mkdirSync(join(folder, "bin"));
writeFileSync(
  join(folder, "bin/docker"),
  `#!/bin/sh
case "$*" in
  *"config --images postgres"*) echo image ;;
  *"--entrypoint age"*) cat ;;
  *pg_dump*) echo "a fictitious dump" ;;
  *pg_restore*) cat >/dev/null ;;
  *"postgres --version"*) echo "postgres (PostgreSQL) 18" ;;
  *"FROM pg_catalog.pg_database"*) echo 0 ;;
  *--command*) echo 34 ;;
  *psql*) cat >/dev/null; echo "SELECT 1;" ;;
  *"ps --quiet"*) echo container ;;
  *inspect*) echo project ;;
esac
`,
);
chmodSync(join(folder, "bin/docker"), 0o755);

function run(out: string, args: string[]) {
  const env: NodeJS.ProcessEnv = { PATH: `${join(folder, "bin")}:${process.env["PATH"] ?? ""}` };
  return spawnSync("sh", [join(stack, "scripts/backup.sh"), "--out", out, ...args], {
    encoding: "utf8",
    env,
  });
}

/** Every byte of a backup made with `args`; a tar holds its files as they are. */
function backup(name: string, args: string[]): { files: string[]; bytes: string } {
  const out = join(folder, name);
  const result = run(out, args);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  const files = readdirSync(out).sort();
  return { files, bytes: files.map((file) => readFileSync(join(out, file), "latin1")).join("\n") };
}

// Each backup starts some fifty processes.
describe("what a backup leaves out", { timeout: 30_000 }, () => {
  it("has the configuration, and neither .env nor the passwords and keys", () => {
    const { files, bytes } = backup("plain", ["--plaintext"]);
    expect(files).toContain("config.tar");
    expect(bytes).toContain('{"endpoints":["kept"]}');
    expect(bytes).not.toContain("in-dot-env");
    expect(bytes).not.toContain("in-config-secrets");
    expect(bytes).not.toContain("in-alertmanager");
  });

  it("has the passwords and keys of the configuration with --config-secrets, and still not .env", () => {
    const { files, bytes } = backup("secrets", [
      "--recipients",
      join(stack, "recipients.txt"),
      "--config-secrets",
    ]);
    expect(files).toContain("config.tar.age");
    expect(bytes).toContain("in-config-secrets");
    expect(bytes).toContain("in-alertmanager");
    expect(bytes).not.toContain("in-dot-env");
  });

  it("does not write those of the configuration without encryption", () => {
    const out = join(folder, "refused");
    const result = run(out, ["--plaintext", "--config-secrets"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("passwords and keys never go unencrypted");
    expect(existsSync(out)).toBe(false);
  });
});
