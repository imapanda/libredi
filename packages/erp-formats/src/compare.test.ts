import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CompareOptionError, compareFiles, normalizeValue } from "./compare.ts";
import { loadCsvFormat } from "./csv.ts";
import { compileDatePattern } from "./dates.ts";
import { loadFixedWidthFormat } from "./fixed-width.ts";
import type { Column } from "./layout.ts";
import { bytes } from "./test-support.ts";

/** A small invoice file: one H record, L records for the lines, T records for the VAT. */
const csv = loadCsvFormat({
  formatVersion: 1,
  format: "csv",
  separator: ";",
  decimalMark: ",",
  lineEnding: "crlf",
  bom: true,
  files: [
    {
      name: "invoices.csv",
      records: [
        {
          name: "header",
          columns: [
            { name: "RECORD", value: "H" },
            { name: "INVOICE_NO", field: "number" },
            { name: "CREATED", field: "created" },
            { name: "TOTAL", field: "total", type: "decimal" },
          ],
        },
        {
          name: "line",
          source: "lines",
          columns: [
            { name: "RECORD", value: "L" },
            { name: "LINE", field: "line", type: "integer" },
            { name: "ITEM", field: "item" },
            { name: "QUANTITY", field: "quantity", type: "decimal" },
          ],
        },
        {
          name: "tax",
          source: "taxes",
          columns: [
            { name: "RECORD", value: "T" },
            { name: "RATE", field: "rate", type: "decimal" },
            { name: "AMOUNT", field: "amount", type: "decimal" },
          ],
        },
      ],
    },
  ],
});

const ours = [
  "H;INV-1;2030-10-25T10:00;162,36",
  "L;1;SUP-001;12",
  "L;2;SUP-002;24",
  "L;3;SUP-003;6",
  "T;5,5;3,96",
  "T;20;14,40",
];

/** The lines as Libredi writes them: BOM and CRLF, as the format says. */
const ourFile = (lines: readonly string[] = ours) =>
  bytes(lines.length === 0 ? "\uFEFF" : `\uFEFF${lines.join("\r\n")}\r\n`);
/** The lines as another tool may write them: no BOM, LF. */
const theirFile = (lines: readonly string[]) =>
  bytes(lines.length === 0 ? "" : `${lines.join("\n")}\n`);

const compare = (theirs: readonly string[], options = {}) =>
  compareFiles(csv, "invoices.csv", ourFile(), theirFile(theirs), options);

const taken = (rule: string, what: string, ...pairs: [string, string][]) => ({
  rule,
  what,
  count: pairs.length,
  examples: pairs.map(([ours, theirs]) => ({ ours, theirs })),
});

const decimal: Column = {
  name: "N",
  type: "decimal",
  groupBy: false,
  required: false,
  decimalMark: ",",
};

