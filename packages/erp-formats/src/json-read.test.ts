import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FormatError, LayoutError, TooLargeError } from "./errors.ts";
import { isDescribedJson, loadJsonFormat, renderJson } from "./json.ts";
import { MAX_DEPTH, readJson } from "./json-read.ts";
import { bytes, formatExample, text } from "./test-support.ts";

const json = (overrides: object) => {
  const format = loadJsonFormat({ formatVersion: 1, format: "json", indent: 0, ...overrides });
  if (!isDescribedJson(format)) throw new Error("the format describes nothing");
  return {
    write: (...documents: object[]) => text(renderJson(format, documents)),
    read: (content: string | Uint8Array) =>
      readJson(format, typeof content === "string" ? bytes(content) : content, "f.json"),
  };
};

const message = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof FormatError) return error.message;
    throw error;
  }
  throw new Error("did not fail");
};

const problems = (overrides: object): string[] => {
  try {
    loadJsonFormat({ formatVersion: 1, format: "json", ...overrides });
  } catch (error) {
    if (error instanceof LayoutError) return error.problems.map((p) => `${p.path} ${p.message}`);
    throw error;
  }
  return [];
};

const A = { path: "a", field: "a" };
const B = { path: "b", field: "b" };
const N = { path: "n", field: "n", type: "decimal" };
const small = (overrides: object = {}) => json({ fields: [A, B], ...overrides });

describe("an order with its lines, in an envelope", () => {
  const order = {
    layout: "array",
    wrapper: "data/orders",
    file: [
      { path: "version", value: 2 },
      { path: "data/sender", field: "sender", required: true },
    ],
    fields: [
      { path: "number", field: "documentNumber", required: true },
      { path: "buyer/gln", field: "parties.buyer.gln" },
      { path: "total", field: "total", type: "decimal", scale: 2 },
      { path: "urgent", field: "urgent", type: "boolean" },
    ],
    records: [
      {
        path: "body/lines",
        source: "lines",
        fields: [
          { path: "no", field: "lineNumber", type: "integer", required: true },
          { path: "qty", field: "quantity", type: "decimal" },
        ],
        records: [{ path: "refs", source: "refs", fields: [{ path: ".", field: "value" }] }],
      },
    ],
  };
  const documents = [
    {
      sender: "ERP-1",
      documentNumber: "PO-1",
      parties: { buyer: { gln: "9520000000011" } },
      total: "1234567890123456789012.50",
      urgent: false,
      lines: [
        { lineNumber: 1, quantity: "0.10", refs: [{ value: "x" }, { value: 'é "y"' }] },
        { lineNumber: 2 },
      ],
    },
    { sender: "ERP-1", documentNumber: "PO-2" },
  ];

  it("is written as its description says, with every digit of its numbers", () => {
    expect(json({ ...order, indent: 2 }).write(...documents)).toBe(`{
  "version": 2,
  "data": {
    "sender": "ERP-1",
    "orders": [
      {
        "number": "PO-1",
        "buyer": {
          "gln": "9520000000011"
        },
        "total": 1234567890123456789012.50,
        "urgent": false,
        "body": {
          "lines": [
            {
              "no": 1,
              "qty": 0.10,
              "refs": [
                "x",
                "é \\"y\\""
              ]
            },
            {
              "no": 2
            }
          ]
        }
      },
      {
        "number": "PO-2"
      }
    ]
  }
}
`);
  });

  it("is read back to the same documents", () => {
    const format = json(order);
    expect(format.read(format.write(...documents))).toEqual(documents);
    expect(format.read('{"version":2,"data":{"sender":"E","orders":[]}}')).toEqual([]);
    expect(message(() => format.write())).toBe(
      "column data/sender, sender: is required but missing",
    );
  });

  it("refuses a file without the array of its documents, which is not an empty one", () => {
    const format = json({ ...order, unknown: "ignore" });
    expect(format.read('{"version":2,"data":{"sender":"E","orders":null}}')).toEqual([]);
    expect(message(() => format.read('{"version":2,"data":{"sender":"E","order":[]}}'))).toBe(
      "file f.json, line 1, character 1, byte 0: has no data/orders, where the format has its documents",
    );
  });

  it("names the place of an error in the file", () => {
    const format = json(order);
    expect(
      message(() =>
        format.read(
          '{"version":2,"data":{"sender":"E","orders":[{"number":"1","body":\n{"lines":[{"no":1},{"no":"2"}]}}]}}',
        ),
      ),
    ).toBe(
      "file f.json, line 2, character 26, byte 91, /data/orders/0/body/lines/1/no: is a string, and the format reads a number (numbers: string)",
    );
    expect(message(() => format.read('{"version":2,"data":{"orders":[]}}'))).toBe(
      "file f.json, line 1, character 1, byte 0, column data/sender: is required but missing",
    );
    expect(message(() => format.read('{"version":1}'))).toBe(
      'file f.json, line 1, character 12, byte 11, /version: "1" found where the format expects "2"',
    );
    expect(
      message(() =>
        format.write({ sender: "A", documentNumber: "1" }, { sender: "B", documentNumber: "2" }),
      ),
    ).toContain(
      'document 2, record file, column data/sender, sender: is "B", and "A" in document 1',
    );
  });
});

