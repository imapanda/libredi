import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type FormulaGuard,
  guardFormula,
  loadCsvFormat,
  readCsv,
  renderCsv,
  unguardFormula,
} from "./csv.ts";
import { FormatError } from "./errors.ts";

/** One record of three columns: text from the document, a decimal, and a constant. */
const format = (formulaGuard?: FormulaGuard, unquoteFormulaGuard?: boolean) =>
  loadCsvFormat({
    formatVersion: 1,
    format: "csv",
    lineEnding: "lf",
    separator: ";",
    ...(formulaGuard === undefined ? {} : { formulaGuard }),
    ...(unquoteFormulaGuard === undefined ? {} : { unquoteFormulaGuard }),
    files: [
      {
        name: "f.csv",
        records: [
          {
            name: "row",
            columns: [
              { name: "KIND", value: "-" },
              { name: "TEXT", field: "text" },
              { name: "AMOUNT", field: "amount", type: "decimal" },
            ],
          },
        ],
      },
    ],
  });

const write = (guard: FormulaGuard | undefined, text: string, amount = "1.25") =>
  new TextDecoder().decode(
    (renderCsv(format(guard), [{ text, amount }])[0] as { bytes: Uint8Array }).bytes,
  );

/** The text cell as a spreadsheet sees it: the second value of the line, unquoted. */
const textCell = (line: string) => {
  const raw = line.slice(2, line.lastIndexOf(";"));
  return raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw;
};

const TRIGGERS = ["=", "+", "-", "@", "\t", "\r"];
const read = (csv: string, unquote?: boolean) =>
  readCsv(format(undefined, unquote), { "f.csv": new TextEncoder().encode(csv) });

