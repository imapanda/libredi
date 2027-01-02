import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * docs/failure-modes.md names the test of each case: a test that is renamed or removed must take its
 * row with it, or the page would promise what nothing checks any more.
 */

const root = new URL("../../../", import.meta.url);
const page = readFileSync(new URL("docs/failure-modes.md", root), "utf8");
const named = [
  ...new Set(
    [
      ...page.matchAll(/`((?:packages|services|scripts)\/[^`]+(?:\.test\.ts|_test\.go|\.sh))`/g),
    ].map((match) => match[1] as string),
  ),
];

describe("docs/failure-modes.md", () => {
  it("names tests", () => {
    expect(named.length).toBeGreaterThan(8);
  });

  it.each(named)("%s exists", (path) => {
    expect(existsSync(fileURLToPath(new URL(path, root)))).toBe(true);
  });

  it("gives every case of a service a test", () => {
    const rows = page
      .split("\n")
      .filter((line) => /^\| (?!What fails|Call|---)/.test(line))
      // The table of the time limits has three columns, those of the cases at least four.
      .filter((line) => line.split(/(?<!\\)\|/).length > 5);
    expect(rows.length).toBeGreaterThan(15);
    for (const row of rows) {
      const test =
        row
          .split(/(?<!\\)\|/)
          .at(-2)
          ?.trim() ?? "";
      expect(test, row.slice(0, 120)).toMatch(/^(`.+`|The same)$/);
    }
  });
});
