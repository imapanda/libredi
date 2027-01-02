import { readFileSync } from "node:fs";
import { evaluateMapping } from "@libredi/contracts/reference-evaluator";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { MappingError } from "./errors.ts";
import { compileMapping } from "./evaluate.ts";
import { LIBRARY } from "./library.ts";
import { DEFAULT_LIMITS } from "./limits.ts";

/** Time enough on a busy machine. */
const LIMITS = { ...DEFAULT_LIMITS, timeoutMs: 20_000 };

/** What an expression gives in the runner. */
const gives = async (expression: string, input: unknown = {}) =>
  (await compileMapping({ fields: { v: { expression } } }, LIMITS).run(input))["v"];

/** Why it fails, as its author reads it. */
const says = async (expression: string, input: unknown = {}) => {
  const error = await gives(expression, input).then(
    (value) => new Error(`It gives ${JSON.stringify(value)}`),
    (reason: unknown) => reason as MappingError,
  );
  return "reason" in error ? [error.reason, error.message] : [error.message];
};

/** A decimal as a canonical text, and its value as a whole number of millionths. */
const decimal = fc
  .tuple(fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n }), fc.integer({ min: 0, max: 6 }))
  .map(([digits, scale]) => {
    const text = String(digits < 0n ? -digits : digits).padStart(scale + 1, "0");
    const point = text.length - scale;
    const unsigned = scale === 0 ? text : `${text.slice(0, point)}.${text.slice(point)}`;
    return {
      text: `${digits < 0n ? "-" : ""}${unsigned}`,
      millionths: digits * 10n ** BigInt(6 - scale),
    };
  });

/** The value of a canonical decimal, in units of 10^-20: independent of how it is computed. */
function units(text: unknown): bigint {
  const [, sign, whole, fraction = ""] = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/.exec(String(text)) ?? [];
  if (whole === undefined) throw new Error(`${String(text)} is not a canonical decimal`);
  const value = BigInt(whole + fraction.padEnd(20, "0"));
  return sign === "-" ? -value : value;
}
const MILLIONTH = 10n ** 14n;

const check = (...[arbitrary, predicate]: Parameters<typeof fc.asyncProperty<[never]>>) =>
  fc.assert(fc.asyncProperty(arbitrary, predicate), { numRuns: 300 });

