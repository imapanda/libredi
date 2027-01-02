import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { MappingError, MappingErrorData } from "./errors.ts";
import { compileMapping, type Mapping } from "./evaluate.ts";
import { closest, excerpt, kindAt, MAPPING_ERROR_REASONS } from "./explain.ts";
import { FUNCTIONS } from "./expression.ts";
import { argumentsAt, sidesAt } from "./source.ts";

const INPUT = {
  BGM: { e2: "PO-0001" },
  LIN: { e1: "one", e2: "7" },
  QTY: [{ e1: { c2: "12,50" } }, { e1: { c2: "7" } }],
  DTM: { e1: { c2: "20301315" } },
  amounts: { us: "1,234.50", fr: "1 234,50", empty: "", plain: "12.50" },
  lines: [{ q: "1" }, { q: "abc" }],
};

/** The error of one expression on the input above. */
async function failure(expression: string, input: unknown = INPUT): Promise<MappingErrorData> {
  return failureOf({ fields: { f: { expression } } }, input);
}

async function failureOf(mapping: Mapping, input: unknown = INPUT): Promise<MappingErrorData> {
  try {
    await compileMapping(mapping).run(input);
  } catch (error) {
    return (error as MappingError).toData();
  }
  throw new Error(`It does not fail: ${JSON.stringify(mapping.fields)}`);
}

