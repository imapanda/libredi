import { describe, expect, it } from "vitest";
import { loadCsvFormat } from "./csv.ts";
import { LayoutError } from "./errors.ts";
import { loadFixedWidthFormat } from "./fixed-width.ts";
import { loadJsonFormat } from "./json.ts";
import { formatExample, formatExamples } from "./test-support.ts";
import { loadXmlFormat } from "./xml.ts";

const LOADERS: Record<string, (config: unknown) => unknown> = {
  csv: loadCsvFormat,
  "fixed-width": loadFixedWidthFormat,
  json: loadJsonFormat,
  xml: loadXmlFormat,
};

const problems = (load: (config: unknown) => unknown, config: unknown): string[] => {
  try {
    load(config);
  } catch (error) {
    if (error instanceof LayoutError) return error.problems.map((p) => `${p.path} ${p.message}`);
    throw error;
  }
  return [];
};

const csv = (files: unknown[], extra: object = {}) => ({
  formatVersion: 1,
  format: "csv",
  files,
  ...extra,
});
const lineFile = (columns: unknown[], extra: object = {}) => ({
  name: "f",
  records: [{ name: "line", source: "lines", columns }],
  ...extra,
});

describe("format configurations", () => {
  it("has examples for every format, and they load", () => {
    expect(formatExamples.length).toBeGreaterThanOrEqual(5);
    for (const name of formatExamples) {
      const config = formatExample(name) as { format: string };
      const load = LOADERS[config.format];
      expect(load, name).toBeDefined();
      expect(problems(load as (config: unknown) => unknown, config), name).toEqual([]);
      expect(name.endsWith(`.${config.format}.yaml`), name).toBe(true);
    }
  });

  it("refuses what the schema does not allow", () => {
    const column = { name: "A", field: "a" };
    expect(problems(loadCsvFormat, csv([lineFile([column])], { extra: 1 }))).toContain(
      " must NOT have additional properties (extra)",
    );
    expect(problems(loadCsvFormat, csv([lineFile([{ ...column, value: "X" }])]))).toContain(
      "/files/0/records/0/columns/0 must match exactly one schema in oneOf",
    );
    expect(problems(loadCsvFormat, csv([lineFile([{ ...column, separatr: ";" }])]))).toContain(
      "/files/0/records/0/columns/0 must NOT have unevaluated properties (separatr)",
    );
    expect(
      problems(loadCsvFormat, csv([lineFile([{ name: "A", field: "a.__proto__.b" }])])),
    ).toContain("/files/0/records/0/columns/0/field must NOT be valid");
    expect(problems(loadCsvFormat, csv([lineFile([column])], { separator: ";;" }))).toContain(
      "/separator must NOT have more than 1 characters",
    );
    expect(problems(loadCsvFormat, csv([]))).toContain("/files must NOT have fewer than 1 items");
    expect(problems(loadJsonFormat, { formatVersion: 1, format: "json", indent: 9 })).toContain(
      "/indent must be <= 8",
    );
    expect(problems(loadXmlFormat, { formatVersion: 1, format: "xml", root: "1x" })).toContain(
      "/root is the name of one element without a prefix, unless fields describe the file",
    );
    expect(
      problems(
        loadXmlFormat,
        JSON.parse('{"formatVersion":1,"format":"xml","root":"R","names":{"__proto__":"x"}}'),
      ),
    ).toContain("/names property name must be valid");
  });

  it("refuses what a schema cannot say", () => {
    const header = { name: "header", columns: [{ name: "N", field: "number" }] };
    const line = (columns: unknown[], extra: object = {}) => ({
      name: "line",
      source: "lines",
      columns,
      ...extra,
    });
    const cases: [unknown, string][] = [
      [
        csv([lineFile([{ name: "A", field: "a" }]), lineFile([{ name: "A", field: "b" }])]),
        "/files has two files named f",
      ],
      [
        csv([{ name: "f", header: true, records: [header, line([{ name: "A", field: "a" }])] }]),
        "/files/0/header a header line needs a file with one record type",
      ],
      [
        csv([
          {
            name: "f",
            records: [
              line([{ name: "T", value: "L" }]),
              { ...header, columns: [{ name: "T", value: "H" }] },
            ],
          },
        ]),
        "/files/0/records/1 a record without source starts each document: it must be the first record type",
      ],
      [
        csv([{ name: "f", records: [header, line([{ name: "A", field: "a" }])] }]),
        "/files/0/records/0 needs a column with a value, such as a record code, to be told apart from the other record types",
      ],
      [
        csv([
          {
            name: "f",
            records: [
              { ...header, columns: [{ name: "T", value: "X" }] },
              line([{ name: "T", value: "X" }]),
            ],
          },
        ]),
        "/files/0/records/1 cannot be told apart from record type header: give both a different value at the same place",
      ],
      [
        csv([lineFile([{ name: "A", field: "a", scale: 2 }])]),
        "/files/0/records/0/columns/0/scale applies to decimal columns only",
      ],
      [
        csv([lineFile([{ name: "A", value: "a", type: "integer" }])]),
        "/files/0/records/0/columns/0/type a column with a value writes it as is: leave the type out",
      ],
      [
        csv([lineFile([{ name: "A", documentField: "a", groupBy: true }])]),
        "/files/0/records/0/columns/0/groupBy applies to the field of a record with a source only",
      ],
      [
        csv([
          { name: "f", records: [{ name: "h", columns: [{ name: "A", documentField: "a" }] }] },
        ]),
        "/files/0/records/0/columns/0/documentField a record without source reads the document itself: use field",
      ],
      [
        csv([
          lineFile([
            { name: "A", field: "a" },
            { name: "B", field: "a" },
          ]),
        ]),
        "/files/0/records/0/columns has two columns for a",
      ],
      [
        csv([
          lineFile([
            { name: "A", field: "a" },
            { name: "A", field: "a.b" },
          ]),
        ]),
        "/files/0/records/0/columns has two columns named A",
      ],
      [
        csv([
          lineFile([
            { name: "A", field: "a" },
            { name: "B", field: "a.b" },
          ]),
        ]),
        "/files/0/records/0/columns a and a.b overlap",
      ],
      [
        csv([
          {
            name: "f",
            records: [
              {
                name: "h",
                columns: [
                  { name: "A", field: "n" },
                  { name: "B", field: "n" },
                ],
              },
            ],
          },
        ]),
        "/files/0/records/0/columns has two columns for the document field n",
      ],
      [
        csv([
          {
            name: "f",
            records: [
              { name: "h", columns: [{ name: "T", value: "H" }] },
              { name: "l", source: "lines", columns: [{ name: "T", value: "L" }] },
              { name: "c", source: "lines.charges", columns: [{ name: "T", value: "C" }] },
            ],
          },
        ]),
        "/files sources lines and lines.charges overlap",
      ],
      [
        csv([lineFile([{ name: "A", field: "a", decimalMark: "," }])]),
        "/files/0/records/0/columns/0/decimalMark applies to decimal columns only",
      ],
      [
        csv([lineFile([{ name: "A", documentField: "lines.count" }])]),
        "/files document field lines.count overlaps the source lines",
      ],
      [
        csv([
          lineFile([{ name: "A", documentField: "number" }]),
          {
            name: "g",
            records: [{ name: "x", source: "lines", columns: [{ name: "B", field: "b" }] }],
          },
        ]),
        "/files/1/records/0/source lines is already the source of record type line",
      ],
      [
        csv([
          { name: "f", records: [header] },
          {
            name: "g",
            records: [
              { name: "x", source: "lines", columns: [{ name: "B", documentField: "other" }] },
            ],
          },
        ]),
        "/files several files are matched by a document field they all carry, such as documentNumber: none is common to every file",
      ],
      [
        csv([lineFile([{ name: "A", field: "a" }])], { encoding: "windows-1252", bom: true }),
        "/bom a byte order mark exists in utf-8 and utf-16le only",
      ],
      [
        csv([lineFile([{ name: "A", field: "a" }])], { separator: "'", quote: "'" }),
        "/quote must differ from the separator",
      ],
      [
        csv([lineFile([{ name: "A", field: "a" }])], { quote: "-" }),
        "/quote starts a formula in front of every quoted value: use another, or formulaGuard: none",
      ],
    ];
    for (const [config, expected] of cases)
      expect(problems(loadCsvFormat, config)).toContain(expected);
    expect(
      problems(loadXmlFormat, {
        formatVersion: 1,
        format: "xml",
        root: "R",
        encoding: "windows-1252",
        declaration: false,
      }),
    ).toContain(
      "/declaration an XML file without a declaration is read as UTF-8: keep it to write another encoding",
    );
  });

  it("refuses options that do not go together, in both record formats", () => {
    const column = (options: object) => [{ name: "A", field: "a", ...options }];
    const cases: [object, string][] = [
      [
        { thousandsSeparator: "." },
        "thousandsSeparator applies to decimal and integer columns only",
      ],
      [{ type: "date", sign: "trailing" }, "sign applies to decimal and integer columns only"],
      [{ type: "integer", decimalMark: "," }, "decimalMark applies to decimal columns only"],
      [
        { type: "integer", impliedDecimals: true },
        "impliedDecimals applies to decimal columns only",
      ],
      [
        { type: "decimal", impliedDecimals: true },
        "impliedDecimals needs a decimal column with a scale",
      ],
      [
        { type: "decimal", scale: 2, impliedDecimals: true, thousandsSeparator: "," },
        "thousandsSeparator a number with implied decimals is digits only",
      ],
      [
        { type: "decimal", thousandsSeparator: "." },
        "thousandsSeparator must differ from the decimal mark",
      ],
      [{ datePattern: "ddMMyyyy" }, "datePattern applies to date columns only"],
      [{ type: "date", datePattern: "dd/mm/yyyy" }, "datePattern gives no month"],
      [
        { type: "date", datePattern: "ddMMyy" },
        "datePattern has a year of two digits: twoDigitYearsFrom must say the first of the hundred years it stands for, such as 1980",
      ],
      [
        { type: "date", twoDigitYearsFrom: 1980 },
        "twoDigitYearsFrom applies to a pattern with a year of two digits (yy) only",
      ],
      [
        { field: undefined, value: "X", emptyAs: "Y" },
        "emptyAs a column with a value is never empty",
      ],
      [{ field: undefined, count: ["line"] }, "count applies to a record type without source only"],
    ];
    for (const [options, expected] of cases) {
      const columns = column(JSON.parse(JSON.stringify(options)));
      if ("field" in options) delete (columns[0] as { field?: string }).field;
      const at = "/files/0/records/0/columns/0/";
      expect(problems(loadCsvFormat, csv([lineFile(columns)]))).toEqual([`${at}${expected}`]);
      const fixed = {
        ...csv([lineFile(columns.map((c) => ({ ...c, width: 20 })))]),
        format: "fixed-width",
      };
      // A decimal mark that does nothing was taken in fixed width by 1.0.0-rc.1, and still is.
      const idle = expected.startsWith("decimalMark");
      expect(problems(loadFixedWidthFormat, fixed)).toEqual(idle ? [] : [`${at}${expected}`]);
    }
  });

  it("refuses options of one format that do not go together", () => {
    const amount = { name: "A", field: "a", type: "decimal" };
    expect(problems(loadCsvFormat, csv([lineFile([amount])], { thousandsSeparator: "." }))).toEqual(
      ["/files/0/records/0/columns/0/thousandsSeparator must differ from the decimal mark"],
    );
    expect(
      problems(
        loadCsvFormat,
        csv([lineFile([{ name: "A", field: "a" }], { columnsByName: true })]),
      ),
    ).toEqual([
      "/files/0/columnsByName needs a header line (header: true), which names the columns",
    ]);
    expect(
      problems(
        loadCsvFormat,
        csv(
          [
            lineFile([
              { name: "A", value: "x " },
              { name: "B", field: "b", emptyAs: " -" },
            ]),
          ],
          {
            trimValues: true,
          },
        ),
      ),
    ).toEqual([
      "/files/0/records/0/columns/0/value starts or ends with a space, which a reader drops (trimValues)",
      "/files/0/records/0/columns/1/emptyAs starts or ends with a space, which a reader drops (trimValues)",
    ]);
    const fixed = (column: object) => ({
      ...csv([lineFile([{ name: "A", field: "a", width: 3, ...column }])]),
      format: "fixed-width",
    });
    expect(problems(loadFixedWidthFormat, fixed({ emptyAs: "NULL" }))).toEqual([
      "/files/0/records/0/columns/0/emptyAs is longer than the width, 3",
    ]);
    expect(
      problems(loadFixedWidthFormat, fixed({ type: "integer", pad: "0", thousandsSeparator: "." })),
    ).toEqual([
      "/files/0/records/0/columns/0/thousandsSeparator a number with thousands separators is padded with spaces",
    ]);
  });

  it("refuses what it would write and could not read, or never write", () => {
    const at = "/files/0/records/0/columns/0";
    const date = (options: object) => ({ name: "A", field: "a", type: "date", ...options });
    expect(
      problems(loadCsvFormat, csv([lineFile([date({ datePattern: "dd/MM/yyyy " })])])),
    ).toEqual([`${at}/datePattern starts or ends with a space, which a reader takes for padding`]);
    // The pattern of the format is checked once, used or not.
    expect(
      problems(
        loadCsvFormat,
        csv([lineFile([date({}), { name: "B", field: "b" }])], { datePattern: "dd/mm" }),
      ),
    ).toEqual(["/datePattern gives no year"]);
    expect(
      problems(
        loadCsvFormat,
        csv([lineFile([{ name: " ID", field: "a" }], { header: true })], { trimValues: true }),
      ),
    ).toEqual([`${at}/name starts or ends with a space, which a reader drops (trimValues)`]);

    const never = { quoting: "none", separator: "," };
    const amount = { name: "A", field: "a", type: "decimal" };
    const cases: [object, object, string][] = [
      [
        amount,
        { thousandsSeparator: "," },
        "thousandsSeparator writes the separator, and the format never quotes",
      ],
      [
        date({ datePattern: "dd,MM,yyyy" }),
        {},
        "datePattern writes the separator, and the format never quotes",
      ],
      [
        { name: "A", field: "a", emptyAs: "x,y" },
        {},
        "emptyAs holds the separator or a line break, and the format never quotes",
      ],
    ];
    for (const [column, options, expected] of cases) {
      const config = (quoting: object) => csv([lineFile([column])], { ...options, ...quoting });
      expect(problems(loadCsvFormat, config(never))).toEqual([`${at}/${expected}`]);
      expect(problems(loadCsvFormat, config({}))).toEqual([]);
    }

    const fixed = (column: object) => ({
      ...csv([lineFile([date({ width: 10, ...column })])]),
      format: "fixed-width",
    });
    expect(problems(loadFixedWidthFormat, fixed({}))).toEqual([]);
    expect(problems(loadFixedWidthFormat, fixed({ width: 9 }))).toEqual([
      `${at}/width is shorter than a date written yyyy-MM-dd, of 10 characters`,
    ]);
    expect(problems(loadFixedWidthFormat, fixed({ align: "right", pad: "0" }))).toEqual([
      `${at}/pad a date is padded with spaces: a digit it starts with would be taken for padding`,
    ]);
  });

  it("takes every format that 1.0.0-rc.1 took and could write", () => {
    const fixed = (columns: unknown[], extra: object = {}) => ({
      ...csv([lineFile(columns)], extra),
      format: "fixed-width",
    });
    // A mark that does nothing, a constant that the encoding lacks in a record that may never be
    // written, and a decimal comma next to a comma, which only whole numbers pass.
    expect(
      problems(
        loadFixedWidthFormat,
        fixed([{ name: "A", field: "a", type: "integer", width: 5, decimalMark: "," }]),
      ),
    ).toEqual([]);
    expect(
      problems(
        loadFixedWidthFormat,
        fixed([{ name: "A", value: "Ω", width: 1 }], { encoding: "windows-1252" }),
      ),
    ).toEqual([]);
    const amount = { name: "A", field: "a", type: "decimal" };
    for (const column of [amount, { name: "A", value: "x,y" }]) {
      expect(
        problems(
          loadCsvFormat,
          csv([lineFile([column])], { quoting: "none", separator: ",", decimalMark: "," }),
        ),
      ).toEqual([]);
    }
  });

  it("refuses records out of their place", () => {
    const type = (value: string) => ({ name: "T", value });
    const start = { name: "start", placement: "file-start", columns: [type("A")] };
    const header = { name: "header", columns: [type("H")] };
    const line = { name: "line", source: "lines", columns: [type("L")] };
    const total = { name: "total", placement: "document-end", columns: [type("T")] };
    const end = { name: "end", placement: "file-end", columns: [type("Z")] };
    const of = (...records: object[]) => problems(loadCsvFormat, csv([{ name: "f", records }]));
    expect(of(start, header, line, total, end)).toEqual([]);
    expect(of(start, line, end)).toEqual([]);
    expect(of(header, start, line)).toEqual([
      "/files/0/records/1 a record at the start of the file (placement: file-start) must be the first record type",
    ]);
    expect(of(header, total, line)).toEqual([
      "/files/0/records/1 a record at the end of each document (placement: document-end) comes after the record types with a source, and before one at the end of the file",
    ]);
    expect(of(header, end, line)).toEqual([
      "/files/0/records/1 a record at the end of the file (placement: file-end) must be the last record type",
    ]);
    expect(of(header, line, end, { ...end, name: "end2", columns: [type("Y")] })).toEqual([
      "/files/0/records/3 a record at the end of the file (placement: file-end) must be the last record type",
    ]);
    expect(of(line, total)).toEqual([
      "/files/0/records/1 a record at the end of each document needs one that starts it: a record type without source nor placement",
    ]);
    expect(of(header, { ...line, placement: "file-end" })).toEqual([
      "/files/0/records/1 a placement is for a record type without source",
    ]);
    expect(of(start, end)).toEqual([
      "/files/0/records/0 the file has no record type for its documents",
    ]);
    const counting = (record: object, count: string[]) => ({
      ...record,
      columns: [...(record as typeof end).columns, { name: "N", count }],
    });
    expect(of(header, line, counting(end, ["lines"]))).toEqual([
      "/files/0/records/2/columns/1/count has no record type lines to count",
    ]);
    expect(of(start, header, line, counting(total, ["start"]))).toEqual([
      "/files/0/records/3/columns/1/count start is written once per file, not in each document",
    ]);
    expect(
      of(header, line, {
        ...end,
        columns: [type("Z"), { name: "N", count: ["line"], required: true }],
      }),
    ).toEqual([
      "/files/0/records/2/columns/1/required a column with a count writes a whole number, never empty: leave it out",
    ]);
  });

  it("does not match the files of a document by what a file says once", () => {
    const start = (name: string) => ({
      name,
      records: [
        {
          name: `start-${name}`,
          placement: "file-start",
          columns: [
            { name: "T", value: "A" },
            { name: "S", field: "site" },
          ],
        },
        {
          name,
          source: name,
          columns: [
            { name: "T", value: "L" },
            { name: "Q", field: "q" },
          ],
        },
      ],
    });
    expect(problems(loadCsvFormat, csv([start("lines"), start("charges")]))).toEqual([
      "/files several files are matched by a document field they all carry, such as documentNumber: none is common to every file",
    ]);
  });

  it("fills in the defaults", () => {
    const format = loadCsvFormat(csv([lineFile([{ name: "A", field: "a", type: "decimal" }])]));
    expect(format).toMatchObject({
      encoding: "utf-8",
      bom: false,
      lineEnding: "crlf",
      separator: ",",
      quote: '"',
      quoting: "minimal",
      decimalMark: ".",
    });
    expect(format.files[0]?.records[0]?.columns[0]).toEqual({
      name: "A",
      field: "a",
      type: "decimal",
      groupBy: false,
      required: false,
      decimalMark: ".",
    });
  });
});
