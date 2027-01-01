// What the exports of real ERPs look like, described by options of the formats: each option is
// tested when writing, when reading, and against a file that does not follow it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { loadCsvFormat, readCsv, renderCsv } from "./csv.ts";
import { FormatError, TooLargeError } from "./errors.ts";
import { loadFixedWidthFormat, readFixedWidth, renderFixedWidth } from "./fixed-width.ts";
import { MAX_RECORDS } from "./records.ts";
import { bytes, canonicalExample, formatExample, text } from "./test-support.ts";
import type { JsonObject } from "./values.ts";

const message = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof FormatError) return error.message;
    throw error;
  }
  throw new Error("did not fail");
};

/** A CSV format with one file, f.csv, of lines, and its reader and renderer as text. */
const csv = (columns: object[], options: object = {}, file: object = {}) => {
  const format = loadCsvFormat({
    formatVersion: 1,
    format: "csv",
    separator: ";",
    lineEnding: "lf",
    ...options,
    files: [{ name: "f.csv", records: [{ name: "line", source: "lines", columns }], ...file }],
  });
  const encoding = format.encoding;
  return {
    write: (lines: object[], document: object = {}) =>
      text(
        (renderCsv(format, [{ ...document, lines }])[0] as { bytes: Uint8Array }).bytes,
        encoding,
      ),
    read: (content: string | Uint8Array) =>
      readCsv(format, { "f.csv": typeof content === "string" ? bytes(content) : content }),
  };
};
const A = { name: "A", field: "a" };
const B = { name: "B", field: "b" };
const C = { name: "C", field: "c" };
const N = { name: "N", field: "n", type: "decimal" };

const fixed = (columns: object[], options: object = {}) => {
  const format = loadFixedWidthFormat({
    formatVersion: 1,
    format: "fixed-width",
    lineEnding: "lf",
    ...options,
    files: [{ name: "f.txt", records: [{ name: "line", source: "lines", columns }] }],
  });
  return {
    write: (lines: object[]) =>
      text((renderFixedWidth(format, [{ lines }])[0] as { bytes: Uint8Array }).bytes),
    read: (content: string) => readFixedWidth(format, { "f.txt": bytes(content) }),
  };
};

describe("numbers and dates of a CSV export", () => {
  const columns = [
    A,
    { name: "AMOUNT", field: "amount", type: "decimal", scale: 2 },
    { name: "DAY", field: "day", type: "date" },
  ];
  const options = {
    decimalMark: ",",
    thousandsSeparator: ".",
    sign: "trailing",
    datePattern: "dd/MM/yyyy",
  };

  it("are written and read as the format says", () => {
    const format = csv(columns, options);
    const lines = [
      { a: "x", amount: "1234567.50", day: "2030-10-15" },
      { a: "y", amount: "-1000.00", day: "2030-01-02" },
      { a: "z" },
    ];
    const written = "x;1.234.567,50;15/10/2030\ny;1.000,00-;02/01/2030\nz;;\n";
    expect(format.write(lines)).toBe(written);
    expect(format.read(written)).toEqual([{ lines }]);
  });

  it("are refused, with their place, when the file disagrees", () => {
    const format = csv(columns, options);
    expect(message(() => format.read("x;1,234.50;15/10/2030\n"))).toBe(
      'file f.csv, line 1, character 3, byte 2, record line, column AMOUNT: "1,234.50" is not a decimal number with "," as decimal mark, "." between thousands, its sign at the end',
    );
    expect(message(() => format.read("x;1,5;10/15/2030\n"))).toBe(
      'file f.csv, line 1, character 7, byte 6, record line, column DAY: "10/15/2030" is not a date of the calendar written dd/MM/yyyy',
    );
    expect(message(() => format.write([{ day: "2030-10-15T08:30:00" }]))).toContain(
      "file f.csv, document 1, record line, column DAY, lines[0].day:",
    );
    expect(message(() => format.write([{ day: 20301015 }]))).toContain("is a number, not a string");
  });

  it("follow a column before the format", () => {
    const format = csv(
      [
        {
          name: "AMOUNT",
          field: "amount",
          type: "decimal",
          decimalMark: ".",
          thousandsSeparator: ",",
        },
        { name: "N", field: "n", type: "integer", thousandsSeparator: " ", sign: "leading" },
        { name: "DAY", field: "day", type: "date", datePattern: "yyMMdd", twoDigitYearsFrom: 1980 },
      ],
      options,
    );
    const lines = [{ amount: "1234.5", n: -56789, day: "2030-10-15" }];
    expect(format.write(lines)).toBe("1,234.5;-56 789;301015\n");
    expect(format.read("1,234.5;-56 789;301015\n")).toEqual([{ lines }]);
  });

  it("writes amounts in cents, without a decimal mark", () => {
    const format = csv(
      [A, { name: "CENTS", field: "amount", type: "decimal", scale: 2, impliedDecimals: true }],
      { decimalMark: ",", thousandsSeparator: "." },
    );
    const lines = [
      { a: "x", amount: "1234.50" },
      { a: "y", amount: "-0.05" },
      { a: "z", amount: "0.00" },
    ];
    expect(format.write(lines)).toBe("x;123450\ny;-005\nz;000\n");
    expect(format.read("x;123450\ny;-5\nz;0\n")).toEqual([{ lines }]);
    expect(message(() => format.read("x;1234,50\n"))).toBe(
      'file f.csv, line 1, character 3, byte 2, record line, column CENTS: "1234,50" is not a number written with implied decimals',
    );
  });
});