describe("the decimals of the library are exact", () => {
  it("$decimalSum, where $sum goes through floating point", async () => {
    expect(await gives('$sum(["0.1", "0.2"].$number($))')).not.toBe(0.3);
    expect(await gives('$decimalSum(["0.1", "0.2"])')).toBe("0.3");
    expect(
      await gives("$decimalSum(lines.amount)", {
        lines: [{ amount: "1.10" }, {}, { amount: "2.20" }],
      }),
    ).toBe("3.30");
    expect(await gives("$decimalSum(amount)", { amount: "5.00" })).toBe("5.00");
    expect(await gives('$decimalSum(["1.5", "-1.50"])')).toBe("0.00");
    expect(await gives('$decimalSum([1, "2.5"])')).toBe("3.5");
    expect(await gives("$decimalSum([])")).toBe("0");
    await check(fc.array(decimal, { maxLength: 12 }) as never, async (values: never) => {
      const all = values as { text: string; millionths: bigint }[];
      const sum = await gives("$decimalSum(v)", { v: all.map(({ text }) => text) });
      const exact = all.reduce((total, { millionths }) => total + millionths, 0n);
      expect(units(sum ?? "0")).toBe(exact * MILLIONTH);
    });
  });

  it("$decimalSubtract and $decimalMultiply", async () => {
    expect(await gives('$decimalSubtract("100", "0.01")')).toBe("99.99");
    expect(await gives('$decimalMultiply("12", "2.50")')).toBe("30.00");
    expect(await gives('$decimalMultiply("-0.5", 3)')).toBe("-1.5");
    await check(fc.tuple(decimal, decimal) as never, async (pair: never) => {
      const [a, b] = pair as { text: string; millionths: bigint }[];
      const input = { a: a?.text, b: b?.text };
      const [x, y] = [a?.millionths ?? 0n, b?.millionths ?? 0n];
      expect(units(await gives("$decimalSubtract(a, b)", input))).toBe((x - y) * MILLIONTH);
      // Millionths of millionths are units of 10^-12.
      expect(units(await gives("$decimalMultiply(a, b)", input))).toBe(x * y * 10n ** 8n);
    });
  });

  it("$decimalRound and $decimalDivide round half away from zero, as invoices do", async () => {
    for (const [value, places, rounded] of [
      ["0.125", 2, "0.13"],
      ["-0.125", 2, "-0.13"],
      ["0.1249999", 2, "0.12"],
      ["2.5", 0, "3"],
      ["-0.004", 2, "0.00"],
      ["7", 2, "7.00"],
      ["999.995", 2, "1000.00"],
    ] as const) {
      expect(await gives("$decimalRound(v, n)", { v: value, n: places }), value).toBe(rounded);
    }
    expect(await gives("$decimalDivide(price, 100, 4)", { price: "123.45" })).toBe("1.2345");
    expect(await gives('$decimalDivide("2", "3", 2)')).toBe("0.67");
    expect(await gives('$decimalDivide("-1", "8", 2)')).toBe("-0.13");
    await check(fc.tuple(decimal, decimal, fc.nat(6)) as never, async (values: never) => {
      const [a, b, places] = values as [
        { text: string; millionths: bigint },
        { text: string; millionths: bigint },
        number,
      ];
      const half = 5n * 10n ** BigInt(19 - places);
      const abs = (value: bigint) => (value < 0n ? -value : value);
      const rounded = units(await gives("$decimalRound(a, n)", { a: a.text, n: places }));
      // Within half a unit of the last place, and exactly half goes away from zero.
      const far = abs(rounded) - abs(a.millionths * MILLIONTH);
      expect(far > -half && far <= half).toBe(true);
      if (b.millionths === 0n) return;
      const quotient = units(
        await gives("$decimalDivide(a, b, n)", { a: a.text, b: b.text, n: places }),
      );
      // quotient * b is a, to half a unit of the last place of the quotient.
      const error = abs(quotient * b.millionths - a.millionths * 10n ** 20n);
      expect(error <= half * abs(b.millionths)).toBe(true);
    });
  });

  it("gives nothing for a missing value, and refuses what is not a decimal", async () => {
    for (const expression of [
      "$decimalSum(none)",
      '$decimalMultiply(none, "2")',
      '$decimalSubtract("2", none)',
      '$decimalDivide(none, "2", 2)',
      "$decimalRound(none, 2)",
    ]) {
      expect(await gives(expression), expression).toBeUndefined();
    }
    expect(await says("$decimalSum(v)", { v: ["1.00", "12,50"] })).toEqual([
      "NOT_A_NUMBER",
      '$decimalSum() cannot read a decimal number: v gives "12,50". Turn the decimal comma into a point first, with $replace(..., ",", ".").',
    ]);
    expect(await says('$decimalDivide("1", d, 2)', { d: "0.00" })).toEqual([
      "NOT_A_NUMBER",
      '$decimalDivide() cannot divide by zero: d gives "0.00". Test the divisor first.',
    ]);
    for (const value of ["", "1e3", " 1", "1.", ".5", "+1", "1,000.00", "abc", "9".repeat(61)]) {
      expect((await says("$decimalRound(v, 2)", { v: value }))[0], value).toBe("NOT_A_NUMBER");
    }
    for (const places of ["-1", "1.5", "21"]) {
      const expression = `$decimalRound("1", ${places})`;
      expect((await says(expression))[0], places).toBe("WRONG_ARGUMENT");
    }
  });

  it("takes a number of JSON as it was written, and no number that was computed", async () => {
    for (const [value, text] of [
      [12, "12"],
      [12.5, "12.5"],
      [-0.01, "-0.01"],
      [123456789012.345, "123456789012.345"],
      [999999999999999, "999999999999999"],
    ] as const) {
      expect(await gives("$decimalSum([v])", { v: value }), text).toBe(text);
    }
    expect(await says("$decimalSum(0.1 + 0.2)")).toEqual([
      "NOT_A_NUMBER",
      "$decimalSum() cannot read a decimal number: 0.1 + 0.2 gives 0.30000000000000004. It was computed in floating point, or has more than 15 digits: compute with $decimalSum() and the others, from the texts of the message.",
    ]);
    for (const expression of ["0.1 * 3", "9007199254740993", "1e21", "1 / 3"]) {
      const [reason] = await says(`$decimalRound(${expression}, 2)`);
      expect(reason, expression).toBe("NOT_A_NUMBER");
    }
  });

  it("computes on the longest decimals and lists", async () => {
    const nines = "9".repeat(60);
    expect(await gives("$decimalSum([1..50000].$root.n)", { n: nines })).toBe(
      `${BigInt(nines) * 50_000n}`,
    );
    const [whole, places] = String(await gives("$decimalDivide(n, 7, 20)", { n: nines })).split(
      ".",
    );
    expect(BigInt(whole ?? "")).toBe(BigInt(nines) / 7n);
    expect(places).toHaveLength(20);
  });
});