/** What an author reads: the expression, why it fails, what is said, and where the caret is. */
const READ: [expression: string, reason: string, message: string, at: string][] = [
  // What does not parse.
  ["BGM.e2 &", "SYNTAX", 'The expression ends where a value is expected, after "BGM.e2 &".', "&"],
  [
    "$substring(BGM.e2, 1",
    "SYNTAX",
    'The expression ends where ")" is expected: a bracket is not closed.',
    "1",
  ],
  ["'PO", "SYNTAX", "A text is never closed: add the quote it starts with at its end.", "O"],
  [
    "BGM..e2",
    "SYNTAX",
    '".." cannot stand there, after "BGM": a value or an operator is missing before it.',
    "..",
  ],
  // What is not a function.
  [
    "$sumstring(BGM.e2, 1)",
    "UNKNOWN_FUNCTION",
    "There is no function $sumstring(). Did you mean $substring()?",
    "$sumstring(",
  ],
  [
    "$toNumber(BGM.e2)",
    "UNKNOWN_FUNCTION",
    "There is no function $toNumber(). Did you mean $number()?",
    "$toNumber(",
  ],
  [
    "$convertUnit(BGM.e2)",
    "UNKNOWN_FUNCTION",
    "There is no function $convertUnit().",
    "$convertUnit(",
  ],
  [
    "uppercase(BGM.e2)",
    "UNKNOWN_FUNCTION",
    "uppercase() is a function without its dollar: write $uppercase().",
    "uppercase(",
  ],
  [
    "BGM.e2(1)",
    "UNKNOWN_FUNCTION",
    "BGM.e2 is a value, not a function: it cannot be followed by (...).",
    "(",
  ],
  // Numbers: what a message holds is text.
  [
    "$number(QTY[0].e1.c2)",
    "NOT_A_NUMBER",
    '$number() cannot read a number: QTY[0].e1.c2 gives "12,50". Turn the decimal comma into a point: $number($replace(QTY[0].e1.c2, ",", ".")).',
    "$number(",
  ],
  [
    "$number(amounts.us)",
    "NOT_A_NUMBER",
    '$number() cannot read a number: amounts.us gives "1,234.50". Take out what separates the thousands: $number($replace(amounts.us, /[\\s,\']/, "")).',
    "$number(",
  ],
  [
    "$number(amounts.fr)",
    "NOT_A_NUMBER",
    '$number() cannot read a number: amounts.fr gives "1 234,50". Take out what separates the thousands, then turn the decimal comma into a point: $number($replace($replace(amounts.fr, /[\\s.\']/, ""), ",", ".")).',
    "$number(",
  ],
  [
    "$number(amounts.empty)",
    "NOT_A_NUMBER",
    '$number() cannot read a number: amounts.empty gives "". Leave the field out when there is no value: amounts.empty != "" ? $number(amounts.empty).',
    "$number(",
  ],
  [
    "LIN.e2 * 2",
    "NOT_A_NUMBER",
    '"*" needs a number on its left: LIN.e2 gives "7". It is a text, as every value of a message: convert it, $number(LIN.e2).',
    "*",
  ],
  [
    "1 + LIN.e1",
    "NOT_A_NUMBER",
    '"+" needs a number on its right: LIN.e1 gives "one". Read another element, or guard the field for the messages that have no number there.',
    "+",
  ],
  [
    "[1..LIN.e2]",
    "NOT_A_NUMBER",
    '".." needs a whole number on its right: LIN.e2 gives "7". It is a text, as every value of a message: convert it, $number(LIN.e2).',
    "..",
  ],
  // The call that failed, and not the one around it.
  [
    "$map(lines.q, $number)",
    "NOT_A_NUMBER",
    '$number() cannot read a number: an item of lines.q gives "abc". Read another element, or guard the field for the messages that have no number there.',
    "$map(",
  ],
  [
    "$map(lines, function($l){ $number($l.q) })",
    "NOT_A_NUMBER",
    '$number() cannot read a number: $l.q gives "abc". Read another element, or guard the field for the messages that have no number there.',
    "$number(",
  ],
  // Arguments.
  [
    "$substring(QTY, 1)",
    "WRONG_ARGUMENT",
    "$substring() needs a text as its argument 1: QTY gives a list of 2 items. Pick one of them, such as QTY[0], or go through them, QTY.$substring($, 1).",
    "$substring(",
  ],
  [
    "$sum(QTY.e1.c2)",
    "WRONG_ARGUMENT",
    "$sum() needs a list of numbers as its argument 1: QTY.e1.c2 gives a list of 2 items. The values of a message are texts: convert each, QTY.e1.c2.$number($).",
    "$sum(",
  ],
  [
    "$uppercase($number(LIN.e2))",
    "WRONG_ARGUMENT",
    "$uppercase() needs a text as its argument 1: $number(LIN.e2) gives 7. Turn it into a text: $string($number(LIN.e2)).",
    "$uppercase(",
  ],
  [
    "$lookup(LIN)",
    "WRONG_ARGUMENT",
    "$lookup() needs a text as its argument 2, and there is none.",
    "$lookup(",
  ],
  ["$trim(BGM.e2, 2)", "WRONG_ARGUMENT", "$trim() takes 1 argument at most.", "$trim("],
  [
    "$uppercase(BGM)",
    "WRONG_ARGUMENT",
    "$uppercase() needs a text as its argument 1: BGM gives an object (e2). Read one of its elements.",
    "$uppercase(",
  ],
  [
    "$replace(BGM.e2, 'P', 1)",
    "WRONG_ARGUMENT",
    "One of the arguments of $replace() is of another kind than it takes: a text, a text or a function or a regular expression, a text or a function or a regular expression, a number.",
    "$replace(",
  ],
  [
    "QTY ~> $join(',')",
    "WRONG_ARGUMENT",
    "$join() needs a list of texts as its argument 1 (the left of ~> is the first): QTY gives a list of 2 items. One of its items is of another kind.",
    "$join(",
  ],
  [
    "$number(LIN.e2) ~> $formatBase('2')",
    "WRONG_ARGUMENT",
    "$formatBase() needs a number as its argument 2 (the left of ~> is the first): it is \"2\". Turn it into a number: $number('2').",
    "$formatBase(",
  ],
  // Dates.
  [
    '$toMillis(DTM.e1.c2, "[Y0001][M01][D01]")',
    "NOT_A_DATE",
    '$toMillis() cannot read a date that exists: DTM.e1.c2 gives "20301315", with the picture "[Y0001][M01][D01]". Check the date, then the order of the day and the month in the picture.',
    "$toMillis(",
  ],
  [
    "$toMillis(DTM.e1.c2)",
    "NOT_A_DATE",
    '$toMillis() cannot read a date: DTM.e1.c2 gives "20301315". Without a picture it reads 2030-10-15 or 2030-10-15T08:30:00Z: read 20301015 with $fromEdiDate(date, "102"), or give its picture, "[Y0001][M01][D01]".',
    "$toMillis(",
  ],
  [
    '$fromMillis(0, "[Y0001")',
    "WRONG_PICTURE",
    "The picture given to $fromMillis() is wrong. No matching closing bracket ']' in date/time picture string",
    "$fromMillis(",
  ],
  // The others.
  [
    "LIN.e2 > 5",
    "NOT_COMPARABLE",
    '">" compares two numbers or two texts: LIN.e2 gives "7", and 5 is on the right. Convert the text: $number(LIN.e2).',
    ">",
  ],
  [
    "$single(lines)",
    "NOT_ONE_RESULT",
    "$single() needs exactly one result, and lines gives several. Narrow the condition, or take the first with [0].",
    "$single(",
  ],
  [
    "{LIN: 1}",
    "WRONG_KEY",
    'The name of a property must be a text, and it is an object (e1, e2). Put a name in quotes, as in {"name": value}.',
    "{",
  ],
  ['BGM.e9 ?? $error("BGM has no element 9")', "RAISED", "BGM has no element 9", "$error("],
];