describe("normalizeValue", () => {
  it("never takes a text for what it makes of another value", () => {
    const column = { name: "TOTAL", field: "total", type: "decimal", decimalMark: "." } as Column;
    // 1,500 is kept behind a NUL, as its comma may group thousands: a text with one is not it.
    expect(normalizeValue(column, "\u00001,500")).not.toBe(normalizeValue(column, "1,500"));
    expect(normalizeValue(column, "\u00001,500")).toBe(normalizeValue(column, "\u00001,500"));
  });

  it.each([
    ["162,36", "162.36"],
    ["162.36", "162.36"],
    ["0162,360", "162.36"],
    ["12", "12"],
    ["12,00", "12"],
    ["-0,00", "0"],
    [",5", "0.5"],
    ["+3,10", "3.1"],
    [" 7 ", "7"],
    ["abc", "abc"],
    ["", ""],
    // The other mark is read as a decimal mark only where it cannot be a thousands separator.
    ["1.5", "1.5"],
    ["0.500", "0.5"],
    [".500", "0.5"],
    ["1234.567", "1234.567"],
    ["1.5000", "1.5"],
    ["1,500", "1.5"],
    // Kept as written, behind a NUL that no number read starts with.
    ["1.500", "\u00001.500"],
    ["-12.000", "\u0000-12.000"],
    [" 999.000 ", "\u0000999.000"],
  ])("reads the number %j as %j", (text, normalized) => {
    expect(normalizeValue(decimal, text)).toBe(normalized);
  });

  it.each<[string, Partial<Column>, string, string]>([
    ["a thousands separator", { thousandsSeparator: "." }, "1.500", "1500"],
    ["a thousands separator left out", { thousandsSeparator: "." }, "1500,0", "1500"],
    ["groups that are not of three", { thousandsSeparator: "." }, "1.5", "1.5"],
    ["a sign at the end", { sign: "trailing" }, "12,50-", "-12.5"],
    ["a sign on the other side", { sign: "trailing" }, "-12,50", "-12.5"],
    ["what stands for no value", { emptyAs: "0" }, "0", ""],
    ["a zero that is one", { emptyAs: "0" }, "0,00", "0"],
  ])("follows %s", (_name, options, text, normalized) => {
    expect(normalizeValue({ ...decimal, ...options }, text)).toBe(normalized);
  });

  it("compares dates as days, and never one written another way", () => {
    const day = { ...decimal, type: "date", date: compileDatePattern("d/M/yyyy") } as Column;
    expect(normalizeValue(day, "05/01/2030")).toBe("2030-01-05");
    expect(normalizeValue(day, "5/1/2030")).toBe("2030-01-05");
    expect(normalizeValue(day, "2030-01-05")).toBe("\u00002030-01-05");
    expect(normalizeValue(day, "31/02/2030")).toBe("\u000031/02/2030");
    expect(normalizeValue(day, "")).toBe("");
  });

  it("reads 1,500 as 1500 or 1.5 by the decimal mark of the column, never both", () => {
    const point: Column = { ...decimal, decimalMark: "." };
    expect(normalizeValue(point, "1.500")).toBe("1.5");
    expect(normalizeValue(point, "1,500")).toBe("\u00001,500");
    expect(normalizeValue(point, "1,5")).toBe("1.5");
    expect(normalizeValue(decimal, "1,500")).not.toBe(normalizeValue(decimal, "1.500"));
    expect(normalizeValue(point, "1,500")).not.toBe(normalizeValue(point, "1.500"));
    // A kept value never equals a number read, whatever its last digits (#536).
    for (const [kept, read] of [
      ["1.123", "1,123"],
      ["1.123", "1,1230"],
      ["-1.123", "-1,123"],
      ["12.345", "12,345"],
    ] as const) {
      expect(normalizeValue(decimal, kept)).not.toBe(normalizeValue(decimal, read));
      expect(normalizeValue(point, kept.replace(".", ","))).not.toBe(
        normalizeValue(point, read.replace(",", ".")),
      );
    }
  });

  it("leaves a string and a record code as written", () => {
    expect(normalizeValue({ ...decimal, type: "string" }, "007")).toBe("007");
    expect(normalizeValue({ ...decimal, value: "H" }, "H")).toBe("H");
  });

  it("gives the same value for a number however its zeros and mark are written", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 12n), max: 10n ** 12n }),
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 3 }),
        fc.constantFrom(".", ","),
        (cents, leading, trailing, mark) => {
          const negative = cents < 0n;
          const abs = negative ? -cents : cents;
          const whole = `${"0".repeat(leading)}${abs / 100n}`;
          const after = `${String(abs % 100n).padStart(2, "0")}${"0".repeat(trailing)}`;
          const plain = `${negative ? "-" : ""}${abs / 100n},${String(abs % 100n).padStart(2, "0")}`;
          const written = `${negative ? "-" : ""}${whole}${mark}${after}`;
          // The column's mark is ","; "." is read as one unless it may group thousands (1.500).
          const grouped = mark === "." && after.length === 3 && /^[1-9][0-9]{0,2}$/.test(whole);
          expect(normalizeValue(decimal, written)).toBe(
            grouped ? `\u0000${written}` : normalizeValue(decimal, plain),
          );
        },
      ),
    );
  });
});