describe("the dates of the library", () => {
  it("$fromEdiDate reads a date with its format, or the element that holds both", async () => {
    const DTM = [
      { e1: { c1: "137", c2: "20301015", c3: "102" } },
      { e1: { c1: "2", c2: "203010220830", c3: "203" } },
    ];
    for (const [expression, value] of [
      ['$fromEdiDate(DTM[e1.c1 = "137"].e1)', "2030-10-15"],
      ['$fromEdiDate(DTM[e1.c1 = "2"].e1, "+02:00")', "2030-10-22T08:30:00+02:00"],
      ['$fromEdiDate(DTM[e1.c1 = "64"].e1)', undefined],
      ['$fromEdiDate("20301015", "102")', "2030-10-15"],
      ['$fromEdiDate("301015", "101")', "2030-10-15"],
      ['$fromEdiDate("20301015083059", "204", "Z")', "2030-10-15T08:30:59Z"],
      ['$fromEdiDate("3010150830", "201", "-03:30")', "2030-10-15T08:30:00-03:30"],
      ['$fromEdiDate("20320229", "102")', "2032-02-29"],
    ] as const) {
      expect(await gives(expression, { DTM }), expression).toBe(value);
    }
  });

  it("$toEdiDate writes a canonical date in a format", async () => {
    for (const [expression, value] of [
      ['$toEdiDate("2030-10-15", "102")', "20301015"],
      ['$toEdiDate("2030-10-15", "101")', "301015"],
      ['$toEdiDate("2030-10-15T08:30:59+02:00", "102")', "20301015"],
      ['$toEdiDate("2030-10-15T08:30:59+02:00", "203")', "203010150830"],
      ['$toEdiDate("2030-10-15T08:30:59Z", "204")', "20301015083059"],
      ['$toEdiDate(none, "102")', undefined],
    ] as const) {
      expect(await gives(expression), expression).toBe(value);
    }
  });

  it("gives every date back, in every format", async () => {
    const date = fc.date({
      min: new Date("2000-01-01T00:00:00Z"),
      max: new Date("2099-12-31T23:59:59Z"),
      noInvalidDate: true,
    });
    await check(date as never, async (value: never) => {
      const iso = (value as Date).toISOString();
      const [day, second] = [iso.slice(0, 10), `${iso.slice(0, 19)}Z`];
      for (const format of ["101", "102"]) {
        const input = { day, format };
        expect(await gives("$fromEdiDate($toEdiDate(day, format), format)", input)).toBe(day);
      }
      const input = { second };
      expect(await gives('$fromEdiDate($toEdiDate(second, "204"), "204", "Z")', input)).toBe(
        second,
      );
    });
  });

  it("refuses a date that does not exist, in another format, or with a time and no offset", async () => {
    const impossible = [
      "20300231",
      "20301315",
      "20300229",
      "20300100",
      "2030101",
      "2030-10-15",
      "",
    ];
    for (const date of impossible) {
      expect((await says('$fromEdiDate(d, "102")', { d: date }))[0], date).toBe("NOT_A_DATE");
    }
    expect(await says('$fromEdiDate(d, "102")', { d: "20301315" })).toEqual([
      "NOT_A_DATE",
      '$fromEdiDate() cannot read a date that exists, written as yyyyMMdd: d gives "20301315". Check the date that the partner sent, and its format.',
    ]);
    expect(await says('$fromEdiDate("202503", "616")')).toEqual([
      "NOT_A_DATE",
      '$fromEdiDate() does not know the format of the date: it is "616". It knows 101, 102, 201, 203, 204: read another format with $toMillis() and a picture.',
    ]);
    expect((await says('$fromEdiDate("203010150830", "203")'))[1]).toMatch(
      /needs an offset.*"\+01:00"/,
    );
    expect((await says('$fromEdiDate("203010152460", "203", "Z")'))[0]).toBe("NOT_A_DATE");
    expect((await says('$toEdiDate("2030-10-15", "203")'))[1]).toMatch(/has no time/);
    expect((await says('$toEdiDate("1999-10-15", "101")'))[1]).toMatch(/2000 to 2099/);
    expect((await says('$toEdiDate("15/10/2030", "102")'))[0]).toBe("NOT_A_DATE");
  });
});

