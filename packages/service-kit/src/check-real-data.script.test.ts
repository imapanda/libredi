import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/*
 * scripts/check-real-data.mjs in a Git repository of its own: what it refuses, as CI runs it and as a
 * pre-commit hook, and that it never shows what a file holds. The parties that stand for real ones
 * are written in two parts, so that this file is not refused itself.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const script = join(root, "scripts/check-real-data.mjs");
/** Thirteen digits of no example prefix; no company's: 0299 is for use inside a shop. */
const REAL = `0299${"9".repeat(9)}`;

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = (cwd: string, command: string, ...args: string[]) => {
  const env = { ...process.env, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.org" };
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...env, GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.org" },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};

/** A repository with these files added to the index. */
function repository(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), "libredi-real-data-"));
  created.push(dir);
  mkdirSync(join(dir, "scripts"));
  copyFileSync(script, join(dir, "scripts/check-real-data.mjs"));
  run(dir, "git", "init", "-q");
  add(dir, files);
  return dir;
}
function add(dir: string, files: Record<string, string | Buffer>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  run(dir, "git", "add", "-A");
}
const check = (dir: string, ...args: string[]) =>
  run(dir, process.execPath, "scripts/check-real-data.mjs", ...args);

const interchange = (sender: string) =>
  `UNB+UNOA:3+${sender}:14+9520000000035:14+301015:0830+IC1'UNH+1+ORDERS:D:96A:UN'UNT+2+1'UNZ+1+IC1'`;