describe("an error of a mapping says what was read, what it gave and what to change", () => {
  it.each(READ)("%s", async (expression, reason, message, at) => {
    const error = await failure(expression);
    expect(error).toMatchObject({ reason, message, field: "f", expression });
    expect(error.code).toBe(reason === "SYNTAX" ? "INVALID_EXPRESSION" : "EXPRESSION_FAILED");
    // The position is the end of the token at fault, in characters.
    expect(expression.slice(0, error.position ?? 0).endsWith(at), `at ${error.position}`).toBe(
      true,
    );
  });

  it("carries the parts of its message, for a program", async () => {
    expect(await failure("$number(QTY[0].e1.c2)")).toMatchObject({
      reads: "QTY[0].e1.c2",
      found: '"12,50"',
    });
  });

  it("blames the member that failed when several do, side by side", async () => {
    const input = { c: { d: "zz" }, e: "yy" };
    for (const expression of [
      "[$number(c.d), $number(e)]",
      '{"p": $number(c.d), "q": $number(e)}',
      "[$number(e), $number(c.d)]",
      "c.d * 2 + e * 2",
    ]) {
      const { reads, found, message, position } = await failure(expression, input);
      const values: Record<string, string> = { "c.d": '"zz"', e: '"yy"' };
      expect(found, expression).toBe(values[reads ?? ""]);
      expect(message).toContain(`${reads} gives ${found}`);
      // And the place is that of the same member.
      const after = expression.slice((position ?? 0) - 1);
      const before = expression.slice(0, position ?? 0);
      expect(after.startsWith(`(${reads})`) || before.endsWith(`${reads} *`), before).toBe(true);
    }
  });

  it("keeps the words of JSONata for its other errors", async () => {
    expect((await failure("$formatBase(1, 99)")).message).toBe(
      "The radix of the formatBase function must be between 2 and 36. It was given 99",
    );
    expect((await failure("$sqrt(-4)")).message).toBe(
      "The sqrt function cannot be applied to a negative number: -4",
    );
  });

  it("follows its own advice: what it says to write works", async () => {
    for (const [expression, advice, value] of [
      ["$number(QTY[0].e1.c2)", '$number($replace(QTY[0].e1.c2, ",", "."))', 12.5],
      ["$number(amounts.us)", '$number($replace(amounts.us, /[\\s,\']/, ""))', 1234.5],
      ["LIN.e2 * 2", "$number(LIN.e2)", 7],
      ["$sum(QTY[1].e1.c2)", "QTY[1].e1.c2.$number($)", 7],
      ["$uppercase(5)", "$string(5)", "5"],
      ["$substring(QTY, 1)", "QTY[0]", { e1: { c2: "12,50" } }],
      ["$uppercase(QTY.e1.c2)", "QTY.e1.c2.$uppercase($)", ["12,50", "7"]],
      ["$substring(QTY.e1.c2, 0, 1)", "QTY.e1.c2.$substring($, 0, 1)", ["1", "7"]],
      ["$round(LIN.e2, 1)", "$number(LIN.e2)", 7],
      ['$formatNumber(amounts.plain, "0.00")', "$number(amounts.plain)", 12.5],
      ['$formatInteger(LIN.e2, "000")', "$number(LIN.e2)", 7],
      ["$pad($count(QTY), 5)", "$string($count(QTY))", "2"],
      ["$substring($count(QTY), 0, 2)", "$string($count(QTY))", "2"],
      ['$count(QTY) ~> $pad(-5, "0")', "$string($count(QTY))", "2"],
    ] as const) {
      expect((await failure(expression)).message, expression).toContain(advice);
      const output = await compileMapping({ fields: { f: { expression: advice } } }).run(INPUT);
      expect(output, advice).toEqual({ f: value });
    }
    const guarded = "$number(amounts.empty)";
    expect((await failure(guarded)).message).toContain(
      'amounts.empty != "" ? $number(amounts.empty)',
    );
    const fixed = { f: { expression: 'amounts.empty != "" ? $number(amounts.empty)' } };
    expect(await compileMapping({ fields: fixed }).run(INPUT)).toEqual({});
  });

  it("blames the first argument, and not a right one after it, for every function", async () => {
    const wrong: [call: string, kind: string][] = [
      ['$formatNumber(LIN.e2, "0.00")', "a number"],
      ['$formatInteger(LIN.e2, "0")', "a number"],
      ['$fromMillis(LIN.e2, "[Y0001]")', "a number"],
      ["$formatBase(LIN.e2, 2)", "a number"],
      ["$round(LIN.e2, 1)", "a number"],
      ["$power(LIN.e2, 1)", "a number"],
      ["$pad(5, 5)", "a text"],
      ["$substring(5, 1, 1)", "a text"],
      ['$substringBefore(5, "a")', "a text"],
      ['$substringAfter(5, "a")', "a text"],
      ['$contains(5, "a")', "a text"],
      ['$split(5, "a")', "a text"],
      ['$replace(5, "a", "b")', "a text"],
      ['$toMillis(5, "[Y0001]")', "a text"],
      ['$parseInteger(5, "0")', "a text"],
    ];
    for (const [call, kind] of wrong) {
      const { message, reads } = await failure(call);
      expect(message, call).toMatch(new RegExp(`needs ${kind} as its argument 1\\b`));
      expect(reads, call).toBe(call.includes("LIN") ? "LIN.e2" : "5");
    }
  });

  it("says which item it was in, through every forEach", async () => {
    const quantity = { expression: "$number(q)" };
    const error = await failureOf({
      fields: { rows: { forEach: "lines", fields: { quantity } } },
    });
    expect(error).toMatchObject({ field: "rows[1].quantity", reads: "q" });
    expect(error.message).toMatch(/there\. \(item 2 of lines\)$/);
    const nested = await failureOf(
      {
        fields: {
          a: { forEach: "orders", fields: { b: { forEach: "lines", fields: { quantity } } } },
        },
      },
      { orders: [{ lines: [{ q: "1" }] }, { lines: [{ q: "1" }, { q: "x" }] }] },
    );
    expect(nested.message).toMatch(/\(item 2 of lines, item 2 of orders\)$/);
  });

  it("names the expression for a limit, and for a function a mapping may not call", async () => {
    expect(await failure("$count([1..2000000])")).toMatchObject({
      code: "TOO_LONG",
      limit: "maxSequence",
      expression: "$count([1..2000000])",
    });
    expect(await failure('"at " & $now()')).toMatchObject({
      code: "UNAVAILABLE_FUNCTION",
      expression: '"at " & $now()',
      position: 12,
    });
  });
});