describe("the contract of the library", () => {
  it("is the same in the reference evaluator", async () => {
    const texts = ["1.10", "2.205", "-3", "12,5", "", "0.005", undefined];
    const amount = fc.constantFrom<unknown>(...texts, 7, 2.5, 0.1 + 0.2, 2 ** 53, -0.125, 1e-7);
    const days = ["20301015", "20300231", "301015", "203010150830", undefined];
    const day = fc.constantFrom<unknown>(...days, 20301015);
    const input = fc.record({
      a: amount,
      b: amount,
      n: fc.constantFrom(0, 2, 21),
      d: day,
      f: fc.constantFrom<unknown>("101", "102", "203", "999", 102),
      z: fc.constantFrom("+01:00", "Z", "x", undefined),
      iso: fc.constantFrom("2030-10-15", "2030-10-15T08:30:00Z", "x", undefined),
    });
    const expressions = [
      "$decimalSum([a, b])",
      "$decimalSubtract(a, b)",
      "$decimalMultiply(a, b)",
      "$decimalDivide(a, b, n)",
      "$decimalRound(a, n)",
      "$fromEdiDate(d, f, z)",
      "$fromEdiDate({'c2': d, 'c3': f}, z)",
      "$toEdiDate(iso, f)",
    ];
    await fc.assert(
      fc.asyncProperty(input, async (value) => {
        for (const expression of expressions) {
          const mapping = { fields: { v: { expression } } };
          const run = (result: Promise<unknown>) => result.catch(() => "fails");
          const document = JSON.parse(JSON.stringify(value)) as unknown;
          expect(await run(compileMapping(mapping).run(document)), expression).toEqual(
            await run(evaluateMapping(mapping, document)),
          );
        }
      }),
      { numRuns: 200 },
    );
  });

  it("names every function, and no other, in contracts/mapping/README.md", () => {
    const page = readFileSync(
      new URL("../../../contracts/mapping/README.md", import.meta.url),
      "utf8",
    );
    const section = page.slice(page.indexOf("### Functions of Libredi"));
    const listed = [...section.matchAll(/^\| `\$(\w+)\(/gm)].map((match) => match[1]);
    expect(listed.sort()).toEqual(Object.keys(LIBRARY).sort());
  });
});