describe("compareFiles", () => {
  it("finds two files identical when they differ only by BOM, line endings, decimal mark and zeros", () => {
    const result = compare([
      "H;INV-1;2030-10-25T10:00;162.3600",
      "L;01;SUP-001;12,0",
      "L;2;SUP-002;24",
      "L;3;SUP-003;6.00",
      "T;5.5;3.96",
      "T;20,0;14.4",
    ]);
    expect(result).toEqual({
      result: "identical",
      records: { ours: 6, theirs: 6 },
      differences: [],
      // Every value that is written in two ways, whichever rule made it equal.
      absorbed: [
        taken("writing", "byte order mark", ["UTF-8", "none"]),
        taken("writing", "line ending", ["CRLF", "LF"]),
        taken("numbers", "header.TOTAL", ["162,36", "162.3600"]),
        taken("numbers", "line.LINE", ["1", "01"]),
        taken("numbers", "line.QUANTITY", ["12", "12,0"], ["6", "6.00"]),
        taken("numbers", "tax.RATE", ["5,5", "5.5"], ["20", "20,0"]),
        taken("numbers", "tax.AMOUNT", ["3,96", "3.96"], ["14,40", "14.4"]),
      ],
      aligned: true,
    });
  });

  it("keeps as a difference what a rule turned off would have taken as equal", () => {
    const other = ours.map((line) => line.replace("162,36", " 162.36 "));
    expect(compare(other, { off: ["numbers"] })).toMatchObject({
      result: "different",
      differences: [{ column: "TOTAL", ours: { value: "162,36" }, theirs: { value: " 162.36 " } }],
      absorbed: [{ rule: "writing" }, { rule: "writing" }],
    });
    expect(compare(other, { off: ["writing"] })).toMatchObject({
      result: "different",
      differences: [
        { kind: "writing", what: "byte order mark" },
        { kind: "writing", what: "line ending" },
      ],
      absorbed: [taken("numbers", "header.TOTAL", ["162,36", " 162.36 "])],
    });
  });

  it("says which dates, empty values and line endings of UTF-16 it took as equal", () => {
    const format = loadCsvFormat({
      formatVersion: 1,
      format: "csv",
      encoding: "utf-16le",
      files: [
        {
          name: "f.csv",
          records: [
            {
              name: "order",
              columns: [
                { name: "DAY", field: "day", type: "date", datePattern: "d/M/yyyy" },
                { name: "UNTIL", field: "until", emptyAs: "-" },
              ],
            },
          ],
        },
      ],
    });
    const file = (text: string) => new Uint8Array(Buffer.from(text, "utf16le"));
    const [mine, other] = [file("5/1/2030,-\r\n"), file("05/01/2030,\n")];
    expect(compareFiles(format, "f.csv", mine, other)).toMatchObject({
      result: "identical",
      absorbed: [
        taken("writing", "line ending", ["CRLF", "LF"]),
        taken("numbers", "order.DAY", ["5/1/2030", "05/01/2030"]),
        taken("numbers", "order.UNTIL", ["-", ""]),
      ],
    });
    expect(compareFiles(format, "f.csv", mine, other, { off: ["numbers"] })).toMatchObject({
      result: "different",
      differences: [{ column: "DAY" }, { column: "UNTIL" }],
    });
    // The low byte of this letter is the one of a line feed.
    const letters = [file("5/1/2030,\u010a\r\n"), file("5/1/2030,\u010a\n")] as const;
    expect(compareFiles(format, "f.csv", ...letters)).toMatchObject({
      absorbed: [taken("writing", "line ending", ["CRLF", "LF"])],
    });
  });

  it("gives the record, the line, the column and both values of a field that differs", () => {
    const theirs = [...ours];
    theirs[2] = "L;2;SUP-002;25";
    expect(compare(theirs)).toMatchObject({
      result: "different",
      differences: [
        {
          kind: "field",
          record: "line",
          column: "QUANTITY",
          columnNumber: 4,
          ours: { line: 3, value: "24" },
          theirs: { line: 3, value: "25" },
        },
      ],
    });
  });

  it("finds 1.500 and 1,500 different in a format with a decimal comma, and says why", () => {
    const theirs = [...ours];
    theirs[3] = "L;3;SUP-003;6.000";
    expect(compare(theirs)).toMatchObject({
      result: "different",
      differences: [
        {
          kind: "field",
          column: "QUANTITY",
          ours: { value: "6" },
          theirs: { value: "6.000" },
          reason: expect.stringContaining("may also be a thousands separator"),
        },
      ],
    });
    const same = [...ours];
    same[3] = "L;3;SUP-003;6,000";
    expect(compare(same).result).toBe("identical");
    const close = [...ours];
    close[3] = "L;3;SUP-003;1.123";
    const ourClose = [...ours];
    ourClose[3] = "L;3;SUP-003;1,123";
    expect(compareFiles(csv, "invoices.csv", ourFile(ourClose), theirFile(close)).result).toBe(
      "different",
    );
  });

  it("aligns the records so that a missing line does not shift every line after it", () => {
    const theirs = ours.filter((_, index) => index !== 1);
    const result = compare(theirs);
    expect(result).toMatchObject({
      result: "different",
      records: { ours: 6, theirs: 5 },
      differences: [
        { kind: "onlyOurs", record: "line", line: 2, values: ["L", "1", "SUP-001", "12"] },
      ],
    });
  });

  it("tells a record only theirs has", () => {
    const theirs = [...ours, "T;10;0,00"];
    expect(compare(theirs)).toMatchObject({
      differences: [{ kind: "onlyTheirs", record: "tax", line: 7, values: ["T", "10", "0,00"] }],
    });
  });

  it("pairs records of the same type between two records both files have", () => {
    const theirs = [...ours];
    theirs[1] = "L;1;SUP-009;12";
    theirs[2] = "L;2;SUP-002;99";
    const result = compare(theirs);
    expect(result.result).toBe("different");
    expect(
      result.result === "different" &&
        result.differences.map((d) => (d.kind === "field" ? `${d.ours.line}:${d.column}` : d.kind)),
    ).toEqual(["2:ITEM", "3:QUANTITY"]);
  });

  it("sorts the records of a type by the columns given, when their order does not matter", () => {
    const shuffled = [ours[0], ours[3], ours[1], ours[2], ours[5], ours[4]] as string[];
    expect(compare(shuffled).result).toBe("different");
    expect(compare(shuffled, { sortKeys: { line: ["ITEM"], tax: ["RATE"] } }).result).toBe(
      "identical",
    );
  });

  it("leaves out the columns to ignore, in every record type or in one", () => {
    const theirs = [...ours];
    theirs[0] = "H;INV-1;2030-10-26T07:12;162,36";
    expect(compare(theirs).result).toBe("different");
    expect(compare(theirs, { ignore: ["CREATED"] }).result).toBe("identical");
    expect(compare(theirs, { ignore: ["header.CREATED"] }).result).toBe("identical");
  });

  it("refuses options that name what the format does not have", () => {
    expect(() => compare(ours, { ignore: ["NOPE"] })).toThrow(CompareOptionError);
    expect(() => compare(ours, { ignore: ["nope.CREATED"] })).toThrow(CompareOptionError);
    expect(() => compare(ours, { sortKeys: { line: ["NOPE"] } })).toThrow(CompareOptionError);
    expect(() => compare(ours, { sortKeys: { nope: ["ITEM"] } })).toThrow(CompareOptionError);
  });

  it("reports a file that does not follow the format, with its side and position", () => {
    const result = compare([...ours, "X;what"]);
    expect(result).toMatchObject({
      result: "unreadable",
      side: "theirs",
      position: { file: "invoices.csv", line: 7 },
    });
  });

  it("finds exactly the records one file lacks, wherever they are", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("A", "B", "C"), { minLength: 1, maxLength: 40 }),
        fc.array(fc.boolean(), { minLength: 40, maxLength: 40 }),
        (items, drop) => {
          const lines = items.map((item, index) => `L;${index % 3};${item};1`);
          const kept = lines.filter((_, index) => !drop[index]);
          const result = compareFiles(csv, "invoices.csv", ourFile(lines), theirFile(kept));
          const dropped = lines.length - kept.length;
          if (dropped === 0) {
            expect(result.result).toBe("identical");
          } else {
            expect(result.result === "different" && result.differences.map((d) => d.kind)).toEqual(
              Array(dropped).fill("onlyOurs"),
            );
          }
        },
      ),
    );
  });

  it("compares line by line when the files differ too much to be aligned", () => {
    const many = (prefix: string) =>
      Array.from({ length: 2100 }, (_, index) => `L;${index + 1};${prefix}-${index};1`);
    const result = compareFiles(
      csv,
      "invoices.csv",
      ourFile(["H;INV-1;x;1", ...many("A")]),
      theirFile(["H;INV-1;x;1", ...many("B")]),
    );
    expect(result).toMatchObject({ result: "different", aligned: false });
    expect(result.result === "different" && result.differences).toHaveLength(2100);
  });
});

