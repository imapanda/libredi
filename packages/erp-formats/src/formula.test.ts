import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type FormulaGuard, loadCsvFormat, readCsv, renderCsv } from "./csv.ts";
import { FormatError } from "./errors.ts";

/** One record of three columns: text from the document, a decimal, and a constant. */
const format = (formulaGuard?: FormulaGuard) =>
  loadCsvFormat({
    formatVersion: 1,
    format: "csv",
    lineEnding: "lf",
    separator: ";",
    ...(formulaGuard === undefined ? {} : { formulaGuard }),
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
const read = (guard: FormulaGuard | undefined, csv: string) =>
  readCsv(format(guard), { "f.csv": new TextEncoder().encode(csv) });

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

  it("reads back exactly what was written, an apostrophe that was there included", () => {
    for (const text of ["=1+1", "'=1+1", "''@x", "'plain", "-", "plain"]) {
      expect(read("quote", write("quote", text))).toEqual([{ text, amount: "1.25" }]);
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

  it("writes and reads the value as it is, with none", () => {
    expect(write("none", "=1+1")).toBe("-;=1+1;1.25\n");
    expect(read("none", "-;'=1+1;1.25\n")).toEqual([{ text: "'=1+1", amount: "1.25" }]);
  });

  it("never writes a text cell that starts a formula, but with none; and quote reads back exactly", () => {
    const text = fc.string({
      unit: fc.constantFrom("=", "+", "-", "@", "\t", "\r", "'", "a", " ", "1", ";", '"'),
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
          }
          // An empty value is read as no value, as for any column.
          const expected = value === "" ? { amount: "1.25" } : { text: value, amount: "1.25" };
          if (guard === "quote") expect(read("quote", csv)).toEqual([expected]);
        },
      ),
      { numRuns: 500 },
    );
  });
});