describe("emptyAs, what the file holds for no value", () => {
  const columns = [
    A,
    { name: "DAY", field: "day", type: "date", datePattern: "yyyyMMdd", emptyAs: "00000000" },
    { name: "B", field: "b", emptyAs: "-" },
    { name: "N", field: "n", type: "integer", emptyAs: "0" },
  ];

  it("is written for a missing value, and read as one", () => {
    const format = csv(columns);
    expect(format.write([{ a: "x" }, { a: "y", day: "2030-10-15", b: "b", n: 1 }])).toBe(
      "x;00000000;-;0\ny;20301015;b;1\n",
    );
    expect(format.read("x;00000000;-;0\ny;;;\n")).toEqual([{ lines: [{ a: "x" }, { a: "y" }] }]);
  });

  it("is never the text of a value", () => {
    const format = csv(columns);
    expect(message(() => format.write([{ b: "-" }]))).toBe(
      'file f.csv, document 1, record line, column B, lines[0].b: would be written "-", which stands for no value (emptyAs): a reader would drop it',
    );
    expect(message(() => format.write([{ n: 0 }]))).toContain('would be written "0"');
    // Nor what the guard of spreadsheets makes of one.
    const guarded = csv([A, { name: "B", field: "b", emptyAs: "'=" }], {
      unquoteFormulaGuard: true,
    });
    expect(message(() => guarded.write([{ b: "=" }]))).toContain("which stands for no value");
  });

  it("does not fill a required value", () => {
    const format = csv([{ name: "B", field: "b", emptyAs: "NULL", required: true }]);
    expect(message(() => format.write([{}]))).toContain("is required but missing");
    expect(message(() => format.read("NULL\n"))).toContain("column B: is required but empty");
  });
});

describe("amounts in cents and emptyAs", () => {
  it("do not make nothing of a zero", () => {
    const format = csv([A, { ...N, scale: 2, impliedDecimals: true, emptyAs: "000" }]);
    expect(format.write([{ a: "x" }, { a: "y", n: "10.00" }])).toBe("x;000\ny;1000\n");
    for (const zero of ["0", "0.00"]) {
      expect(message(() => format.write([{ a: "x", n: zero }]))).toBe(
        'file f.csv, document 1, record line, column N, lines[0].n: would be written "000", which stands for no value (emptyAs): a reader would drop it',
      );
    }
  });
});