describe("the formula guard of a CSV format", () => {
  it("puts an apostrophe in front of a text that a spreadsheet would run, by default", () => {
    expect(write(undefined, '=HYPERLINK("http://x")')).toBe(
      '-;"\'=HYPERLINK(""http://x"")";1.25\n',
    );
    for (const trigger of TRIGGERS) {
      expect(textCell(write("quote", `${trigger}cmd`))).toBe(`'${trigger}cmd`);
    }
    expect(write("quote", "SAMPLE RETAIL SA")).toBe("-;SAMPLE RETAIL SA;1.25\n");
  });

  it("leaves numbers and constants alone", () => {
    // A negative amount in a decimal column, and a constant column whose value is "-".
    expect(write("quote", "x", "-1.25")).toBe("-;x;-1.25\n");
    expect(write("reject", "x", "-1.25")).toBe("-;x;-1.25\n");
  });

  it("reads a value as it is by default: the files Libredi reads are written by the ERP", () => {
    expect(read("-;'s-Hertogenbosch;1.25\n")).toEqual([
      { text: "'s-Hertogenbosch", amount: "1.25" },
    ]);
    expect(read("-;'=1+1;1.25\n")).toEqual([{ text: "'=1+1", amount: "1.25" }]);
  });

  it("removes the apostrophe only in front of a formula, with unquoteFormulaGuard", () => {
    expect(read("-;'=1+1;1.25\n", true)).toEqual([{ text: "=1+1", amount: "1.25" }]);
    expect(read("-;'s-Hertogenbosch;1.25\n", true)).toEqual([
      { text: "'s-Hertogenbosch", amount: "1.25" },
    ]);
    expect(read("-;'Amandine';1.25\n", true)).toEqual([{ text: "'Amandine'", amount: "1.25" }]);
  });

  it("reads back exactly what was written with unquoteFormulaGuard, an apostrophe included", () => {
    for (const text of ["=1+1", "'=1+1", "''@x", "'plain", "-", "plain", "'s-Hertogenbosch"]) {
      expect(read(write("quote", text), true)).toEqual([{ text, amount: "1.25" }]);
    }
    expect(write("quote", "'=1+1")).toBe("-;''=1+1;1.25\n");
    expect(write("quote", "'plain")).toBe("-;'plain;1.25\n");
  });

  it("refuses the document with the position of the cell, with reject", () => {
    expect(() => write("reject", "@SUM(1)")).toThrow(FormatError);
    try {
      write("reject", "+33 1 00 00 00 00");
    } catch (error) {
      expect((error as FormatError).position).toMatchObject({
        file: "f.csv",
        record: "row",
        column: "TEXT",
        path: "text",
      });
      expect((error as Error).message).toMatch(/would read as a formula/);
    }
  });

  it("guards a value after every character a spreadsheet may split on, whatever the separator", () => {
    for (const split of [",", ";", "|", "\t", "\r", "\n"]) {
      for (const start of ["=", "+", "-", "@"]) {
        // Spaces and quotes before the character do not stop a spreadsheet.
        for (const before of ["", " ", "  ", "\u00a0", "'", '"', ` "`]) {
          const text = `A${split}${before}${start}1`;
          const written = write("quote", text);
          expect(textCell(written.slice(0, -1)), JSON.stringify(text)).toBe(
            `A${split}'${before}${start}1`,
          );
          // In quotes, so that a program that splits on several characters keeps one cell: the
          // separator of this format and the line breaks need them anyway, the others do not.
          expect(written.startsWith('-;"')).toBe(true);
          expect(read(written, true)).toEqual([{ text, amount: "1.25" }]);
          expect(() => write("reject", text)).toThrow(
            `column TEXT, text: holds, after a character that a spreadsheet may split on, "${start}"`,
          );
          expect(read(write("none", text))).toEqual([{ text, amount: "1.25" }]);
        }
      }
    }
  });

  it("guards a value that starts with spaces or quotes and then a formula", () => {
    for (const text of [" =1", "\u00a0=1", '"=1"', "\n=1", " \t=1"]) {
      const cell = textCell(write("quote", text).slice(0, -1));
      expect(cell, JSON.stringify(text)).not.toBe(text);
      expect(read(write("quote", text), true)).toEqual([{ text, amount: "1.25" }]);
      expect(() => write("reject", text)).toThrow(/would read as a formula/);
    }
  });

  it("leaves alone a text that no spreadsheet reads as a formula", () => {
    for (const text of [
      "A-1, B+2",
      "x@example.com; y",
      "1,5 - 2",
      "a | b = c",
      "10:00-12:00",
      "'a', 'b'",
    ]) {
      expect(textCell(write("quote", text).slice(0, -1))).toBe(text);
      expect(textCell(write("reject", text).slice(0, -1))).toBe(text);
    }
  });

  it("gives back long runs of any of its characters, which a pattern could walk many times", () => {
    for (const unit of [" ", "'", ";", "; ", '"', "a", "-"]) {
      const text = `x${unit.repeat(200_000 / unit.length)}`;
      expect(unguardFormula(guardFormula("quote", text, {}))).toBe(text);
    }
  });

  it("writes and reads the value as it is, with none", () => {
    expect(write("none", "=1+1")).toBe("-;=1+1;1.25\n");
    expect(read("-;=1+1;1.25\n")).toEqual([{ text: "=1+1", amount: "1.25" }]);
  });

  it("never writes a text cell that starts a formula, but with none; and quote reads back exactly with unquoteFormulaGuard", () => {
    const text = fc.string({
      unit: fc.constantFrom(..."=+-@\t\r\n'a 1;,|\"\u00a0".split("")),
    });
    fc.assert(
      fc.property(
        text,
        fc.constantFrom<FormulaGuard>("quote", "reject", "none"),
        (value, guard) => {
          let csv: string;
          try {
            csv = write(guard, value);
          } catch (error) {
            expect(guard).toBe("reject");
            expect(error).toBeInstanceOf(FormatError);
            return;
          }
          const cell = textCell(csv.slice(0, -1));
          if (guard === "none") {
            expect(cell).toBe(value);
          } else {
            expect(TRIGGERS.some((trigger) => cell.startsWith(trigger))).toBe(false);
            // Nor does any part of it, for a spreadsheet that splits on another separator.
            for (const part of cell.split(/[,;|\t\r\n]/)) {
              expect(part).not.toMatch(/^["\s]*[=+\-@]/);
            }
          }
          // An empty value is read as no value, as for any column.
          const expected = value === "" ? { amount: "1.25" } : { text: value, amount: "1.25" };
          if (guard === "quote") expect(read(csv, true)).toEqual([expected]);
        },
      ),
      { numRuns: 500 },
    );
  });
});