describe("an error quotes little of a partner's document (ADR 14)", () => {
  // Every way for an expression to fail on a value, with a value that is long and recognizable.
  const WAYS = [
    "$number(v)",
    "v * 2",
    "2 - v",
    "-v",
    "[1..v]",
    "v < 2",
    "$sum(v)",
    "$round(v)",
    "$toMillis(v)",
    '$toMillis(v, "[Y0001]")',
    "$fromMillis(v)",
    "$formatNumber(1, v)",
    "$fromMillis(0, v)",
    "$uppercase(w)",
    "$uppercase([w])",
    "$join([w])",
    "{w: 1}",
    "$lookup(v, w)",
    "$map([v], $number)",
    "$sqrt(v)",
    "$parseInteger(v, v)",
    "$decodeUrl(v)",
    "$formatBase(2, v)",
    "$w ~> |$|v|",
    "w ~> |$|v|",
    "w ~> |$|{}, w|",
    "[w, v]^(v)",
    "[1, v]^($)",
    "{v: 1, $string(v): 2}",
    "$match(v, w)",
    "$single([v, v])",
    "$reduce([v], $number)",
    "v ~> w",
    "$replace(v, /./, 1)",
    "$replace(v, /./, function($m){ 1 })",
  ];

  // With spaces, line ends and quotes too, which a message may write in another way.
  const SECRETS = ["Zx%9".repeat(50), "Zx  %9".repeat(40), 'Z"x\n\n%9 \\'.repeat(30)];
  const bare = (text: string) => text.replace(/\\n|[\s"\\?]/g, "");
  const each = WAYS.flatMap((way) => SECRETS.map((secret) => [way, secret] as const));

  it.each(each)("%s on %j", async (expression, secret) => {
    const input = { v: secret, w: { name: secret, list: [secret] } };
    for (const variant of [input, { v: { name: secret }, w: [secret, secret] }]) {
      const error = await failure(expression, variant).catch(() => undefined);
      const text = JSON.stringify(error ?? "");
      expect(bare(text), text.slice(0, 400)).not.toContain(bare(secret).slice(0, 33));
      expect((error?.message ?? "").length).toBeLessThan(700);
    }
  });

  it("a text of $error() is the author's, cut when it is long", async () => {
    const { message } = await failure('$error("unknown unit " & $pad("", 1000, "x"))');
    expect(message).toMatch(/^unknown unit x+\.\.\.$/);
    expect(message).toHaveLength(303);
  });
});

describe("the parts of an explanation", () => {
  it("describes a value in a few words", () => {
    const values: [unknown, string][] = [
      ["12,50", '"12,50"'],
      ["x".repeat(33), `"${"x".repeat(32)}..."`],
      ["a\u0007b\n".repeat(20), `"${"a?b?".repeat(8)}..."`],
      ['"'.repeat(40), `"${'"'.repeat(32)}..."`],
      [5, "5"],
      [null, "null"],
      [undefined, "nothing"],
      [[1], "a list of 1 item"],
      [[], "a list of 0 items"],
      [{}, "an empty object"],
      [{ a: 1, b: 2, c: 3, d: 4 }, "an object (a, b, c, ...)"],
      [() => 1, "a function"],
    ];
    for (const [value, text] of values) expect(excerpt(value)).toBe(text);
  });

  it("reads what a function takes from its signature", () => {
    const places: [string, number, string | undefined][] = [
      ["<s-nn?:s>", 1, "a text"],
      ["<s-nn?:s>", 3, "a number"],
      ["<s-nn?:s>", 4, undefined],
      ["<a<n>:n>", 1, "a list of numbers"],
      ["<a<s>s?:s>", 2, "a text"],
      ["<s-(sf)(sf)n?:s>", 2, "a text or a function or a regular expression"],
      ["<s-f<s:o>n?:a<o>>", 3, "a number"],
      ["<x-b?:s>", 1, "a value"],
    ];
    for (const [signature, index, kind] of places) {
      expect(kindAt(signature, index), `${signature} ${index}`).toBe(kind);
    }
  });

  it("suggests a name only when one is close", () => {
    expect(closest("lengtx", FUNCTIONS)).toBe("length");
    expect(closest("mpa", FUNCTIONS)).toBe("map");
    expect(closest("upperCase", FUNCTIONS)).toBe("uppercase");
    expect(closest("convertUnit", FUNCTIONS)).toBeUndefined();
  });

  it("finds the arguments of a call and the sides of an operator as they are written", () => {
    const call = (source: string, name: string) =>
      argumentsAt(source, source.indexOf(name) + name.length);
    expect(call('$replace(name, /a,(b)/, ")", 2) & "x"', "$replace(")).toEqual([
      "name",
      "/a,(b)/",
      '")"',
      "2",
    ]);
    expect(call("$sum(/* a, b */ QTY.e1)", "$sum(")).toEqual(["QTY.e1"]);
    expect(call("$f()", "$f(")).toEqual([]);
    expect(call("$f(«a, {b}», 1)", "$f(")).toEqual(["«a, {b}»", "1"]);
    const sides = (source: string, operator: string) =>
      sidesAt(source, source.indexOf(operator) + operator.length);
    expect(sides("a + b * -c & d", "*")).toEqual({ left: "b", right: "-c" });
    expect(sides("x ? a.b - 1 : 2", "-")).toEqual({ left: "a.b", right: "1" });
    expect(sides("(a - b) < c[d > 1] and e", "<")).toEqual({ left: "(a - b)", right: "c[d > 1]" });
  });

  it("never fails on a text, whatever it is", () => {
    const text = fc.string({
      unit: fc.constantFrom(..."ab1.$()[]{}\"'`/\\*+-,:? «»<>=&|~^%#@;".split("")),
      maxLength: 30,
    });
    fc.assert(
      fc.property(text, fc.nat(30), (source, position) => {
        for (const part of argumentsAt(source, position)) expect(source).toContain(part);
        const sides = sidesAt(source, position);
        if (sides !== undefined) expect(source).toContain(sides.left);
      }),
      { numRuns: 2_000 },
    );
  });
});

describe("what it says to do about a number", () => {
  it("gives the number when it is followed, however the number is written", async () => {
    const written = fc.record({
      sign: fc.constantFrom("", "-"),
      groups: fc.tuple(
        fc.integer({ min: 1, max: 999 }).map(String),
        fc.array(
          fc.integer({ min: 0, max: 999 }).map((group) => String(group).padStart(3, "0")),
          { maxLength: 3 },
        ),
      ),
      separator: fc.constantFrom("", ".", ",", " ", "'", "\u00a0", "\u202f"),
      mark: fc.constantFrom(".", ","),
      decimals: fc.constantFrom("", "5", "50", "125"),
      around: fc.constantFrom("", " ", "\n"),
    });
    await fc.assert(
      fc.asyncProperty(
        written,
        async ({ sign, groups: [first, others], separator, mark, decimals, around }) => {
          // `1,234` and `1.234` can be two numbers: an author knows which, and the advice cannot.
          fc.pre(separator !== mark && !(decimals === "" && others.length === 1));
          const end = decimals === "" ? "" : mark + decimals;
          const q = `${around}${sign}${[first, ...others].join(separator)}${end}${around}`;
          let expression = "$number(q)";
          try {
            await compileMapping({ fields: { f: { expression } } }).run({ q });
          } catch {
            expression =
              /: (\$number\(.*\))\.$/.exec((await failure(expression, { q })).message)?.[1] ?? "";
            expect(expression, q).not.toBe("");
          }
          const number = Number(`${sign}${first}${others.join("")}${decimals && `.${decimals}`}`);
          const { f } = await compileMapping({ fields: { f: { expression } } }).run({ q });
          expect(f, `${JSON.stringify(q)}: ${expression}`).toBe(number);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("docs/validation-errors.md", () => {
  it("explains every reason, and no other", () => {
    const page = readFileSync(
      new URL("../../../docs/validation-errors.md", import.meta.url),
      "utf8",
    );
    const section = page.slice(page.indexOf("## Errors of a mapping"));
    const listed = [...section.matchAll(/^\| `([A-Z_]+)` \|/gm)].map((match) => match[1]);
    expect(listed).toEqual(expect.arrayContaining([...MAPPING_ERROR_REASONS]));
    const codes = [...section.matchAll(/^\| `([A-Z_]+)` \|/gm)].length;
    expect(codes).toBe(new Set(listed).size);
  });
});