describe("the JSON Lines example", () => {
  const format = loadJsonFormat(formatExample("invoice-rows.json.yaml"));
  const row = {
    invoice_number: "INV-1",
    invoice_date: "2030-10-25",
    line: 1,
    gtin: "9520000010010",
    quantity: "12",
    unit_price: "2.50",
    paid: true,
  };
  const documents = [
    { rows: [row, { ...row, line: 2, description: "SAMPLE JUICE", quantity: "0.500" }] },
    { rows: [{ ...row, invoice_number: "INV-2" }] },
  ];

  it("is written one row on each line, and read into its documents", () => {
    if (!isDescribedJson(format)) throw new Error("the example describes its documents");
    const written = renderJson(format, documents);
    expect(text(written)).toBe(
      '{"invoice":"INV-1","date":"25/10/2030","line":1,"item":{"code":"9520000010010","label":null},"quantity":12,"price":2.50,"paid":true}\n' +
        '{"invoice":"INV-1","date":"25/10/2030","line":2,"item":{"code":"9520000010010","label":"SAMPLE JUICE"},"quantity":0.500,"price":2.50,"paid":true}\n' +
        '{"invoice":"INV-2","date":"25/10/2030","line":1,"item":{"code":"9520000010010","label":null},"quantity":12,"price":2.50,"paid":true}\n',
    );
    expect(readJson(format, written)).toEqual(documents);
  });

  it("is read as another tool may write it", () => {
    if (!isDescribedJson(format)) throw new Error("the example describes its documents");
    expect(
      readJson(
        format,
        bytes(
          '﻿{ "paid" : null , "quantity": 1.2e1, "line": 1.0, "date":"25/10/2030  ","invoice":"INV-1   ", "item":null, "extra":{"a":[1,{"b":"}"}]} }\r\n' +
            '{"invoice":"INV-1","date":"25/10/2030","line":2,"quantity":5}',
        ),
      ),
    ).toEqual([
      {
        rows: [
          { invoice_number: "INV-1", invoice_date: "2030-10-25", line: 1, quantity: "12" },
          { invoice_number: "INV-1", invoice_date: "2030-10-25", line: 2, quantity: "5" },
        ],
      },
    ]);
  });
});

