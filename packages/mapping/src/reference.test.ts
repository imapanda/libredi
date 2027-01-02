import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { MappingError } from "./errors.ts";
import { compileMapping } from "./evaluate.ts";
import { FUNCTIONS, UNAVAILABLE_FUNCTIONS } from "./expression.ts";
import { LIBRARY } from "./library.ts";
import { DEFAULT_LIMITS } from "./limits.ts";
import { LINT_RULES } from "./lint.ts";

/*
 * docs/mapping-reference.md is what authors copy from: what it says an expression gives is what the
 * runner gives. Each row of its cheat sheet is run on the message of the page.
 */

const page = readFileSync(new URL("../../../docs/mapping-reference.md", import.meta.url), "utf8");
const sectionOf = (title: string): string => {
  const start = page.indexOf(`## ${title}\n`);
  expect(start, title).toBeGreaterThan(-1);
  const end = page.indexOf("\n## ", start + 1);
  return page.slice(start, end === -1 ? undefined : end);
};

/** The code between backticks, one or two of them. */
const codeIn = (cell: string): string[] =>
  [...cell.matchAll(/(`{1,2})(?!`)(.+?)(?<!`)\1(?!`)/g)].map((match) =>
    (match[2] as string).trim(),
  );

const MESSAGE = JSON.parse(/```json\n([\s\S]*?)```/.exec(page)?.[1] ?? "") as Record<
  string,
  unknown
>;

/** What an expression gives on the message of the page, or the code of its error. */
async function gives(expression: string, forEach: string | undefined, d?: unknown) {
  const lookups = { units: { PCE: "ST" } };
  const field = { expression };
  const fields = forEach === undefined ? { v: field } : { l: { forEach, fields: { v: field } } };
  const input = d === undefined ? MESSAGE : { ...MESSAGE, d };
  try {
    const output = await compileMapping({ lookups, fields }).run(input);
    if (forEach === undefined) return output["v"];
    return (output["l"] as { v: unknown }[])[0]?.v;
  } catch (error) {
    return { code: (error as MappingError).code };
  }
}

const meant = (code: string): unknown =>
  /^[A-Z_]+$/.test(code) ? { code } : (JSON.parse(code) as unknown);

describe("docs/mapping-reference.md", () => {
  const rows = sectionOf("JSONata cheat sheet")
    .split("\n")
    .filter((line) => /^\| (?!To |---)/.test(line))
    .map((line) => line.split(/(?<!\\) ?\|(?: |$)/).slice(1) as [string, string, string]);

  it("has a cheat sheet to run", () => {
    expect(rows.length).toBeGreaterThan(25);
  });

  it.each(rows)("%s: %s", async (_to, write, result) => {
    // What the page cannot show on an order, it says of another document.
    if (/\(outbound\)/.test(write)) return;
    const inList = /\(in a `forEach`(?: of `(\w+)`)?\)/.exec(write);
    const forEach = inList === null ? undefined : (inList[1] ?? "SG25");
    const expressions = codeIn(write.replace(/\(in a .*\)/, ""));
    expect(expressions.length).toBeGreaterThan(0);
    // "`a` for `d` = `x`; `b` for `y`": one expression on several values.
    const values = [...result.matchAll(/`([^`]+)` for (?:`d` = )?`([^`]+)`/g)];
    if (values.length > 0) {
      for (const [, expected = "", d = ""] of values) {
        const given = await gives(expressions[0] as string, forEach, JSON.parse(d));
        expect(given, `${expressions[0]} for ${d}`).toEqual(meant(expected));
      }
      return;
    }
    const expected = codeIn(result.replace(/;.*$/, "")).slice(0, expressions.length);
    expect(expected).toHaveLength(expressions.length);
    for (const [i, expression] of expressions.entries()) {
      const d = /\bd\b/.test(expression) ? "20301015" : undefined;
      expect(await gives(expression, forEach, d), expression).toEqual(meant(expected[i] as string));
    }
  });

  it("names only functions that exist", () => {
    const known = new Set([...FUNCTIONS, ...UNAVAILABLE_FUNCTIONS, ...Object.keys(LIBRARY)]);
    const named = [...page.matchAll(/\$([a-z]\w+)\(/gi)].map((match) => match[1] as string);
    expect(named.length).toBeGreaterThan(30);
    expect(named.filter((name) => !known.has(name))).toEqual([]);
  });

  it("says the limits that the runner has", () => {
    const limits = sectionOf("What the sandbox refuses").replace(/\s+/g, " ");
    const written = (value: number) => value.toLocaleString("en-US");
    for (const text of [
      `${DEFAULT_LIMITS.timeoutMs / 1000} second for all its fields`,
      `a list of ${written(DEFAULT_LIMITS.maxSequence)} items`,
      `a string of ${written(DEFAULT_LIMITS.maxStringLength)} characters`,
      `an output of ${written(DEFAULT_LIMITS.maxOutputSize)} characters`,
      `an object of ${written(DEFAULT_LIMITS.maxValueSize)} on the way`,
      `${DEFAULT_LIMITS.maxNesting} levels of nesting`,
      `at most ${written(DEFAULT_LIMITS.maxFields)} fields`,
      `an expression ${written(DEFAULT_LIMITS.maxExpressionLength)} characters`,
    ]) {
      expect(limits).toContain(text);
    }
    for (const name of UNAVAILABLE_FUNCTIONS) expect(limits).toContain(`\`$${name}\``);
  });

  it("explains every rule of the lint, and no other", () => {
    const listed = [...sectionOf("What the lint finds").matchAll(/^\| `([a-z-]+)` \|/gm)];
    expect(listed.map((match) => match[1])).toEqual([...LINT_RULES]);
  });
});