describe("scripts/check-real-data.mjs", () => {
  it("passes on this repository", () => {
    expect(run(root, process.execPath, script)).toEqual({
      status: 0,
      output: "No file of a pilot and no real party in an EDIFACT segment is tracked.\n",
    });
  });

  it("passes on fictitious files and on words that look like a pilot's", () => {
    const dir = repository({
      "samples/order.edi": interchange("9520000000011"),
      "docs/pilot.md": "# The pilot, its pilot.yaml and its reports\n",
      "src/shadow.ts": "export {};\n",
      "reports/template.md": "no day\n",
      "src/gln.test.ts": 'const zeros = "NAD+BY+0000000000009::9\'";\n',
    });
    expect(check(dir).status).toBe(0);
  });

  it.each([
    "pilot.yaml",
    "my/pilot.yml",
    "differences.yaml",
    "x/reports/2030-10-15/differences.json",
    "reports/2030-10-15/summary.md",
    "srv/shadow/production/erp-orders/a.csv",
    "inbound/retail/done/a.edi",
    "theirs/orders/2030-10-15/1.csv",
  ])("refuses a file of a pilot, by its name: %s", (path) => {
    const result = check(repository({ [path]: "a value of SAMPLE RETAIL SA\n" }));
    expect(result.status).toBe(1);
    expect(result.output).toContain(`  ${path}\n`);
    expect(result.output).not.toContain("SAMPLE");
  });

  it.each([
    ["an interchange", "a/b c.txt", interchange(REAL)],
    ["one in a test", "src/x.test.ts", `const a = "NAD+BY+${REAL}::9'";\n`],
    ["one with other service characters", "x.edi", `UNB*UNOA;3*${REAL};14*9520000000035;14|`],
    ["one cut in lines", "x.edi", `UNB+UNOA:3+${REAL.slice(0, 5)}\r\n${REAL.slice(5)}:14'`],
    ["a party after a fictitious one", "x.edi", `NAD+BY+9520000000011::9'NAD+SU+${REAL}::9'`],
  ])("refuses a party that is not fictitious, whatever the file: %s", (_what, path, content) => {
    const result = check(repository({ [path]: content }));
    expect(result.status).toBe(1);
    expect(result.output).toContain(`  ${path}\n`);
    expect(result.output).not.toContain(REAL);
  });

  it.each([
    ["a DUNS", `NAD+BY+${"9".repeat(9)}::16'`],
    ["a SIRET", `UNB+UNOA:3+${"9".repeat(14)}:5+9520000000035:14'`],
    ["a GLN of a JSON or a YAML file", `"gln": "${REAL}"`],
    ["an interchange in UTF-16", Buffer.from(interchange(REAL), "utf16le")],
    ["one in a file that Git takes as binary", Buffer.from(`\0\x01${interchange(REAL)}`)],
  ])("refuses %s", (_what, content) => {
    expect(check(repository({ "a.txt": content }))).toMatchObject({ status: 1 });
  });

  it("takes dates, references and examples for what they are", () => {
    const dir = repository({
      "a.edi": `UNB+UNOA:3+9520000000011:14+9520000000035:14+20301015:0830+${"7".repeat(12)}'`,
      "b.ts": `const a = { NAD: { e1: "BY" }, at: "20301015" };\n`,
      "c.edi": "GIN+BJ+395200000000000012'LIN+1++09520000010010:EN'",
    });
    expect(check(dir).status).toBe(0);
  });

  it("does not read a piece of a segment in a program as a segment", () => {
    const piece = `["NAD+SN+", "NAD+QQQ+", /UNKNOWN_CODE/], ['0200000000', "40123456"]`;
    expect(check(repository({ "a.test.ts": piece, "b.ts": "x(`UNB+`, 4012345678)" })).status).toBe(
      0,
    );
    // A whole one in a text is still read.
    expect(check(repository({ "c.ts": `"NAD+BY+${REAL}::9'"` })).status).toBe(1);
  });

  it.each(["orders.zip", "a/prices.XLSX", "mail.eml"])(
    "refuses a file that it cannot read: %s",
    (path) => {
      expect(check(repository({ [path]: "x" })).status).toBe(1);
    },
  );

  it.each([":(exclude)x.edi", "a\nb.edi", "-dash.edi", "é ?.edi", "a\u001b[2Jb.edi"])(
    "reads a file whatever its name: %j",
    (name) => {
      // A name that Git would take for a pattern does not turn the check off for the others.
      const both = repository({ [name]: "nothing", "ok.edi": interchange(REAL) });
      expect(check(both).output).toContain("  ok.edi\n");
      const result = check(repository({ [name]: interchange(REAL) }));
      expect(result.status).toBe(1);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: what must not be there
      expect(result.output).not.toMatch(/\u001b|a\nb/);
    },
  );

  it("does not pass when it could not look", () => {
    const dir = repository({ "a.edi": "x" });
    rmSync(join(dir, ".git/objects"), { recursive: true });
    mkdirSync(join(dir, ".git/objects"));
    expect(check(dir).status).toBe(2);
  });

  it("stops a commit as a pre-commit hook, for what the commit adds only", () => {
    const dir = repository({ "README.md": "# Hello\n" });
    symlinkSync("../../scripts/check-real-data.mjs", join(dir, ".git/hooks/pre-commit"));
    run(dir, "chmod", "+x", "scripts/check-real-data.mjs");
    expect(run(dir, "git", "commit", "-q", "-m", "first").status).toBe(0);
    add(dir, { "a.edi": interchange(REAL) });
    const refused = run(dir, "git", "commit", "-q", "-m", "second");
    expect(refused.status).not.toBe(0);
    expect(refused.output).toContain("Take them out of the commit");
    expect(run(dir, "git", "log", "--format=%s").output).toBe("first\n");
    // As it is staged, not as the folder has it: corrected and not added again, it is refused.
    writeFileSync(join(dir, "a.edi"), interchange("9520000000011"));
    expect(check(dir, "--staged").status).toBe(1);
    run(dir, "git", "add", "-A");
    expect(run(dir, "git", "commit", "-q", "-m", "second").status).toBe(0);
  });

  it("refuses an option it does not know", () => {
    expect(check(repository({}), "--all").status).toBe(2);
  });
});
