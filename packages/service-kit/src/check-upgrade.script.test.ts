import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/*
 * scripts/check-upgrade.sh, with a stand-in for docker: what a check lists stops the upgrade (exit
 * 1, which install.sh --upgrade reads), but for an advice, which is said and stops nothing.
 */

const script = fileURLToPath(new URL("../../../scripts/check-upgrade.sh", import.meta.url));

describe("the checks before an upgrade", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "libredi-check-upgrade-"));
    mkdirSync(join(root, "scripts/upgrade-checks"), { recursive: true });
    mkdirSync(join(root, "bin"));
    cpSync(script, join(root, "scripts/check-upgrade.sh"));
    const check = (name: string, head: string) =>
      writeFileSync(
        join(root, `scripts/upgrade-checks/${name}.sql`),
        `-- Title: the title of ${name}\n${head}-- Columns: a | b.\nSELECT '${name}';\n`,
      );
    check("advice", "-- Advice: after the upgrade, look at these.\n");
    check("refused", "");
    // psql gives the rows of the variable named after the check it reads.
    writeFileSync(
      join(root, "bin/docker"),
      `#!/bin/sh
case "$*" in
  *pg_isready*) exit 0 ;;
esac
case "$(cat)" in
  *"SELECT 'advice'"*) printf '%s' "$ADVICE" ;;
  *"SELECT 'refused'"*) printf '%s' "$REFUSED" ;;
esac
`,
    );
    chmodSync(join(root, "bin/docker"), 0o755);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const run = (rows: { ADVICE?: string; REFUSED?: string }) => {
    const { status, stdout } = spawnSync("sh", [join(root, "scripts/check-upgrade.sh")], {
      env: {
        PATH: `${join(root, "bin")}:${process.env["PATH"]}`,
        ADVICE: "",
        REFUSED: "",
        ...rows,
      },
      encoding: "utf8",
    });
    return { status, stdout };
  };

  it("pass when nothing is found", () => {
    expect(run({})).toEqual({
      status: 0,
      stdout: "check-upgrade: nothing to fix before the upgrade\n",
    });
  });

  it("stop the upgrade for what the new version would refuse", () => {
    const { status, stdout } = run({ REFUSED: "one | two" });
    expect(status).toBe(1);
    expect(stdout).toBe("refused: the title of refused\n  a | b\n  one | two\n");
  });

  it("say an advice, and let the upgrade go on", () => {
    const { status, stdout } = run({ ADVICE: "one | two" });
    expect(status).toBe(0);
    expect(stdout).toBe(
      "advice: the title of advice\n  a | b\n  one | two\n  after the upgrade, look at these.\ncheck-upgrade: nothing to fix before the upgrade\n",
    );
    expect(run({ ADVICE: "one | two", REFUSED: "three" }).status).toBe(1);
  });
});
