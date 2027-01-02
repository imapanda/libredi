import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import fc from "fast-check";
import jsonata from "jsonata";
import { describe, expect, it } from "vitest";
import type { MappingError } from "./errors.ts";
import { compileMapping } from "./evaluate.ts";
import { FUNCTIONS, UNAVAILABLE_FUNCTIONS } from "./expression.ts";
import { DEFAULT_LIMITS, type Limits } from "./limits.ts";

/*
 * The functions of JSONata that the runner replaces give what the built-in ones give: every result
 * is compared with that of the engine without the runner, on random values.
 */

/** What an expression gives in the runner, or the code of its error. */
async function ours(expression: string, input: unknown, limits: Partial<Limits> = {}) {
  try {
    const mapping = { fields: { v: { expression } } };
    return (await compileMapping(mapping, { ...DEFAULT_LIMITS, ...limits }).run(input))["v"];
  } catch (error) {
    return { error: (error as MappingError).code };
  }
}

/** What the engine gives by itself, as JSON, or that it failed. */
async function builtin(expression: string, input: unknown): Promise<unknown> {
  try {
    const value = (await jsonata(expression).evaluate(input)) ?? undefined;
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  } catch {
    return { error: "EXPRESSION_FAILED" };
  }
}

const same = async (expression: string, input: unknown): Promise<void> => {
  expect(await ours(expression, input), expression).toEqual(await builtin(expression, input));
};

const key = fc.constantFrom("a", "b", "c", "__proto__", "constructor");
const scalar = fc.oneof(
  fc.string({ maxLength: 3 }),
  fc.integer({ min: -3, max: 3 }),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.boolean(),
  fc.constant(null),
);
const { data } = fc.letrec((tie) => ({
  data: fc.oneof(
    { depthSize: "small" },
    scalar,
    fc.array(tie("data"), { maxLength: 4 }),
    fc.dictionary(key, tie("data"), { maxKeys: 3 }),
  ),
}));
const list = fc.array(data, { maxLength: 6 });