describe("JSON numbers", () => {
  it.each([
    ["12.50", "12.50"],
    ["0.1", "0.1"],
    ["12345678901234567890.123456789012345678", "12345678901234567890.123456789012345678"],
    ["-0.05", "-0.05"],
    ["-0", "0"],
    ["-0.00", "0.00"],
    ["1e3", "1000"],
    ["1.25E+1", "12.5"],
    ["1.25e2", "125"],
    ["1.250e2", "125.0"],
    ["125e-2", "1.25"],
    ["5e-3", "0.005"],
    ["-5E-1", "-0.5"],
    ["0e5", "0"],
  ])("reads %s as the decimal %s", (literal, value) => {
    expect(json({ fields: [N] }).read(`{"n":${literal}}`)).toEqual([{ n: value }]);
  });

  it("writes and reads a decimal digit by digit", () => {
    const format = json({ fields: [{ ...N, scale: 2 }] });
    expect(format.write({ n: "9007199254740993.1" })).toBe('{"n":9007199254740993.10}\n');
    expect(format.read('{"n":9007199254740993.10}')).toEqual([{ n: "9007199254740993.10" }]);
  });

  it("reads a whole number, one written with decimals included", () => {
    const format = json({ fields: [{ ...N, type: "integer" }] });
    expect(format.read('{"n":12.0}')).toEqual([{ n: 12 }]);
    expect(format.read('{"n":1e2}')).toEqual([{ n: 100 }]);
    expect(message(() => format.read('{"n":12.5}'))).toContain('/n: "12.5" is not a whole number');
    expect(message(() => format.read('{"n":9007199254740993}'))).toContain(
      "is not a whole number between",
    );
    expect(message(() => format.read('{"n":1e999999999}'))).toContain(
      "1e999999999 has an exponent above 100",
    );
  });

  it("reads and writes them in a text when the format says so", () => {
    const format = json({
      numbers: "string",
      decimalMark: ",",
      thousandsSeparator: " ",
      fields: [N, { path: "i", field: "i", type: "integer", numbers: "number" }],
    });
    expect(format.write({ n: "1234.5", i: 7 })).toBe('{"n":"1 234,5","i":7}\n');
    expect(format.read('{"n":"1 234,5","i":7}')).toEqual([{ n: "1234.5", i: 7 }]);
    expect(message(() => format.read('{"n":1234.5}'))).toContain(
      "/n: is a number, and the format reads a string (numbers: number)",
    );
  });

  it("writes an amount in cents without zeros in front, and reads it back", () => {
    const format = json({ fields: [{ ...N, scale: 2, impliedDecimals: true, emptyAs: "-1" }] });
    for (const [value, written] of [
      ["0.05", "5"],
      ["-0.05", "-5"],
      ["12.50", "1250"],
      ["0.00", "0"],
    ] as const) {
      expect(format.write({ n: value })).toBe(`{"n":${written}}\n`);
      expect(format.read(`{"n":${written}}`)).toEqual([{ n: value }]);
    }
    expect(format.write({})).toBe('{"n":-1}\n');
    expect(format.read('{"n":-1}')).toEqual([{}]);
    expect(message(() => format.write({ n: "-0.01" }))).toContain(
      'would be written "-1", which stands for no value',
    );
  });
});

describe("reading a described JSON file", () => {
  it.each([
    [
      '{"a":"1","c":2}',
      "line 1, character 10, byte 9, /c: is not described by the format; unknown: ignore leaves out",
    ],
    [
      '{"a":"1",\n "a":"2"}',
      "line 2, character 2, byte 11, /a: comes a second time in the same object",
    ],
    [
      '{"a":12}',
      "line 1, character 6, byte 5, /a: is a number, and the format reads a string (give the field a type: integer or decimal)",
    ],
    ['{"a":true}', "/a: is a boolean, and the format reads a string"],
    ['{"a":["1"]}', "/a: is an array, and the format reads a value"],
    ['{"a":{"b":1}}', "/a: is an object, and the format reads a value"],
    ['["1"]', "line 1, character 1, byte 0: is an array, and the format reads an object"],
    ['"1"', "is a text, and the format reads an object"],
    ["null", "is null, and the format reads an object"],
    ["", "line 1, character 1, byte 0: is the end of the file, and the format reads an object"],
  ])("refuses %j, which is not what the format says", (content, expected) => {
    expect(message(() => small().read(content))).toContain(expected);
  });

  it("refuses a name that comes twice in an object that it leaves out too", () => {
    const format = small({ unknown: "ignore" });
    expect(message(() => format.read('{"a":"1","x":{"y":1,"y":2}}'))).toContain(
      "/x/y: comes a second time in the same object",
    );
    expect(message(() => format.read('{"x":1,"x":2}'))).toContain("/x: comes a second time");
  });

  it("refuses to write a document without rows, of which nothing would be left", () => {
    const format = small({ layout: "lines", rows: { source: "rows" } });
    expect(message(() => format.write({ rows: [] }))).toBe(
      "document 1, rows: has no rows: nothing of the document would be in the file",
    );
  });

  it("takes null, an empty text and a missing property as no value", () => {
    expect(small().read('{"a":null,"b":""}')).toEqual([{}]);
    expect(small({ missingValues: "null" }).write({ a: "1" })).toBe('{"a":"1","b":null}\n');
    const required = small({ fields: [{ ...A, required: true }] });
    expect(message(() => required.read('{"a":null}'))).toBe(
      "file f.json, line 1, character 6, byte 5, /a: is required but empty",
    );
    const lists = small({ records: [{ path: "l", source: "l", fields: [A] }] });
    expect(lists.read('{"l":null}')).toEqual([{}]);
    expect(lists.read('{"l":[]}')).toEqual([{}]);
    expect(message(() => lists.read('{"l":[null]}'))).toContain(
      "/l/0: is null, and the format reads an object",
    );
  });

  it("reads an array of documents, and JSON Lines strictly", () => {
    expect(small({ layout: "array" }).read(' [ {"a":"1"} , {"a":"2"} ]\n')).toEqual([
      { a: "1" },
      { a: "2" },
    ]);
    const lines = small({ layout: "lines" });
    expect(lines.read('{"a":"1"}\r\n{"a":"2"}')).toEqual([{ a: "1" }, { a: "2" }]);
    expect(lines.read("")).toEqual([]);
    expect(message(() => lines.read('{"a":"1"}\n\n{"a":"2"}'))).toBe(
      "file f.json, line 2, character 1, byte 10: is empty",
    );
    expect(
      small({ layout: "lines", blankLines: "skip" }).read('\n{"a":"1"}\n  \n\n{"a":"2"}\n\n'),
    ).toEqual([{ a: "1" }, { a: "2" }]);
    expect(message(() => lines.read('{"a":"1"} {"a":"2"}'))).toContain(
      "character 11, byte 10: holds something after its document: JSON Lines has one on each line",
    );
    expect(message(() => lines.read('{\n"a":"1"}'))).toContain(
      "line 1, character 1, byte 0: is on several lines",
    );
    expect(message(() => small().read('{"a":"1"} {"a":"2"}'))).toContain(
      "holds something after its end",
    );
  });

  it("drops the spaces that pad a text only when they are padding", () => {
    expect(small().read('{"a":"x  "}')).toEqual([{ a: "x  " }]);
    const trimming = small({ trimValues: true });
    expect(trimming.read('{"a":"x  ","b":"   "}')).toEqual([{ a: "x" }]);
    expect(message(() => trimming.write({ a: "x " }))).toContain(
      'column a, a: "x " starts or ends with a space',
    );
  });
});

