import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * The development guide names every script of `scripts/`, in its table of the layout of the repository
 * and in its table of commands: a script that nobody can find is a script that nobody runs, and the
 * list had fallen behind more than once.
 */

const root = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const scripts = readdirSync(root("scripts"))
  .filter((name) => name.endsWith(".sh"))
  .sort();
const guide = readFileSync(root("docs/development.md"), "utf8");

describe("docs/development.md and scripts/", () => {
  it("has scripts to check", () => {
    expect(scripts.length).toBeGreaterThan(10);
  });

  it.each(scripts)("names %s in the layout of the repository", (name) => {
    const row = guide.split("\n").find((line) => line.startsWith("| `scripts/` |"));
    expect(row, "the row of scripts/ in the layout table").toBeDefined();
    expect(row).toContain(`\`${name}\``);
  });

  it.each(scripts)("tells what %s does, in the table of commands", (name) => {
    expect(guide, `a row of the commands for scripts/${name}`).toMatch(
      new RegExp(`^\\| \`[^|]*scripts/${name.replace(".", "\\.")}[^|]*\` \\|`, "m"),
    );
  });
});
