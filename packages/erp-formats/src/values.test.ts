import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FormatError } from "./errors.ts";
import { signed } from "./test-support.ts";
import {
  formatDecimal,
  formatInteger,
  type NumberStyle,
  parseDecimal,
  parseInteger,
} from "./values.ts";

const message = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof FormatError) return error.message;
    throw error;
  }
  throw new Error("did not fail");
};

const point: NumberStyle = { decimalMark: "." };
const comma: NumberStyle = { decimalMark: "," };
const grouped: NumberStyle = { decimalMark: ",", thousandsSeparator: "." };
const trailing: NumberStyle = { decimalMark: ",", sign: "trailing" };

describe("decimal numbers", () => {
  it.each<[string, NumberStyle, string]>([
    ["1234567.5", grouped, "1.234.567,5"],
    ["999", grouped, "999"],
    ["1000", grouped, "1.000"],
    ["-1000", grouped, "-1.000"],
    ["1234.50", { decimalMark: ".", thousandsSeparator: "," }, "1,234.50"],
    ["1234.50", { decimalMark: ",", thousandsSeparator: " " }, "1 234,50"],
    ["1234.50", { decimalMark: ",", thousandsSeparator: " " }, "1 234,50"],
    ["1234.50", { decimalMark: ".", thousandsSeparator: "'" }, "1'234.50"],
    ["-12.50", trailing, "12,50-"],
    ["12.50", trailing, "12,50"],
    ["-1234.5", { ...grouped, sign: "trailing" }, "1.234,5-"],
  ])("writes %s and reads it back", (value, style, written) => {
    expect(formatDecimal(value, style, undefined, {})).toBe(written);
    expect(parseDecimal(written, style, {})).toBe(value);
  });

  it.each<[string, NumberStyle, string]>([
    ["1234,50", grouped, "1234.50"],
    ["+12,50", comma, "12.50"],
    ["12,50+", trailing, "12.50"],
    [",50", comma, "0.50"],
    ["-,50", comma, "-0.50"],
    ["-0", comma, "0"],
    ["-000,00", comma, "0.00"],
    ["12,", comma, "12"],
    ["007,50", comma, "7.50"],
    ["0", grouped, "0"],
  ])("reads %s, another way to write the same number", (text, style, value) => {
    expect(parseDecimal(text, style, {})).toBe(value);
  });

  it.each<[string, NumberStyle]>([
    // Not groups of three: most likely a number written with the other decimal mark.
    ["1.23", grouped],
    ["1.2345", grouped],
    ["12.34.567", grouped],
    ["0.500", grouped],
    ["1234.567", grouped],
    [".500", grouped],
    ["1.000.", grouped],
    ["1,234.500", grouped],
    // A separator that the format does not declare.
    ["1.234,50", comma],
    ["1 234,50", comma],
    ["1 234", { decimalMark: ",", thousandsSeparator: " " }],
    // A sign on the other side, twice, or alone.
    ["12,50-", comma],
    ["-12,50", trailing],
    ["--1", comma],
    ["-", comma],
    ["-", trailing],
    [",", comma],
    ["", comma],
    ["1e3", point],
    ["12,5,0", comma],
    ["٣", point],
  ])("refuses %j", (text, style) => {
    expect(message(() => parseDecimal(text, style, { line: 2 }))).toContain(
      `line 2: "${text}" is not a decimal number with "${style.decimalMark}" as decimal mark`,
    );
  });

  it("says in the error how the format writes numbers", () => {
    expect(message(() => parseDecimal("1.23", { ...grouped, sign: "trailing" }, {}))).toBe(
      '"1.23" is not a decimal number with "," as decimal mark, "." between thousands, its sign at the end',
    );
  });

  it("round-trips any number in any style, without a digit lost", () => {
    const style = fc
      .record({
        decimalMark: fc.constantFrom(".", ","),
        thousandsSeparator: fc.constantFrom(undefined, ".", ",", " ", " ", " ", "'", "’"),
        sign: fc.constantFrom(undefined, "leading", "trailing"),
      })
      .filter((s) => s.decimalMark !== s.thousandsSeparator)
      .map((s) => JSON.parse(JSON.stringify(s)) as NumberStyle);
    const value = fc
      .tuple(
        fc.boolean(),
        fc.bigInt({ min: 0n, max: 10n ** 30n }),
        fc.option(fc.stringMatching(/^[0-9]{1,20}$/)),
      )
      .map(([negative, whole, decimals]) =>
        signed(negative, `${whole}${decimals ? `.${decimals}` : ""}`),
      );
    fc.assert(
      fc.property(value, style, (number, written) => {
        expect(parseDecimal(formatDecimal(number, written, undefined, {}), written, {})).toBe(
          number,
        );
      }),
      { numRuns: 1000 },
    );
  });
});

describe("whole numbers", () => {
  it("reads and writes them in the style of the column", () => {
    const style: NumberStyle = { decimalMark: ".", thousandsSeparator: ".", sign: "trailing" };
    expect(formatInteger(-12345, style, {})).toBe("12.345-");
    expect(parseInteger("12.345-", style, {})).toBe(-12345);
    expect(parseInteger("12345", style, {})).toBe(12345);
    expect(message(() => parseInteger("12.34", style, {}))).toBe(
      '"12.34" is not a whole number between -9007199254740991 and 9007199254740991 with "." between thousands, its sign at the end',
    );
    expect(message(() => parseInteger("12.0", point, {}))).toContain("is not a whole number");
    expect(message(() => parseInteger("12,", comma, {}))).toContain("is not a whole number");
    expect(message(() => parseInteger("9007199254740993", point, {}))).toContain("is not a whole");
  });
});