describe("a hostile JSON file", () => {
  it.each([
    ["a comma too many", '{"a":"1",}', 'is "}" where a property name should be'],
    ["a comma missing", '{"a":"1" "b":"2"}', 'is a text where "," or "}" should be'],
    ["a name without quotes", "{a:1}", "is a where a property name should be"],
    ["single quotes", "{'a':'1'}", `is "'" where a property name should be`],
    ["a comment", '{/* x */"a":"1"}', 'is "/" where a property name should be'],
    ["a word", '{"a":NaN}', "/a: is NaN where a value should be"],
    ["a zero in front", '{"a":012}', "/a: is a number, and the format reads a string"],
    ["a point without decimals", '{"a":1.}', "/a: has a decimal point without decimals"],
    ["an exponent without digits", '{"a":1e}', "/a: has an exponent without digits"],
    ["a text never closed", '{"a":"1}', "line 1, character 6, byte 5, /a: a text is never closed"],
    [
      "a line break in a text",
      '{"a":"1\n"}',
      "/a: a text holds a line break or another control character, not escaped",
    ],
    ["an escape that is not one", '{"a":"\\x41"}', "/a: \\x is not an escape of JSON"],
    ["half an escape", '{"a":"\\u00"}', "/a: \\u needs four hexadecimal digits"],
    ["a NUL", '{"a":"\\u0000"}', "/a: a text holds \\u0000 or half of a character"],
    ["half a character", '{"a":"\\ud83d"}', "half of a character"],
    ["a file cut in the middle", '{"a":"1"', 'is the end of the file where "," or "}" should be'],
    ["UTF-16", "﻿{\u0000", "holds a NUL character"],
  ])("is refused: %s", (_name, content, expected) => {
    expect(message(() => small().read(content))).toContain(expected);
  });

  it("does not go deeper than its limit, described or left out", () => {
    const format = small({ unknown: "ignore" });
    const deep = (depth: number) => `{"c":${"[".repeat(depth - 1)}${"]".repeat(depth - 1)}}`;
    expect(format.read(deep(MAX_DEPTH))).toEqual([{}]);
    expect(message(() => format.read(deep(MAX_DEPTH + 1)))).toContain(
      `is inside ${MAX_DEPTH} objects and arrays, the most a file may have`,
    );
    expect(message(() => format.read(`{"c":${"[".repeat(500_000)}`))).toContain(
      "the most a file may have",
    );
    expect(message(() => format.read(`{"c":${'{"x":'.repeat(500_000)}`))).toContain(
      "the most a file may have",
    );
  });

  it("does not change the prototype of an object", () => {
    const format = small({ unknown: "ignore" });
    expect(format.read('{"__proto__":{"x":"1"},"constructor":1,"a":"1"}')).toEqual([{ a: "1" }]);
    expect(({} as { x?: string }).x).toBeUndefined();
  });

  it("whatever its bytes, is read or refused with a position", () => {
    const format = loadJsonFormat(formatExample("invoice-rows.json.yaml"));
    if (!isDescribedJson(format)) throw new Error("the example describes its documents");
    const original = text(
      renderJson(format, [
        {
          rows: [1, 2].map((line) => ({
            invoice_number: "é1",
            invoice_date: "2030-10-25",
            line,
            quantity: "1.5",
            paid: true,
          })),
        },
      ]),
    );
    const edit = fc.tuple(
      fc.nat(),
      fc.constantFrom(...'{}[]",:\\u0019.-eE tn\n\r\u0000é'.split("")),
      fc.constantFrom("set", "insert", "delete", "cut"),
    );
    fc.assert(
      fc.property(fc.array(edit, { minLength: 1, maxLength: 4 }), (edits) => {
        let content = original;
        for (const [at, char, kind] of edits) {
          const i = at % (content.length + 1);
          const rest =
            kind === "insert" ? content.slice(i) : kind === "cut" ? "" : content.slice(i + 1);
          content = content.slice(0, i) + (kind === "set" || kind === "insert" ? char : "") + rest;
        }
        try {
          readJson(format, bytes(content), "f.json");
          // What is read is JSON to JSON.parse too, line by line.
          for (const line of content.split("\n")) if (line.trim() !== "") JSON.parse(line);
        } catch (error) {
          expect(error).toBeInstanceOf(FormatError);
          expect((error as FormatError).position).toMatchObject({
            file: "f.json",
            offset: expect.any(Number),
          });
        }
      }),
      { numRuns: 1000 },
    );
  });
});