describe("the functions the runner replaces give what JSONata's own give", () => {
  const check = (expression: string, input: fc.Arbitrary<unknown>, numRuns = 300) =>
    fc.assert(
      fc.asyncProperty(input, (value) => same(expression, value)),
      { numRuns },
    );

  it("$string, plain and indented", async () => {
    const input = fc.record({ x: data, pretty: fc.boolean() });
    await check("$string(x)", input);
    await check("$string(x, pretty)", input);
    await check("$string($)", list);
    await check('"" & x', input);
    await same("$string($uppercase)", {});
    await same('$string({"f": $uppercase, "n": 0.1 + 0.2})', {});
    await same("$string(1/0)", {});
  });

  it("$distinct, where the order of the keys does not count", async () => {
    await check("$distinct(x)", fc.record({ x: fc.oneof(list, data) }));
    await check("$distinct(x.a)", fc.record({ x: list }));
    await same("$distinct(x)", { x: [{ a: 1, b: [2] }, { b: [2], a: 1 }, 1, "1", 1, null, null] });
    await same("$count($distinct([$uppercase, $uppercase, $lowercase]))", {});
  });

  it("$sort, of numbers, of texts, and of anything else, which fails", async () => {
    const texts = fc.array(fc.string({ maxLength: 3 }), { maxLength: 8 });
    const numbers = fc.array(fc.double({ noNaN: true, noDefaultInfinity: true }), { maxLength: 8 });
    await check("$sort(x)", fc.record({ x: fc.oneof(texts, numbers, list) }));
    await check(
      "$sort(x, function($a, $b){ $a < $b })",
      fc.record({ x: fc.oneof(texts, numbers) }),
    );
    await same("$sort([3, 1, 2], $append)", {});
    await same("$sort(missing)", {});
    await same("$sort(x)", { x: "one" });
  });

  it("$spread", async () => {
    await check("$spread(x)", fc.record({ x: data }));
    await check("$spread(x).a", fc.record({ x: list }));
    await same("$spread([])", {});
    await same("$spread({})", {});
    await same("$spread([[]])", {});
    await same("$spread(missing)", {});
  });

  it("$merge, of light objects and of heavy ones", async () => {
    const object = fc.dictionary(key, data, { maxKeys: 3 });
    const heavy = object.map((o) => ({ ...o, text: "x".repeat(2_000) }));
    const objects = fc.array(fc.oneof(object, heavy), { maxLength: 4 });
    await check("$merge(a)", objects);
    await check("$merge([$merge(a), $merge(a)])", objects, 100);
    await check("$reduce(a, function($m, $o) { $merge([$m, $o]) }, {})", objects, 100);
  });

  it("$clone, as the transform operator calls it", async () => {
    await check('x ~> |$|{"z": 1}, ["a"]|', fc.record({ x: data }));
    await same('$clone({"a": [1, {"b": null}]})', {});
  });

  it("$replace of a text, with and without a limit", async () => {
    const text = fc.string({ unit: fc.constantFrom("a", "b", "$", "1", "é"), maxLength: 12 });
    const input = fc.record({ s: text, p: text, r: text, n: fc.integer({ min: -1, max: 3 }) });
    await check("$replace(s, p, r)", input);
    await check("$replace(s, p, r, n)", input);
    await same('$replace(missing, "a", "b")', {});
  });

  it("$replace of a regular expression, with groups, a limit and a function", async () => {
    const text = fc.string({ unit: fc.constantFrom("a", "b", "c", " "), maxLength: 12 });
    const replacement = fc.string({
      unit: fc.constantFrom("$", "$0", "$1", "$2", "$12", "$$", "x", "3"),
      maxLength: 6,
    });
    const input = fc.record({ s: text, r: replacement, n: fc.integer({ min: 0, max: 3 }) });
    for (const pattern of [
      "/a/",
      "/(a)|(b)/",
      "/((a)(b))+/i",
      "/(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)/",
    ]) {
      await check(`$replace(s, ${pattern}, r, n)`, input, 150);
    }
    await same('$replace("a1b2", /[0-9]/, function($m){ "<" & $m.match & ">" })', {});
    await same('$replace("a1b2", /([a-z])([0-9])/, function($m){ $m.groups[1] })', {});
    await same('$replace("a1", /[0-9]/, function($m){ 1 })', {});
    await same('$replace("abc", /x*/, "y")', {});
  });

  it("applied in part, which JSONata does by reading the names of their parameters", async () => {
    for (const expression of [
      '($f := $join(?, ","); $f(["a", "b"]))',
      '($f := $pad(?, 4, "0"); $f("7"))',
      '($f := $replace(?, "a", "b"); $f("banana"))',
      '($f := $replace(?, /a/, "b", 1); $f("banana"))',
      '($f := $replace(?, /n/, function($m){ "<" & $m.match & ">" }); $f("banana"))',
      "($f := $distinct(?); $f([1, 1, 2]))",
      '($f := $spread(?); $f({"a": 1, "b": 2}))',
      '($f := $toMillis(?, "[Y0001][M01][D01]"); $f("20300115"))',
      '["b", "a"] ~> $join("-") ~> $replace("-", "+")',
    ]) {
      await same(expression, {});
    }
    // The built-in one has a default value there, and cannot be applied in part.
    expect(await ours('($f := $string(?, false); $f({"a": 1}))', {})).toBe('{"a":1}');
  });

  it("every function of JSONata, given to another one, which reads how many parameters it has", async () => {
    for (const expression of [
      '$map(["a", "b"], $uppercase)',
      '$map(["a", "b"], $length) ~> $sum()',
      "$map([[1, 2], [3]], $count)",
      "$reduce([[1], [2], [3]], $append)",
      '$reduce(["a", "b"], $substringBefore)',
      '$filter([1, "", 0, "x"], $boolean)',
      '$each({"a": 1, "b": 2}, $string)',
      "$map([1, 2], $string)",
      '$map([["a", "b"], "c"], $join)',
      "$map([[1, 1], [2]], $distinct)",
      '$map([{"a": 1}, {"b": 2}], $spread)',
      "$map([[2, 1], [3]], $sort)",
      '$map(["a", "b"], $pad)',
      '$map([{"a": 1}], $clone)',
      '$sift({"a": 1, "b": null}, $boolean)',
      "$single([0, 1], $boolean)",
      '$map(["1", "2"], $number)',
      "$map([1.5, 2.5], $round)",
      '($f := $substring(?, 1); $map(["abc", "de"], $f))',
      '($f := $formatNumber(?, "0.00"); $map([1, 2.345], $f))',
    ]) {
      await same(expression, {});
    }
  });

  it("knows every function the engine has: an upgrade that adds one fails here", () => {
    const engine = readFileSync(createRequire(import.meta.url).resolve("jsonata"), "utf8");
    const bound = [...engine.matchAll(/staticFrame\.bind\('(\w+)'/g)].map((match) => match[1]);
    expect(bound.length).toBeGreaterThan(50);
    expect([...FUNCTIONS, ...UNAVAILABLE_FUNCTIONS].sort()).toEqual(
      [...new Set([...bound, "now", "millis"])].sort(),
    );
  });

  it("refuses a function where $replace would write its code into the text", async () => {
    expect(await ours('$replace("abc", "b", function($m){ "z" })', {})).toEqual({
      error: "EXPRESSION_FAILED",
    });
  });
});

describe("the functions the runner replaces stop at the limits", () => {
  const limits = { maxStringLength: 100, maxValueSize: 20_000, maxSequence: 1_000 };
  const big = "x".repeat(60);

  it.each([
    ["$string(list)", "maxStringLength"],
    ["$string(list, true)", "maxStringLength"],
    ['$replace(big, "x", "yy")', "maxStringLength"],
    ['$replace(big, /x/, "yy")', "maxStringLength"],
    ['$replace(big, /x/, function($m){ "yy" })', "maxStringLength"],
    ["$join([big, big])", "maxStringLength"],
    ["$spread([[1..600], [1..600]])", "maxSequence"],
    ["$distinct([1..20].$root.list)", "maxValueSize"],
    ["$spread([1..20].$root.list)", "maxValueSize"],
  ])("%s", async (expression, limit) => {
    const mapping = { fields: { v: { expression } } };
    const run = compileMapping(mapping, { ...DEFAULT_LIMITS, ...limits }).run({
      big,
      list: Array.from({ length: 30 }, () => "abc".repeat(30)),
    });
    await expect(run).rejects.toMatchObject({ field: "v", limit });
  });

  it("a function called without a step between two calls, when the time is over", async () => {
    // One step for JSONata, of 25 minutes.
    for (const expression of [
      "$count($reduce([1..1000000], $append))",
      "$count($sort([1..1000000], $append))",
    ]) {
      const started = Date.now();
      const run = compileMapping(
        { fields: { v: { expression } } },
        { ...DEFAULT_LIMITS, timeoutMs: 300 },
      ).run({});
      await expect(run).rejects.toMatchObject({ code: "TIMEOUT", limit: "timeoutMs" });
      expect(Date.now() - started).toBeLessThan(10_000);
    }
  }, 30_000);

  it.each([
    '$formatInteger(1, $pad("", 2000, "0,"))',
    '$parseInteger("1", $pad("", 2000, "0,"))',
    '$formatNumber(1, $pad("", 2000, "0"))',
    '$fromMillis(0, $pad("", 2000, "[Y]"))',
    '$toMillis("2030", $pad("", 2000, "[Y]"))',
  ])("a picture longer than any real one: %s", async (expression) => {
    const run = compileMapping({ fields: { v: { expression } } }).run({});
    await expect(run).rejects.toMatchObject({ code: "TOO_LONG", limit: "maxPictureLength" });
  });

  it("but not before: a result of exactly the limit passes", async () => {
    const only = { maxStringLength: 100 };
    expect(await ours('$replace(s, "x", "yy")', { s: "x".repeat(50) }, only)).toHaveLength(100);
    expect(await ours('$replace(s, /x/, "yy")', { s: "x".repeat(50) }, only)).toHaveLength(100);
    // ["xxx...x"] and its quotes: 100 characters.
    expect(await ours("$string([s])", { s: "x".repeat(96) }, only)).toHaveLength(100);
    expect(await ours("$string([s])", { s: "x".repeat(97) }, only)).toEqual({ error: "TOO_LONG" });
    // A fraction can be shorter as text than the number in memory: 0.1 + 0.2 is written 0.3.
    expect(await ours("$string([1..24].(0.1 + 0.2))", {}, only)).toHaveLength(97);
  });
});
