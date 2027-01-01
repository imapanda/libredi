import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/*
 * scripts/check-upgrade.sh, which install.sh --upgrade trusts to stop an upgrade (#610): 1 when a
 * check lists something, and 2, never 0, when it could not look. docker is a stand-in that answers
 * for psql; the SQL of the checks is tested on PostgreSQL by packages/db (upgrade-checks.test.ts).
 */

const script = fileURLToPath(new URL("../../../scripts/check-upgrade.sh", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "libredi-check-upgrade-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const bin = join(folder, "bin");
mkdirSync(bin);
// Answers each check with the file <check title>.rows of $STUB, and fails on <check title>.error.
writeFileSync(
  join(bin, "docker"),
  `#!/bin/sh
echo "$PWD $*" >>"$STUB/calls"
case "$*" in
  *pg_isready*) [ ! -e "$STUB/down" ] || exit 2; exit 0 ;;
  *psql*)
    title=$(sed -n 's/^-- Title: //p')
    [ ! -e "$STUB/$title.error" ] || { echo 'ERROR:  relation "api.gone" does not exist' >&2; exit 3; }
    [ ! -e "$STUB/$title.rows" ] || cat "$STUB/$title.rows"
    exit 0 ;;
esac
exit 9
`,
);
chmodSync(join(bin, "docker"), 0o755);

/** Runs the script from a copy of the repository that has two checks, with the answers of `stub`. */
function check(stub: Record<string, string>, env: Record<string, string> = {}) {
  const repo = mkdtempSync(join(folder, "repo-"));
  const answers = mkdtempSync(join(folder, "stub-"));
  mkdirSync(join(repo, "scripts/upgrade-checks"), { recursive: true });
  copyFileSync(script, join(repo, "scripts/check-upgrade.sh"));
  for (const name of ["first", "second"]) {
    writeFileSync(
      join(repo, `scripts/upgrade-checks/${name}.sql`),
      `-- Title: ${name}\n-- Columns: partner, sender.\nSELECT 1;\n`,
    );
  }
  for (const [name, content] of Object.entries(stub)) writeFileSync(join(answers, name), content);
  const result = spawnSync("sh", [join(repo, "scripts/check-upgrade.sh")], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, STUB: answers, ...env },
  });
  const calls = readFileSync(join(answers, "calls"), "utf8").trim().split("\n");
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls, repo };
}

describe("scripts/check-upgrade.sh", () => {
  it("exits 0 when every check ran and listed nothing", () => {
    const result = check({});
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(result.stdout).toContain("nothing to fix before the upgrade");
    expect(result.calls.filter((call) => call.includes("psql"))).toHaveLength(2);
  });

  it("exits 1 when a check lists something, after running them all", () => {
    const result = check({ "first.rows": "7 | SAMPLE RETAIL\n" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("first: first\n  partner, sender\n  7 | SAMPLE RETAIL\n");
    expect(result.stdout).not.toContain("nothing to fix");
    expect(result.calls.filter((call) => call.includes("psql"))).toHaveLength(2);
  });

  it("exits 2 when the database does not answer, and runs no check", () => {
    const result = check({ down: "" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("the database does not answer");
    expect(result.stdout).toBe("");
    expect(result.calls.filter((call) => call.includes("psql"))).toHaveLength(0);
  });

  it("exits 2 when a check fails, even when another one listed something", () => {
    for (const stub of [
      { "first.error": "" },
      { "first.rows": "7 | SAMPLE RETAIL\n", "second.error": "" },
    ] as Record<string, string>[]) {
      const result = check(stub);
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/the check (first|second) failed/);
      expect(result.stdout).not.toContain("nothing to fix");
    }
  });

  it("never lets a check write, nor go on after an error", () => {
    for (const call of check({}).calls.filter((line) => line.includes("psql"))) {
      expect(call).toContain("PGOPTIONS=-c default_transaction_read_only=on");
      expect(call).toContain("--set=ON_ERROR_STOP=1");
    }
  });

  it("shows no control character of a sender, which a file wrote", () => {
    const result = check({ "first.rows": "7 | \u001b[2Jretail\u0007\u007f\r | café\tx\n" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("  7 | [2Jretail | café\tx\n");
  });

  it("asks the stack of LIBREDI_STACK_DIR, the one install.sh upgrades, and else its own", () => {
    const stack = mkdtempSync(join(folder, "stack-"));
    for (const call of check({}, { LIBREDI_STACK_DIR: stack }).calls) {
      expect(call.startsWith(`${stack} `)).toBe(true);
    }
    const own = check({});
    for (const call of own.calls) expect(call.startsWith(`${own.repo} `)).toBe(true);
  });
});