describe("compareFiles, fixed width", () => {
  const fixed = loadFixedWidthFormat({
    formatVersion: 1,
    format: "fixed-width",
    decimalMark: ".",
    lineEnding: "lf",
    files: [
      {
        name: "lines.txt",
        records: [
          {
            name: "line",
            source: "lines",
            columns: [
              { name: "ITEM", field: "item", width: 8 },
              {
                name: "QUANTITY",
                field: "quantity",
                type: "decimal",
                scale: 2,
                width: 8,
                align: "right",
                pad: "0",
              },
              {
                name: "PRICE",
                field: "price",
                type: "decimal",
                scale: 2,
                width: 6,
                align: "right",
                impliedDecimals: true,
                pad: "0",
              },
            ],
          },
        ],
      },
    ],
  });

  it("compares values out of their padding, with implied decimals read", () => {
    const result = compareFiles(
      fixed,
      "lines.txt",
      bytes("SUP-001 00012.50000150\n"),
      bytes("SUP-001 000012.5000150\r\n"),
    );
    expect(result.result).toBe("identical");
  });

  it("gives the value without its padding when it differs", () => {
    const result = compareFiles(
      fixed,
      "lines.txt",
      bytes("SUP-001 00012.50000150\n"),
      bytes("SUP-002 00012.50000150\n"),
    );
    expect(result).toMatchObject({
      differences: [{ column: "ITEM", ours: { value: "SUP-001" }, theirs: { value: "SUP-002" } }],
    });
  });
});