describe("lines of a CSV export", () => {
  it("trailingSeparator ends every line with the separator", () => {
    const format = csv([A, B], { trailingSeparator: true }, { header: true });
    expect(format.write([{ a: "1", b: "2" }, { a: "3" }])).toBe("A;B;\n1;2;\n3;;\n");
    expect(format.read("A;B;\n1;2;\n3;;\n")).toEqual([{ lines: [{ a: "1", b: "2" }, { a: "3" }] }]);
    expect(message(() => format.read("A;B;\n1;2\n"))).toBe(
      "file f.csv, line 2, character 4, byte 8: does not end with the separator, as the format says every line does (trailingSeparator)",
    );
    expect(message(() => format.read("A;B\n"))).toContain(
      "line 1, character 4, byte 3: does not end",
    );
    // Without the option, the error says what the file seems to do.
    expect(message(() => csv([A, B]).read("1;2;\n"))).toBe(
      "file f.csv, line 1, character 1, byte 0, record line: has 3 values, record type line has 2 columns; if every line ends with the separator, the format says so with trailingSeparator: true",
    );
  });

  it("shortRecords: accept reads the columns that a line leaves out as empty", () => {
    const format = csv([A, B, C], { shortRecords: "accept" });
    expect(format.read("1;2;3\n4;5\n6\n")).toEqual([
      { lines: [{ a: "1", b: "2", c: "3" }, { a: "4", b: "5" }, { a: "6" }] },
    ]);
    expect(message(() => format.read("1;2;3;4\n"))).toContain(
      "has 4 values, record type line has 3",
    );
    expect(message(() => csv([A, B, C]).read("1;2\n"))).toContain(
      "has 2 values, record type line has 3 columns; shortRecords: accept reads a line that stops early",
    );
    // A required column that is left out is missing, where the line ends.
    const required = csv([A, B, { ...C, required: true }], { shortRecords: "accept" });
    expect(message(() => required.read("1;2;3\n4;5\n"))).toBe(
      "file f.csv, line 2, character 4, byte 9, record line, column C: is required but empty",
    );
  });

  it("shortRecords: accept still refuses a last line that stops early without a line end", () => {
    const format = csv([A, B], { shortRecords: "accept" });
    expect(format.read("1;2\n3\n")).toEqual([{ lines: [{ a: "1", b: "2" }, { a: "3" }] }]);
    expect(format.read("1;2\n3;4")).toEqual([
      {
        lines: [
          { a: "1", b: "2" },
          { a: "3", b: "4" },
        ],
      },
    ]);
    expect(message(() => format.read("1;2\n3"))).toBe(
      "file f.csv, line 2, character 2, byte 5, record line: has 1 values of 2 and no line end: the file may be cut",
    );
  });

  it("blankLines: skip reads on after a line that holds nothing", () => {
    const format = csv([A, B], { blankLines: "skip" }, { header: true });
    expect(format.read('\nA;B\n1;2\n\n ; \n;\n"";""\n3;4\n\r\n\n')).toEqual([
      {
        lines: [
          { a: "1", b: "2" },
          { a: "3", b: "4" },
        ],
      },
    ]);
    expect(message(() => csv([A, B]).read("1;2\n\n"))).toBe(
      "file f.csv, line 2, character 1, byte 4: is empty",
    );
    // So a record without a value cannot be written: it would be read as a blank line.
    expect(message(() => format.write([{ a: "1" }, {}]))).toBe(
      "file f.csv, document 1, record line: holds no value: a reader would skip the line (blankLines: skip)",
    );
    expect(message(() => format.write([{ a: " " }]))).toContain("holds no value");
  });

  it("trimValues drops the spaces that pad a value", () => {
    const format = csv(
      [A, { name: "N", field: "n", type: "decimal" }],
      { trimValues: true },
      { header: true },
    );
    expect(format.read('A   ;       N\n"x y  ";   12.50\n  z;\n')).toEqual([
      { lines: [{ a: "x y", n: "12.50" }, { a: "z" }] },
    ]);
    expect(message(() => format.write([{ a: "x " }]))).toContain(
      '"x " starts or ends with a space, which a reader would drop (trimValues)',
    );
    // Without it, a space is part of a text and an error in a number.
    const exact = csv([A, { name: "N", field: "n", type: "decimal" }]);
    expect(exact.read("x ;1\n")).toEqual([{ lines: [{ a: "x ", n: "1" }] }]);
    expect(message(() => exact.read("x; 1\n"))).toContain('" 1" is not a decimal number');
  });

  it("columnsByName finds the columns of the header in any order", () => {
    const format = csv([A, B], {}, { header: true, columnsByName: true });
    expect(format.read("NOTE;B;A\nn;2;1\n;;3\n")).toEqual([
      { lines: [{ a: "1", b: "2" }, { a: "3" }] },
    ]);
    expect(format.write([{ a: "1", b: "2" }])).toBe("A;B\n1;2\n");
    expect(message(() => format.read("B;NOTE\n1;2\n"))).toBe(
      'file f.csv, line 1, character 1, byte 0: the header has no "A"',
    );
    expect(message(() => format.read("A;B;A\n1;2;3\n"))).toBe(
      'file f.csv, line 1, character 5, byte 4: the header has "A" twice',
    );
    expect(message(() => format.read("NOTE;B;A\nn;2\n"))).toContain(
      "line 2, character 1, byte 9, record line: has 2 values, the header 3 names",
    );
    // An error names the place of the value in the file, not in the format.
    const typed = csv(
      [{ name: "N", field: "n", type: "integer" }, B],
      {},
      { header: true, columnsByName: true },
    );
    expect(message(() => typed.read("B;N\nb;x\n"))).toBe(
      'file f.csv, line 2, character 3, byte 6, record line, column N: "x" is not a whole number between -9007199254740991 and 9007199254740991',
    );
  });

  it("refuses more records than a file may have, and says so", () => {
    const format = loadCsvFormat({
      formatVersion: 1,
      format: "csv",
      files: [{ name: "f.csv", records: [{ name: "line", source: "lines", columns: [A] }] }],
    });
    const read = (content: string, maxRecords?: number) =>
      readCsv(format, { "f.csv": bytes(content) }, maxRecords === undefined ? {} : { maxRecords });
    expect(read("1\n2\n3\n", 3)).toEqual([{ lines: [{ a: "1" }, { a: "2" }, { a: "3" }] }]);
    expect(message(() => read("1\n2\n3\n4\n", 3))).toBe(
      "file f.csv, line 4, character 1, byte 6, record line: is record 4, and a file may have 3: split it",
    );
    expect(message(() => read("1\n".repeat(MAX_RECORDS + 1)))).toContain(
      `a file may have ${MAX_RECORDS}`,
    );
  });

  it("stops at the document after the most that its caller takes, and says so in an error of its own", () => {
    const columns = [{ ...A, groupBy: true }, B];
    const format = loadCsvFormat({
      formatVersion: 1,
      format: "csv",
      files: [{ name: "f.csv", records: [{ name: "line", source: "lines", columns }] }],
    });
    // The third document would be refused for its rows that come back: it is not reached.
    const file = { "f.csv": bytes("1,x\n1,y\n2,z\n3,x\n1,x\n") };
    expect(() => readCsv(format, file)).toThrow("continues the document that started at line 1");
    try {
      readCsv(format, file, { maxDocuments: 2 });
      throw new Error("did not fail");
    } catch (error) {
      expect(error).toBeInstanceOf(TooLargeError);
      expect(error).toBeInstanceOf(FormatError);
      expect(error).toMatchObject({ limit: "maxDocuments", most: 2, position: { line: 4 } });
      expect((error as Error).message).toContain("is document 3, and a file may have 2: split it");
    }
  });

  it("quotes no more than the start of a long value in an error", () => {
    const long = "9".repeat(1_000_000);
    for (const column of [
      { name: "N", field: "n", type: "integer" },
      { name: "N", field: "n", type: "date" },
      { name: "N", value: "1" },
    ]) {
      const error = message(() => csv([A, column]).read(`x;${long}\n`));
      expect(error.length).toBeLessThan(400);
      expect(error).toContain("... (1000000 characters)");
    }
  });

  it("refuses a line with more values than any record has, before it fills the memory", () => {
    expect(message(() => csv([A]).read(";".repeat(50_000)))).toBe(
      "file f.csv, line 1, character 10001, byte 10000: has more than 10000 values",
    );
  });

  it("round-trips any lines with every option of the writer", () => {
    const options = fc.record({
      trailingSeparator: fc.boolean(),
      trimValues: fc.boolean(),
      blankLines: fc.constantFrom("error", "skip"),
      shortRecords: fc.constantFrom("error", "accept"),
      quoting: fc.constantFrom("minimal", "all"),
      lineEnding: fc.constantFrom("crlf", "lf"),
      encoding: fc.constantFrom("utf-8", "windows-1252", "iso-8859-1", "iso-8859-15"),
      thousandsSeparator: fc.constantFrom(".", " ", "'"),
      sign: fc.constantFrom("leading", "trailing"),
      columnsByName: fc.boolean(),
    });
    const line = fc.record(
      {
        a: fc.stringMatching(/^[A-Za-zé;"'=\n +-]{1,8}$/).filter((t) => t !== "NULL"),
        amount: fc
          .tuple(fc.boolean(), fc.nat(), fc.nat({ max: 99 }))
          .map(
            ([negative, whole, cents]) =>
              `${negative ? "-" : ""}${whole}.${String(cents).padStart(2, "0")}`,
          ),
        day: fc
          .date({ min: new Date("2000-01-01"), max: new Date("2099-12-31"), noInvalidDate: true })
          .map((date) => date.toISOString().slice(0, 10)),
        n: fc.integer(),
      },
      { requiredKeys: ["n"] },
    );
    fc.assert(
      fc.property(fc.array(line, { minLength: 1, maxLength: 5 }), options, (lines, chosen) => {
        fc.pre(!chosen.trimValues || lines.every((l) => l.a === undefined || !/^ | $/.test(l.a)));
        const { columnsByName, ...rest } = chosen;
        const format = loadCsvFormat({
          formatVersion: 1,
          format: "csv",
          separator: ";",
          decimalMark: ",",
          datePattern: "d/M/yy",
          twoDigitYearsFrom: 2000,
          unquoteFormulaGuard: true,
          ...rest,
          files: [
            {
              name: "f.csv",
              header: true,
              columnsByName,
              records: [
                {
                  name: "line",
                  source: "lines",
                  columns: [
                    { ...A, emptyAs: "NULL" },
                    { name: "AMOUNT", field: "amount", type: "decimal", scale: 2 },
                    { name: "DAY", field: "day", type: "date" },
                    { name: "N", field: "n", type: "integer" },
                  ],
                },
              ],
            },
          ],
        });
        const [file] = renderCsv(format, [{ lines }]);
        expect(readCsv(format, { "f.csv": file?.bytes ?? new Uint8Array() })).toEqual([{ lines }]);
      }),
      { numRuns: 500 },
    );
  });
});

describe("fixed width", () => {
  it("keeps the last character of a number for the sign at the end", () => {
    const format = fixed([
      { name: "Q", field: "q", type: "decimal", scale: 2, sign: "trailing", width: 9, pad: "0" },
      {
        name: "P",
        field: "p",
        type: "decimal",
        scale: 2,
        sign: "trailing",
        impliedDecimals: true,
        width: 6,
        pad: "0",
      },
      { name: "N", field: "n", type: "integer", sign: "trailing", width: 5 },
    ]);
    const lines = [
      { q: "12.50", p: "1.25", n: 7 },
      { q: "-12.50", p: "-1.25", n: -7 },
      { q: "0.00", p: "0.00", n: 0 },
    ];
    const written = "00012.50 00125    7 \n00012.50-00125-   7-\n00000.00 00000    0 \n";
    expect(format.write(lines)).toBe(written);
    expect(format.read(written)).toEqual([{ lines }]);
    expect(format.read("00012.50+00125+   7+\n")).toEqual([{ lines: [lines[0]] }]);
    expect(message(() => format.read("-0012.50 00125    7 \n"))).toContain(
      'column Q: "-0012.50" is not a decimal number with "." as decimal mark, its sign at the end',
    );
    expect(message(() => format.write([{ n: 12345 }]))).toContain("is 6 characters long");
  });

  it("reads and writes dates, and what stands for none", () => {
    const day = { name: "DAY", field: "day", type: "date", datePattern: "yyyyMMdd", width: 8 };
    const format = fixed([
      { ...A, width: 3 },
      { ...day, emptyAs: "00000000" },
    ]);
    expect(format.write([{ a: "x", day: "2030-10-15" }, { a: "y" }])).toBe(
      "x  20301015\ny  00000000\n",
    );
    expect(format.read("x  20301015\ny  00000000\nz          \n")).toEqual([
      { lines: [{ a: "x", day: "2030-10-15" }, { a: "y" }, { a: "z" }] },
    ]);
    expect(message(() => fixed([{ ...A, width: 3 }, day]).read("y  00000000\n"))).toContain(
      '"00000000" for no date, say so with emptyAs',
    );
    expect(message(() => format.read("x  20301315\n"))).toBe(
      'file f.txt, line 1, character 4, byte 3, record line, column DAY: "20301315" is not a date of the calendar written yyyyMMdd',
    );
  });

  it("does not write a value that reads as none", () => {
    const format = fixed([
      { ...A, width: 1 },
      {
        name: "N",
        field: "n",
        type: "decimal",
        scale: 2,
        impliedDecimals: true,
        width: 5,
        pad: "0",
        emptyAs: "00000",
      },
    ]);
    expect(format.write([{ a: "x" }, { a: "y", n: "0.01" }])).toBe("x00000\ny00001\n");
    expect(format.read("x00000\ny00001\n")).toEqual([
      { lines: [{ a: "x" }, { a: "y", n: "0.01" }] },
    ]);
    expect(message(() => format.write([{ n: "0.00" }]))).toContain(
      'would be written "00000", which stands for no value (emptyAs)',
    );
  });

  it("shortRecords: accept reads a line without the spaces at its end", () => {
    const columns = [
      { ...A, width: 3 },
      { name: "N", field: "n", type: "integer", width: 4 },
      { ...B, width: 5 },
    ];
    const format = fixed(columns, { shortRecords: "accept" });
    expect(format.read("x     1b\ny     2\nz\n")).toEqual([
      { lines: [{ a: "x", n: 1, b: "b" }, { a: "y", n: 2 }, { a: "z" }] },
    ]);
    expect(message(() => format.read("x    1\n"))).toBe(
      "file f.txt, line 1, character 4, byte 3, record line, column N: the line stops inside the value, which may have lost its end",
    );
    expect(message(() => fixed(columns).read("x\n"))).toContain(
      "is 1 characters long, record type line is 12; shortRecords: accept reads a line that stops early",
    );
    // The place of a sign at the end may be a space that was dropped with the others.
    const signed = fixed(
      [
        { ...A, width: 1 },
        { name: "N", field: "n", type: "integer", sign: "trailing", width: 4 },
      ],
      { shortRecords: "accept" },
    );
    expect(signed.read("x  1\ny 12-\n")).toEqual([
      {
        lines: [
          { a: "x", n: 1 },
          { a: "y", n: -12 },
        ],
      },
    ]);
    expect(message(() => signed.read("x 1\n"))).toContain("stops inside the value");
  });

  it("shortRecords: accept still refuses a last line that stops early without a line end", () => {
    const amount = { name: "N", field: "n", type: "decimal", scale: 2, sign: "trailing", width: 7 };
    const format = fixed([{ ...A, width: 1 }, amount], { shortRecords: "accept" });
    expect(format.read("x  1.50\ny  1.50-\n")).toEqual([
      {
        lines: [
          { a: "x", n: "1.50" },
          { a: "y", n: "-1.50" },
        ],
      },
    ]);
    // The same line cut before its sign, at the end of a file that was cut.
    expect(message(() => format.read("x  1.50-\ny  1.50"))).toBe(
      "file f.txt, line 2, character 8, byte 16, record line: is 7 characters long of 8 and has no line end: the file may be cut",
    );
  });

  it("takes only spaces for nothing, and a carriage return only before a line feed", () => {
    const format = fixed([{ ...A, width: 3 }], { blankLines: "skip" });
    expect(format.read("\t\t\t\n\u00a0\u00a0\u00a0\n   \n")).toEqual([
      { lines: [{ a: "\t\t\t" }, { a: "\u00a0\u00a0\u00a0" }] },
    ]);
    expect(message(() => format.read("abc\r"))).toContain(
      "character 4, byte 3: a carriage return not followed by a line feed",
    );
  });

  it("reads a sign before the zeros of padding, never among them, nor alone", () => {
    const format = fixed([
      { name: "N", field: "n", type: "integer", width: 5, pad: "0" },
      { name: "M", field: "m", type: "integer", width: 4 },
    ]);
    expect(format.read("-0005  -7\n")).toEqual([{ lines: [{ n: -5, m: -7 }] }]);
    expect(message(() => format.read("00-05  -7\n"))).toContain('"00-05" is not a whole number');
    expect(message(() => format.read("-0005   -\n"))).toContain('"   -" is not a whole number');
  });

  it("refuses a line far longer than its records before cutting it into characters", () => {
    const format = fixed([{ ...A, width: 3 }]);
    expect(message(() => format.read("x".repeat(3_000_000)))).toBe(
      "file f.txt, line 1, character 1, byte 0: is 3000000 characters long, and the longest record type is 3",
    );
  });

  it("blankLines: skip reads on after a line of spaces", () => {
    const columns = [{ ...A, width: 3 }];
    const format = fixed(columns, { blankLines: "skip" });
    expect(format.read("x  \n\n   \ny  \n\r\n")).toEqual([{ lines: [{ a: "x" }, { a: "y" }] }]);
    // Longer than any record, and still a line that holds nothing.
    expect(format.read(`x  \n${" ".repeat(100)}\ny  \n`)).toEqual([
      { lines: [{ a: "x" }, { a: "y" }] },
    ]);
    expect(message(() => fixed(columns).read("x  \n\n"))).toContain(
      "line 2, character 1, byte 4: is empty",
    );
    expect(message(() => format.write([{}]))).toContain(
      "holds no value: a reader would skip the line",
    );
  });
});

describe("records of the file and at the end of a document", () => {
  const order = canonicalExample("order");
  const second = { ...order, documentNumber: "PO-0101", requestedDeliveryDate: undefined };
  const control = loadCsvFormat(formatExample("orders-control.csv.yaml"));
  const written = [
    "A;order;1;",
    "H;PO-0100;15/10/2030;22/10/2030;EUR;9520000000011;",
    "L;1;9520000010010;SAMPLE BISCUITS 200G;12;1,00;",
    "L;2;9520000010027;SAMPLE JUICE 1L;24;2,50;",
    "L;3;9520000010034;SAMPLE COFFEE 250G;6;12,00;",
    "T;3;",
    "H;PO-0101;15/10/2030;00/00/0000;EUR;9520000000011;",
    "L;1;9520000010010;SAMPLE BISCUITS 200G;12;1,00;",
    "L;2;9520000010027;SAMPLE JUICE 1L;24;2,50;",
    "L;3;9520000010034;SAMPLE COFFEE 250G;6;12,00;",
    "T;3;",
    "Z;2;12;",
  ];
  const file = (lines: readonly string[]) => ({ "orders.csv": bytes(`${lines.join("\r\n")}\r\n`) });
  const read = (lines: readonly string[]) => readCsv(control, file(lines));
  const edited = (edit: (lines: string[]) => void) => {
    const lines = [...written];
    edit(lines);
    return message(() => read(lines));
  };

  it("are written with their counts", () => {
    const [rendered] = renderCsv(control, [order, second]);
    expect(text(rendered?.bytes ?? new Uint8Array()).split("\r\n")).toEqual([...written, ""]);
  });

  it("are read into every document, and the file is the same again", () => {
    const documents = read(written);
    expect(documents).toHaveLength(2);
    expect(
      documents.map((d) => [d["documentType"], d["schemaVersion"], d["documentNumber"]]),
    ).toEqual([
      ["order", 1, "PO-0100"],
      ["order", 1, "PO-0101"],
    ]);
    expect(documents.map((d) => (d["lines"] as JsonObject[]).length)).toEqual([3, 3]);
    expect(documents[1]).not.toHaveProperty("requestedDeliveryDate");
    const [again] = renderCsv(control, documents);
    expect(again?.bytes).toEqual(file(written)["orders.csv"]);
  });

  it("show a file that was cut or changed", () => {
    expect(edited((lines) => lines.splice(3, 1))).toBe(
      "file orders.csv, line 5, character 3, byte 162, record total, column LINES: says 3 records of type line, and the document has 2: it may be incomplete",
    );
    expect(edited((lines) => lines.pop())).toBe(
      "file orders.csv, record end: is missing at the end of the file, which may be incomplete",
    );
    expect(edited((lines) => lines.shift())).toContain(
      "line 1, character 1, byte 0, record header: comes before the start record, which starts the file",
    );
    expect(edited((lines) => lines.splice(6, 5))).toContain(
      "record end, column ORDERS: says 2 records of type header, and the file has 1",
    );
    expect(edited((lines) => lines.splice(5, 1))).toContain(
      "line 2, character 1, byte 12, record header: starts a document that no total record ends",
    );
    expect(edited((lines) => lines.splice(10, 1))).toContain("that no total record ends");
    expect(message(() => read([]))).toContain("record start: is missing at the start of the file");
    expect(message(() => readCsv(control, { "orders.csv": new Uint8Array() }))).toBe(
      "file orders.csv, record start: is missing at the start of the file, which may be incomplete",
    );
  });

  it("are refused out of their place", () => {
    expect(edited((lines) => lines.push(lines[1] as string))).toContain(
      "line 13, character 1, byte 417, record header: comes after the end record, which ends the file",
    );
    expect(edited((lines) => lines.splice(2, 0, lines[0] as string))).toContain(
      "line 3, character 1, byte 64, record start: starts the file, and comes a second time",
    );
    expect(edited((lines) => lines.splice(6, 0, lines[2] as string))).toContain(
      "record line: comes after the total record, which ends the document",
    );
    expect(edited((lines) => lines.splice(1, 5, "T;0;"))).toContain(
      "record total: comes before any header record, which starts a document",
    );
    expect(edited((lines) => lines.splice(6, 0, "T;3;"))).toContain(
      "record total: comes after the total",
    );
  });

  it("are written from documents that are read one at a time", () => {
    // What the worker gives: a list whose items are parsed when they are asked for.
    const files = [order, second, order].map((document, index) =>
      JSON.stringify({ ...document, documentNumber: `PO-${index}` }),
    );
    let asked = 0;
    const lazy = new Proxy(files, {
      get(target, key) {
        if (typeof key === "string" && /^[0-9]+$/.test(key)) {
          asked++;
          return JSON.parse(target[Number(key)] as string);
        }
        return Reflect.get(target, key);
      },
    }) as readonly unknown[];
    const all = files.map((text) => JSON.parse(text));
    expect(renderCsv(control, lazy)).toEqual(renderCsv(control, all));
    // Once to write it, once to count its records, and once for each value of the file.
    expect(asked).toBe(files.length * 4);
  });

  it("hold one value for all the documents of a file", () => {
    expect(message(() => renderCsv(control, [order, { ...order, schemaVersion: 2 }]))).toBe(
      "file orders.csv, document 2, record start, column VERSION, schemaVersion: is 2, and 1 in document 1: the start record holds one value for the whole file",
    );
    expect(message(() => renderCsv(control, []))).toContain(
      "column KIND, documentType: is required",
    );
  });

  it("agree with the records of the documents that repeat a value", () => {
    const format = loadCsvFormat({
      formatVersion: 1,
      format: "csv",
      files: [
        {
          name: "f.csv",
          records: [
            {
              name: "start",
              placement: "file-start",
              columns: [
                { name: "T", value: "A" },
                { name: "N", field: "site" },
              ],
            },
            {
              name: "line",
              source: "lines",
              columns: [
                { name: "T", value: "L" },
                { name: "N", documentField: "site" },
                { name: "Q", field: "q" },
              ],
            },
            {
              name: "end",
              placement: "file-end",
              columns: [
                { name: "T", value: "Z" },
                { name: "N", count: ["line"] },
              ],
            },
          ],
        },
      ],
    });
    const documents = [{ site: "S1", lines: [{ q: "1" }, { q: "2" }] }];
    const [rendered] = renderCsv(format, documents);
    expect(text(rendered?.bytes ?? new Uint8Array())).toBe("A,S1\r\nL,S1,1\r\nL,S1,2\r\nZ,2\r\n");
    expect(readCsv(format, { "f.csv": rendered?.bytes ?? new Uint8Array() })).toEqual(documents);
    expect(message(() => readCsv(format, { "f.csv": bytes("A,S2\nL,S1,1\nZ,1\n") }))).toBe(
      'file f.csv, line 1, character 3, byte 2, record start, column N: site is "S2", but the document it belongs to has "S1"',
    );
    // A file without documents still says so, and is read as none.
    expect(readCsv(format, { "f.csv": bytes("A,\nZ,0\n") })).toEqual([]);
  });

  it("works the same in fixed width", () => {
    const format = loadFixedWidthFormat(formatExample("orders-control.fixed-width.yaml"));
    const [rendered] = renderFixedWidth(format, [order, second]);
    const content = text(rendered?.bytes ?? new Uint8Array());
    expect(content.split("\r\n").map((line) => line.trimEnd())).toEqual([
      "00order",
      "10PO-0100        2030101520301022SAMPLE RETAIL SA",
      "2000019520000010010 0000012.000 000000100 SAMPLE BISCUITS 200G",
      "2000029520000010027 0000024.000 000000250 SAMPLE JUICE 1L",
      "2000039520000010034 0000006.000 000001200 SAMPLE COFFEE 250G",
      "10PO-0101        2030101500000000SAMPLE RETAIL SA",
      "2000019520000010010 0000012.000 000000100 SAMPLE BISCUITS 200G",
      "2000029520000010027 0000024.000 000000250 SAMPLE JUICE 1L",
      "2000039520000010034 0000006.000 000001200 SAMPLE COFFEE 250G",
      "99000002000006",
      "",
    ]);
    const documents = readFixedWidth(format, { "ORDERS.TXT": rendered?.bytes ?? new Uint8Array() });
    expect(renderFixedWidth(format, documents)).toEqual([rendered]);
    // The same file with the spaces at the end of its lines left out.
    const trimmed = content
      .split("\r\n")
      .map((line) => line.trimEnd())
      .join("\r\n");
    expect(readFixedWidth(format, { "ORDERS.TXT": bytes(trimmed) })).toEqual(documents);
  });
});