describe("a described JSON format, round trip", () => {
  it("gives back any document it can hold, and writes what JSON.parse reads", () => {
    const value = fc
      .string({ unit: "binary", minLength: 1, maxLength: 12 })
      .filter((t) => t.isWellFormed() && !t.includes("\0"));
    const decimal = fc
      .tuple(fc.boolean(), fc.bigInt({ min: 0n, max: 10n ** 30n }), fc.nat({ max: 99 }))
      .map(
        ([negative, whole, cents]) =>
          `${negative ? "-" : ""}${whole}.${String(cents).padStart(2, "0")}`,
      );
    const document = fc.record(
      {
        id: value,
        amount: decimal,
        cents: decimal,
        ok: fc.boolean(),
        items: fc.array(
          fc.record(
            { k: value, tags: fc.array(fc.record({ t: value }), { minLength: 1, maxLength: 3 }) },
            { requiredKeys: ["k"] },
          ),
          { minLength: 1, maxLength: 3 },
        ),
      },
      { requiredKeys: ["id"] },
    );
    const options = fc.record({
      layout: fc.constantFrom("array", "lines"),
      lineEnding: fc.constantFrom("lf", "crlf"),
      indent: fc.constantFrom(0, 2),
      missingValues: fc.constantFrom("omit", "null"),
      numbers: fc.constantFrom("number", "string"),
      bom: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(document, { maxLength: 3 }), options, (documents, chosen) => {
        const format = loadJsonFormat({
          formatVersion: 1,
          format: "json",
          ...chosen,
          fields: [
            { path: "id", field: "id" },
            { path: "x/amount", field: "amount", type: "decimal", scale: 2 },
            { path: "x/cents", field: "cents", type: "decimal", scale: 2, impliedDecimals: true },
            { path: "ok", field: "ok", type: "boolean" },
          ],
          records: [
            {
              path: "x/items",
              source: "items",
              fields: [{ path: "k", field: "k" }],
              records: [{ path: "tags", source: "tags", fields: [{ path: ".", field: "t" }] }],
            },
          ],
        });
        if (!isDescribedJson(format)) throw new Error("the format describes its documents");
        const written = renderJson(format, documents);
        expect(readJson(format, written)).toEqual(documents);
        const content = text(written);
        if (chosen.layout === "array") expect(JSON.parse(content)).toHaveLength(documents.length);
        else
          expect(
            content
              .split("\n")
              .filter((line) => line !== "")
              .map((line) => JSON.parse(line)),
          ).toHaveLength(documents.length);
      }),
      { numRuns: 500 },
    );
  });
});