describe("large files", () => {
  const format = loadCsvFormat({
    formatVersion: 1,
    format: "csv",
    lineEnding: "lf",
    files: [
      {
        name: "f.csv",
        records: [
          {
            name: "line",
            source: "lines",
            columns: [
              { name: "N", field: "n" },
              { name: "V", field: "v" },
            ],
          },
        ],
      },
    ],
  });
  /** More lines than a function takes arguments. */
  const lines = 130_000;
  const file = (value: (line: number) => string) =>
    bytes(Array.from({ length: lines }, (_, i) => `${i},${value(i)}\n`).join(""));

  it("are compared whether few of their lines differ, all of them, or their order", () => {
    const ours = file(() => "a");
    const few = compareFiles(
      format,
      "f.csv",
      ours,
      file((i) => (i % 10_000 === 0 ? "b" : "a")),
    );
    expect(few).toMatchObject({ result: "different", aligned: true });
    expect(few.result === "different" && few.differences).toHaveLength(13);
    const all = compareFiles(
      format,
      "f.csv",
      ours,
      file(() => "b"),
    );
    expect(all.result === "different" && all.differences).toHaveLength(lines);
    const sorted = compareFiles(format, "f.csv", ours, ours, { sortKeys: { line: ["V", "N"] } });
    expect(sorted).toMatchObject({ result: "identical" });
  }, 60_000);
});