describe("a JSON format that describes its documents", () => {
  it.each<[string, object, string]>([
    [
      "a constant that loses digits",
      { fields: [{ path: "v", value: 1e21 }] },
      "/fields/0/value is a number that loses digits: give it as a text, in quotes",
    ],
    [
      "a constant that no file can have",
      { fields: [{ path: "v", value: "a\u0000" }] },
      "/fields/0/value holds U+0000 (NUL), which utf-8 cannot write",
    ],
    [
      "blank lines in a file that is not of lines",
      { layout: "array", blankLines: "skip", fields: [A] },
      "/blankLines is for JSON Lines: layout: lines",
    ],
    [
      "a name that is empty",
      { fields: [{ path: "a//b", field: "a" }] },
      "/fields/0/path has a name that is empty",
    ],
    [
      "a value inside a value",
      { fields: [A, { ...B, path: "a/b" }] },
      "/fields/1/path goes through a, which holds a value",
    ],
    [
      "a wrapper of another layout",
      { wrapper: "w", fields: [A] },
      "/wrapper is around an array of documents: layout: array",
    ],
    [
      "rows in a file of one document",
      { rows: { source: "rows" }, fields: [A] },
      "/rows is for a file that repeats its rows: layout array or lines",
    ],
    [
      "values of the file without a wrapper",
      { layout: "array", file: [B], fields: [A] },
      "/file needs a wrapper",
    ],
    [
      "a value of the file where the documents are",
      { layout: "array", wrapper: "w", file: [{ path: "w", field: "b" }], fields: [A] },
      "/wrapper is already the place of a value of the file",
    ],
    [
      "a decimal comma in a JSON number",
      { fields: [{ ...N, decimalMark: "," }] },
      "/fields/0/decimalMark is for a number in a text: a JSON number has a point and no more",
    ],
    [
      "a text for no number",
      { fields: [{ ...N, emptyAs: "N/A" }] },
      "/fields/0/emptyAs is not a number",
    ],
    [
      "a text for no boolean",
      { fields: [{ ...A, type: "boolean", emptyAs: "-" }] },
      "/fields/0/emptyAs does not apply to true and false",
    ],
    [
      "numbers of a text",
      { fields: [{ ...A, numbers: "string" }] },
      "/fields/0/numbers applies to decimal and integer fields only",
    ],
    [
      "an option without a description",
      { numbers: "string" },
      "/numbers needs the fields or records that describe a document",
    ],
  ])("refuses %s", (_name, overrides, expected) => {
    expect(problems(overrides).join("\n")).toContain(expected);
  });
});

describe("the size of a file", () => {
  it("is limited in records, lists in the documents included", () => {
    const format = loadJsonFormat({
      formatVersion: 1,
      format: "json",
      layout: "lines",
      fields: [A],
      records: [{ path: "l", source: "l", fields: [B] }],
    });
    if (!isDescribedJson(format)) throw new Error("the format describes its documents");
    const file = bytes('{"a":"1","l":[{"b":"1"},{"b":"2"}]}\n{"a":"2"}\n');
    expect(readJson(format, file, "f.json", { maxRecords: 4 })).toHaveLength(2);
    expect(message(() => readJson(format, file, "f.json", { maxRecords: 3 }))).toBe(
      "file f.json, line 2, character 1, byte 36: is record 4, and a file may have 3: split it",
    );
  });

  it("is limited in documents for a caller that takes so many", () => {
    const format = loadJsonFormat({
      formatVersion: 1,
      format: "json",
      layout: "lines",
      rows: { source: "rows", groupBy: ["a"] },
      fields: [A],
    });
    if (!isDescribedJson(format)) throw new Error("the format describes its documents");
    const file = bytes('{"a":"1"}\n{"a":"1"}\n{"a":"2"}\n');
    expect(readJson(format, file, "f.json", { maxDocuments: 2 })).toHaveLength(2);
    expect(() => readJson(format, file, "f.json", { maxDocuments: 1 })).toThrow(TooLargeError);
  });

  it("does not make a writer hold all its documents", () => {
    const format = loadJsonFormat({
      formatVersion: 1,
      format: "json",
      layout: "lines",
      fields: [A],
    });
    let asked = 0;
    const lazy = new Proxy(["1", "2"], {
      get(target, key) {
        if (typeof key === "string" && /^[0-9]+$/.test(key)) {
          asked++;
          return { a: target[Number(key)] };
        }
        return Reflect.get(target, key);
      },
    });
    expect(text(renderJson(format, lazy))).toBe('{"a":"1"}\n{"a":"2"}\n');
    expect(asked).toBe(2);
  });
});
