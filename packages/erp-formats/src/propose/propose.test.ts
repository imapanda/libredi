import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FormatError } from "../errors.ts";
import { loadFormat, readFiles } from "../formats.ts";
import { bytes } from "../test-support.ts";
import { type Choice, ProposalError } from "./choices.ts";
import { UniqueNames } from "./names.ts";
import { type Proposal, type ProposeOptions, proposeFormat } from "./propose.ts";

const flows = fileURLToPath(new URL("../../../../examples/flows/", import.meta.url));

/** The ERP files of the example flows: what eight fictitious ERPs write. */
const samples = readdirSync(flows).flatMap((flow) =>
  readdirSync(`${flows}${flow}/fixtures`)
    .filter((file) => !file.endsWith(".edi"))
    .map((file) => [file, readFileSync(`${flows}${flow}/fixtures/${file}`)] as const),
);

const propose = (content: string, options: ProposeOptions = {}, name = "sample.txt"): Proposal =>
  proposeFormat(name, bytes(content), options);

/** The choice about a place, or about the nearest thing around it. */
const choiceAt = ({ choices }: Proposal, at: string): Choice | undefined =>
  choices.find((choice) => choice.at === at);

/** The options of a column of the first record type. */
const column = ({ format }: Proposal, index: number, record = 0): Record<string, unknown> =>
  (format["files"] as { records: { columns: Record<string, unknown>[] }[] }[])[0]?.records[record]
    ?.columns[index] ?? {};

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof ProposalError) return error.message;
    throw error;
  }
  throw new Error("did not fail");
};

describe("a draft from the files of the example flows", () => {
  it.each(samples)(
    "%s: reads the sample, and says where each of its options comes from",
    (name, file) => {
      const proposal = proposeFormat(name, file);
      expect(proposal.trial).toMatchObject({ reads: true });
      // A CSV file is described whole, so it is written again as it was. In XML and JSON, what is
      // around the documents is left out.
      if (proposal.format["format"] === "csv" && name !== "inv-2030-0002.supplier-invoices.csv") {
        expect(proposal.trial).toMatchObject({ same: true });
      }
      // Nothing is chosen without a word: every option and every value has its choice.
      const about = (at: string) => proposal.choices.some((choice) => choice.at === at);
      for (const key of Object.keys(proposal.format)) {
        if (["formatVersion", "files", "fields", "records", "namespaces"].includes(key)) continue;
        const at = key === "wrapper" ? "/root" : key === "bom" ? "/encoding" : `/${key}`;
        expect(
          about(at) || (key === "wrapper" && about("/layout")) || (key === "bom" && about("/bom")),
          key,
        ).toBe(true);
      }
      const walk = (value: unknown, at: string): void => {
        if (Array.isArray(value)) {
          for (const [index, item] of value.entries()) walk(item, `${at}/${index}`);
        } else if (typeof value === "object" && value !== null) {
          const item = value as Record<string, unknown>;
          if (("field" in item || "count" in item) && !("records" in item))
            expect(about(at), at).toBe(true);
          for (const [key, inner] of Object.entries(item)) walk(inner, `${at}/${key}`);
        }
      };
      walk(proposal.format, "");
    },
  );

  it("finds the pallets that hold lines, the namespace and the encoding of the XML export", () => {
    const [name, file] = samples.find(([sample]) => sample === "des-0100.xml") ?? ["", bytes("")];
    const proposal = proposeFormat(name, file);
    expect(proposal.format).toMatchObject({
      format: "xml",
      encoding: "windows-1252",
      lineEnding: "crlf",
      namespace: "urn:example:erp:export",
      wrapper: "Export/Despatches",
      root: "Despatch",
      unknown: "ignore",
      decimalMark: ",",
      records: [
        { path: "Lines/Line", source: "lines" },
        {
          path: "Pallets/Pallet",
          source: "pallets",
          records: [{ path: "Content", source: "content" }],
        },
      ],
    });
    expect(choiceAt(proposal, "/encoding")).toMatchObject({ confidence: "sure" });
    expect(choiceAt(proposal, "/root")).toMatchObject({ confidence: "likely" });
  });
});

/** What a draft reads in another file than its sample, or the message of its refusal. */
const readNext = ({ format }: Proposal, content: string): unknown => {
  try {
    return readFiles(loadFormat(format), { "sample.txt": bytes(content) });
  } catch (error) {
    if (error instanceof FormatError) return error.message;
    throw error;
  }
};

describe("what the sample does not say", () => {
  const csv = (rows: string[]) =>
    propose(`code;value\n${rows.map((value, i) => `C${i};${value}\n`).join("")}`);

  it.each<[string, string[], object, Choice["confidence"], string | undefined]>([
    [
      "a day that may be a month",
      ["01/02/2030", "03/04/2030"],
      { type: "date", datePattern: "dd/MM/yyyy" },
      "guess",
      "MM/dd/yyyy",
    ],
    [
      "a day that cannot be one",
      ["01/02/2030", "25/04/2030"],
      { type: "date", datePattern: "dd/MM/yyyy" },
      "sure",
      undefined,
    ],
    [
      "a month that cannot be a day",
      ["01/02/2030", "04/25/2030"],
      { type: "date", datePattern: "MM/dd/yyyy" },
      "sure",
      undefined,
    ],
    [
      "a year of two digits",
      ["31/12/30"],
      { type: "date", datePattern: "dd/MM/yy", twoDigitYearsFrom: 1970 },
      "guess",
      "twoDigitYearsFrom",
    ],
    [
      "eight digits that are dates",
      ["20301231", "20300101"],
      { type: "date", datePattern: "yyyyMMdd" },
      "likely",
      "a number or a code",
    ],
    ["eight digits that are not", ["20301331", "20300101"], {}, "likely", undefined],
    [
      "zeros for no date",
      ["20301231", "00000000"],
      { type: "date", datePattern: "yyyyMMdd", emptyAs: "00000000" },
      "likely",
      undefined,
    ],
    [
      "a date and a time",
      ["2030-12-31 08:30"],
      { type: "date", datePattern: "yyyy-MM-dd HH:mm" },
      "sure",
      undefined,
    ],
    ["a decimal comma", ["12,5", "3"], { type: "decimal" }, "sure", undefined],
    [
      "a comma before three digits",
      ["1,500", "2,250"],
      { type: "decimal", decimalMark: "," },
      "guess",
      "thousandsSeparator",
    ],
    [
      "a sign at the end",
      ["12.50-", "3.00"],
      { type: "decimal", sign: "trailing" },
      "sure",
      undefined,
    ],
    [
      "a day before a point, which nobody writes after the month",
      ["01.02.2030", "03.04.2030"],
      { type: "date", datePattern: "dd.MM.yyyy" },
      "likely",
      "MM.dd.yyyy",
    ],
    [
      "a registration number written in groups of three",
      ["552 100 554", "732 829 320"],
      { type: "decimal", thousandsSeparator: " " },
      "likely",
      "a text, if it is a code",
    ],
    ["a version", ["4.10", "1.0"], { type: "decimal" }, "likely", "a text, if it is a version"],
    ["digits", ["12", "7"], {}, "guess", "type: decimal"],
    ["digits after zeros", ["007", "012"], {}, "likely", "padding"],
    ["a counter", ["1", "2", "3"], { type: "integer" }, "likely", undefined],
    ["long codes", ["9520000010010", "9520000010027"], {}, "likely", undefined],
    ["nothing", ["", ""], {}, "guess", "once a value shows it"],
    [
      "a word for nothing",
      ["12.50", "NULL"],
      { type: "decimal", emptyAs: "NULL" },
      "sure",
      undefined,
    ],
    ["numbers and words", ["12.50", "about 3"], {}, "sure", undefined],
  ])("%s", (_name, values, options, confidence, otherwise) => {
    const proposal = csv(values);
    const { name: _column, field: _field, ...found } = column(proposal, 1);
    expect(found).toEqual(options);
    const choice = choiceAt(proposal, "/files/0/records/0/columns/1");
    expect(choice?.confidence).toBe(confidence);
    if (otherwise !== undefined) expect(choice?.otherwise).toContain(otherwise);
    expect(proposal.trial).toMatchObject({ reads: true });
  });

  it("is how numbers are written only when no value of the file shows it", () => {
    // 1,500 alone may be one and a half; next to 2.250,75 it cannot.
    const proposal = propose("a;b\nx;1.500\ny;2.250,75\n");
    expect(proposal.format).toMatchObject({ decimalMark: ",", thousandsSeparator: "." });
    expect(choiceAt(proposal, "/thousandsSeparator")?.confidence).toBe("sure");
  });

  it("is not shown by dates and other marks between digits", () => {
    const proposal = propose("a;b;c\n15.10.2030;01.23.45.67;1,500\n16.10.2030;02.34.56.78;2,500\n");
    expect(proposal.format).not.toHaveProperty("thousandsSeparator");
    expect(proposal.format).not.toHaveProperty("decimalMark");
    expect(column(proposal, 0)).toMatchObject({ type: "date", datePattern: "dd.MM.yyyy" });
    expect(column(proposal, 1)).not.toHaveProperty("type");
  });

  it("is the decimal mark of numbers that only show their thousands", () => {
    const proposal = propose("a;b\nx;1.234.567\ny;12\n");
    expect(proposal.format).toMatchObject({ thousandsSeparator: ".", decimalMark: "," });
    expect(choiceAt(proposal, "/decimalMark")?.confidence).toBe("likely");
    expect(column(proposal, 1)).toMatchObject({ type: "decimal" });
    expect(proposal.trial).toMatchObject({ reads: true, same: true });
  });

  it("is said of a column alone when it is not written as the others", () => {
    const mixed = propose("a;b;c\nx;12,5;12.5\ny;3,25;3.25\n");
    expect(mixed.format).toMatchObject({ decimalMark: "," });
    expect(column(mixed, 2)).toMatchObject({ type: "decimal", decimalMark: "." });
    expect(mixed.trial).toMatchObject({ reads: true, same: true });
    // A point between thousands here and before decimals there: one format cannot say both.
    const against = propose("a;b;c\nx;1.234,50;12.5\ny;2.345,75;3.25\n");
    expect(column(against, 2)).not.toHaveProperty("type");
    expect(choiceAt(against, "/files/0/records/0/columns/2")?.confidence).toBe("guess");
    expect(against.trial).toMatchObject({ reads: true, same: true });
  });

  it("is what a point before three digits is, when the file has two decimal marks", () => {
    const proposal = propose("POS;ITEM;QTY;PRICE\n1.1;SCREW;1.500;12,50\n1.2;BOLT;2.250;3,10\n");
    expect(proposal.format).toMatchObject({ decimalMark: "," });
    expect(choiceAt(proposal, "/decimalMark")).toMatchObject({
      confidence: "likely",
      otherwise: expect.stringContaining('"1.1"'),
    });
    expect(column(proposal, 2)).toMatchObject({ type: "decimal", thousandsSeparator: "." });
    expect(choiceAt(proposal, "/files/0/records/0/columns/2")).toMatchObject({
      confidence: "guess",
      because: expect.stringContaining("two decimal marks"),
      otherwise: expect.stringContaining('decimalMark: "."'),
    });
    expect(proposal.trial).toMatchObject({ reads: true });
  });

  it("is a guess too beside a version number in another record", () => {
    const proposal = propose(
      "H;PO-1;1.0\nL;1;A;1.500;12,50\nL;2;B;2.000;3,10\nH;PO-2;1.0\nL;1;A;3.000;1,20\n",
    );
    expect(proposal.format).toMatchObject({ decimalMark: "," });
    expect(choiceAt(proposal, "/files/0/records/1/columns/3")?.confidence).toBe("guess");
  });

  it("is a guess beside a version that is all that shows a decimal mark", () => {
    const proposal = propose(
      "H;1.0;PO-1\nL;SCREW;1.500;12\nL;BOLT;2.000;7\nH;1.0;PO-2\nL;NUT;3.000;9\n",
    );
    expect(choiceAt(proposal, "/decimalMark")).toMatchObject({
      confidence: "likely",
      because: expect.stringContaining("may be a version"),
    });
    expect(choiceAt(proposal, "/files/0/records/1/columns/2")).toMatchObject({
      confidence: "guess",
      because: expect.stringContaining('"1.500" has "." before exactly three digits'),
      otherwise: expect.stringContaining("is a whole number"),
    });
    // A price shows the mark for good.
    const priced = propose("num;qty;price\nA;1.500;12.75\nB;2.250;13.10\n");
    expect(choiceAt(priced, "/decimalMark")?.confidence).toBe("sure");
  });

  it("is the encoding of a sample without a special character", () => {
    expect(choiceAt(propose("a;b\n1;2\n"), "/encoding")).toMatchObject({
      confidence: "guess",
      otherwise: expect.stringContaining("windows-1252"),
    });
    expect(choiceAt(propose("a;b\né;2\n"), "/encoding")).toMatchObject({
      confidence: "sure",
      choice: "UTF-8",
    });
    const euro = new Uint8Array([...bytes("a;b\n"), 0x80, ...bytes(";2\n")]);
    expect(proposeFormat("f", euro).format).toMatchObject({ encoding: "windows-1252" });
    expect(choiceAt(proposeFormat("f", euro), "/encoding")).toMatchObject({ confidence: "likely" });
    const accent = new Uint8Array([...bytes("a;b\n"), 0xe9, ...bytes(";2\n")]);
    expect(choiceAt(proposeFormat("f", accent), "/encoding")).toMatchObject({
      confidence: "guess",
      otherwise: expect.stringContaining("iso-8859-15"),
    });
  });
});

describe("the lines of a file", () => {
  it("that mix records are told apart, with the ones of the file and their counts", () => {
    const file = [
      "A;order;",
      "H;PO-1;15/10/2030;",
      "L;1;9520000010010;12;1 001,00;",
      "L;2;9520000010027;24;2,50;",
      "T;2;",
      "H;PO-2;00/00/0000;",
      "L;1;9520000010010;12;1,00;",
      "L;2;9520000010027;24;2,50;",
      "L;3;9520000010034;6;12,00;",
      "T;3;",
      "Z;2;11;",
      "",
    ].join("\r\n");
    const proposal = propose(file);
    expect(proposal.trial).toEqual({ reads: true, documents: 2, same: true });
    expect(proposal.format).toMatchObject({
      trailingSeparator: true,
      decimalMark: ",",
      thousandsSeparator: " ",
      files: [
        {
          records: [
            { name: "a", placement: "file-start" },
            { name: "h" },
            { name: "l", source: "l_list" },
            { name: "t", placement: "document-end", columns: [{ value: "T" }, { count: ["l"] }] },
            {
              name: "z",
              placement: "file-end",
              columns: [{ value: "Z" }, { count: ["h"] }, { count: ["a", "h", "l", "t", "z"] }],
            },
          ],
        },
      ],
    });
    // Two documents and "2" may be chance, eleven records and "11" hardly.
    expect(choiceAt(proposal, "/files/0/records/4/columns/1")?.confidence).toBe("guess");
    expect(choiceAt(proposal, "/files/0/records/4/columns/2")?.confidence).toBe("likely");
  });

  it("are one document for each run of a value that repeats, which is a guess", () => {
    const proposal = propose("order,line\nPO-1,1\nPO-1,2\nPO-2,1\n");
    expect(column(proposal, 0)).toMatchObject({ groupBy: true });
    expect(choiceAt(proposal, "/files/0/records/0/columns/0/groupBy")).toMatchObject({
      confidence: "guess",
    });
    expect(proposal.trial).toMatchObject({ documents: 2 });
  });

  it("may be padded, blank or short, which the draft accepts and says", () => {
    const proposal = propose("code ;name  \nA    ;x y   \n;\nB    \n");
    expect(proposal.format).toMatchObject({
      trimValues: true,
      blankLines: "skip",
      shortRecords: "accept",
    });
    expect(choiceAt(proposal, "/shortRecords")?.confidence).toBe("guess");
    expect(proposal.trial).toMatchObject({ reads: true });
  });

  it("have quotes that are characters when they do not go in pairs", () => {
    const proposal = propose('code;size\nA;12" pipe\nB;3" pipe\n');
    expect(proposal.format).toMatchObject({ quoting: "none" });
    expect(proposal.trial).toMatchObject({ reads: true, same: true });
  });

  it("of fixed width are cut where every line has spaces, which is a guess", () => {
    const proposal = propose(
      "01PO-0100        20301015\n0200019520000010010      12.000\n01PO-0101        20301016\n0200019520000010027       3.000\n",
    );
    expect(proposal.format).toMatchObject({
      format: "fixed-width",
      files: [
        { records: [{ name: "record_01" }, { name: "record_02", source: "record_02_list" }] },
      ],
    });
    expect(column(proposal, 2)).toMatchObject({ type: "date", datePattern: "yyyyMMdd", width: 8 });
    expect(
      proposal.choices.filter(
        ({ at, confidence }) => at === "/files/0/records/0" && confidence === "guess",
      ),
    ).toHaveLength(1);
    expect(proposal.trial).toEqual({ reads: true, documents: 2, same: true });
  });
});

describe("a fixed-width draft, on another file than its sample", () => {
  const line = (text: string, value: string) => `${text.padEnd(28 - value.length)}${value}\n`;
  const proposal = propose(
    line("ORANGE JUICE", "12.00") + line("BISCUITS", "99.95") + line("JAM", "3.10"),
  );

  it("reads a number that is wider than those of the sample", () => {
    expect(proposal.trial).toMatchObject({ reads: true, same: true });
    expect(readNext(proposal, line("ORANGE JUICE", "1250.00"))).toEqual([
      { rows: [{ column_1: "ORANGE JUICE", column_2: "1250.00" }] },
    ]);
    const choice = choiceAt(proposal, "/files/0/records/0/columns/1");
    expect(choice?.confidence).toBe("likely");
    expect(choice?.otherwise).toContain("width");
  });

  it("refuses a text that is longer, which would end in the number", () => {
    expect(readNext(proposal, line("BISCUITS, CHOCOLATE", "12.00"))).toContain(
      "is not a decimal number",
    );
  });

  it("refuses both next to digits that may be a code", () => {
    const digits = propose(line("ORANGE JUICE", "12") + line("BISCUITS", "200") + line("JAM", "5"));
    expect(digits.trial).toMatchObject({ reads: true, same: true });
    expect(column(digits, 1)).toMatchObject({ value: "", width: 13 });
    expect(readNext(digits, line("BISCUITS", "7"))).toEqual([
      { rows: [{ column_1: "BISCUITS", column_2: "7" }] },
    ]);
    for (const wider of [line("BISCUITS", "1200"), line("BISCUITS, CHOCOLATE", "12")]) {
      expect(readNext(digits, wider)).toContain("column GAP_2");
    }
    expect(choiceAt(digits, "/files/0/records/0/columns/1")?.confidence).toBe("guess");
  });

  it("leaves on the left what is on the left, digits and numbers too", () => {
    const left = (text: string, value: string) => `${text.padEnd(14)}${value.padEnd(10)}X\n`;
    for (const values of [
      ["12", "100", "3"],
      ["12.00", "99.95", "3.10"],
      ["1250.00", "3.10", "99.95"],
    ]) {
      const [a = "", b = "", c = ""] = values;
      const codes = propose(left("BISCUITS", a) + left("JAM", b) + left("TEA", c));
      expect(codes.trial, a).toMatchObject({ reads: true, same: true });
      expect(readNext(codes, left("JAM", a) + left("JAM", c))).toMatchObject([
        { rows: [{ column_2: a }, { column_2: c }] },
      ]);
    }
  });

  it("keeps the zeros in front of a number, and what is before it apart", () => {
    const zeros = propose(line("BISCUITS", "000012.00") + line("JAM", "000003.10"));
    expect(zeros.trial).toMatchObject({ reads: true, same: true });
    expect(column(zeros, 2)).toMatchObject({ width: 9 });
    expect(readNext(zeros, line("JAM", "9000012.00"))).toContain("column GAP_2");
  });
});

describe("a draft, on files that its sample did not show", () => {
  // What is written, and how: a word on the left, a number or digits on the right.
  const word = fc.stringMatching(/^[A-Z]{1,12}$/);
  const amount = fc
    .tuple(fc.integer({ min: 0, max: 99_999 }), fc.integer({ min: 0, max: 99 }))
    .map(([whole, cents]) => `${whole}.${String(cents).padStart(2, "0")}`);
  const quantity = fc.integer({ min: 1, max: 99_999 }).map(String);
  const row = fc.tuple(word, amount, word, quantity, word);
  const rows = fc.tuple(
    fc.array(row, { minLength: 2, maxLength: 5 }),
    fc.array(row, { minLength: 1, maxLength: 5 }),
  );
  const fixed = ([a, n, b, q, c]: readonly string[]) =>
    `${a?.padEnd(13)}${n?.padStart(10)}  ${b?.padEnd(13)}${q?.padStart(8)}  ${c?.padEnd(12)}\n`;
  /** The values of each row, without the names that the draft gives them. */
  const valuesOf = (documents: unknown) =>
    (documents as { rows: Record<string, unknown>[] }[]).flatMap((document) =>
      document.rows.map((each) => Object.values(each).map(String)),
    );

  it("gives every value whole, or refuses the file", () => {
    let read = 0;
    fc.assert(
      fc.property(rows, ([sample, next]) => {
        const proposal = propose(sample.map(fixed).join(""), { kind: "fixed-width" });
        const documents = readNext(proposal, next.map(fixed).join(""));
        if (typeof documents === "string") return;
        read++;
        expect(valuesOf(documents)).toEqual(next);
      }),
      { numRuns: 500 },
    );
    expect(read).toBeGreaterThan(50);
  });
});

describe("what a sample has that no description can have", () => {
  it("is a title above the names, which the draft says instead of taking it for a name", () => {
    const proposal = propose("Export 2030\nnum;day\n1;2030-10-15\n2;2030-10-16\n");
    expect(choiceAt(proposal, "/files/0")).toMatchObject({
      confidence: "guess",
      because: expect.stringContaining("no place for it"),
    });
    expect(column(proposal, 0)).toMatchObject({ name: "num" });
    expect(proposal.trial).toMatchObject({ reads: false });
  });

  it("is two columns of the same name, in a line that is not taken for values", () => {
    const proposal = propose("ORDER;QTY;PRICE;QTY\nA1;5;1,50;6\nA2;7;2,50;8\n");
    expect(proposal.format).toMatchObject({ files: [{ header: true }] });
    expect(proposal.choices).toContainEqual(
      expect.objectContaining({
        at: "/files/0/header",
        confidence: "guess",
        choice: "column 4 is called QTY_2",
        because: expect.stringContaining('"QTY" twice'),
      }),
    );
    expect(proposal.trial).toMatchObject({
      reads: false,
      problem: expect.stringContaining("QTY_2"),
    });
    // A code under a name has digits too.
    expect(propose("ORDER;ITEM;NAME;NAME\nA1;SCREW;X;Y\nA2;BOLT;Z;W\n").format).toMatchObject({
      files: [{ header: true }],
    });
    // Without a digit under it, the first line may be one of values.
    expect(propose("FR;FR;A\nBE;FR;B\n").format).not.toMatchObject({ files: [{ header: true }] });
  });

  it("is a column without a name", () => {
    const proposal = propose("a;;c\n1;x;2\n3;y;4\n");
    expect(proposal.choices).toContainEqual(
      expect.objectContaining({
        at: "/files/0/header",
        confidence: "guess",
        choice: "column 2 is called COLUMN_2",
      }),
    );
  });

  it("is lines of several widths, whose separator is then not sure", () => {
    const proposal = propose("num,day,amount\n1,10/11/2030,1,500\n2,11/11/2030,12\n");
    expect(choiceAt(proposal, "/separator")?.confidence).toBe("likely");
    expect(choiceAt(propose("a;b\n1;2\n"), "/separator")?.confidence).toBe("sure");
  });
});

describe("what the draft would change", () => {
  it("is said of zeros and plus signs in front of a number", () => {
    const proposal = propose("a;b\nx;007,50\ny;12,5\n");
    expect(choiceAt(proposal, "/files/0/records/0/columns/1")).toMatchObject({
      confidence: "likely",
      otherwise: expect.stringContaining('to keep "007,50" as it is'),
    });
    expect(proposal.trial).toMatchObject({ same: false, differsAtLine: 2 });
  });

  it.each(["15/03/1975", "10:30", "2030-10-15T10:30:00Z", "5%", "1e3"])(
    "is nothing for %s, a text that may be more, and that is not sure",
    (value) => {
      const choice = choiceAt(propose(`a;b\nx;${value}\n`), "/files/0/records/0/columns/1");
      expect(choice).toMatchObject({ confidence: "likely", otherwise: expect.any(String) });
    },
  );
});

describe("lines told apart by a code", () => {
  it("that all have as many values are one kind, which is a guess", () => {
    const proposal = propose("1;H;A\n2;L;5\n3;H;B\n4;L;6\n");
    expect(choiceAt(proposal, "/files/0/records")).toMatchObject({
      confidence: "guess",
      otherwise: expect.stringContaining('COLUMN_2 ("H", "L")'),
    });
  });

  it("are found in fixed width when the sample has one document only", () => {
    const proposal = propose(
      "01PO-0001   2030101520301022\n020001SAMPLE BISCUITS     000012000\n020002SAMPLE JUICE 1L     000002500\n9900010002\n",
    );
    expect(proposal.format).toMatchObject({ format: "fixed-width" });
    expect(proposal.trial).toMatchObject({ reads: true, documents: 1, same: true });
  });

  it("or not at all, in lines whose spaces at the end are left out", () => {
    const proposal = propose("AB001   X\nAB002   XYZ\nAB003   XY\n");
    expect(proposal.format).toMatchObject({ format: "fixed-width", shortRecords: "accept" });
    expect(proposal.trial).toMatchObject({ reads: true });
  });

  it("keep the numbers of a fixed-width file on the side they are on", () => {
    const proposal = propose("ABCDEF   12.50  Y\nGHIJKL    3.25  N\n");
    expect(column(proposal, 1)).toMatchObject({ type: "decimal", width: 8 });
    expect(column(proposal, 1)).not.toHaveProperty("align");
    expect(column(proposal, 2)).toMatchObject({ value: "", width: 2 });
    expect(proposal.choices.map(({ choice }) => choice)).toContainEqual(
      expect.stringContaining("on the right of 8 characters"),
    );
    expect(proposal.trial).toEqual({ reads: true, documents: 1, same: true });
  });
});

describe("a tree", () => {
  it("is one document when its list holds no list of its own, and the author can say otherwise", () => {
    const file = "<Export><Date>2030-10-15</Date><Item no='1'/><Item no='2'/></Export>";
    const whole = propose(file);
    expect(whole.format).toMatchObject({ root: "Export", records: [{ path: "Item" }] });
    expect(choiceAt(whole, "/root")).toMatchObject({
      confidence: "guess",
      otherwise: "each Item is a document: --document Export/Item",
    });
    const items = propose(file, { document: "Export/Item" });
    expect(items.format).toMatchObject({ wrapper: "Export", root: "Item", unknown: "ignore" });
    expect(items.trial).toMatchObject({ documents: 2 });
    expect(refusal(() => propose(file, { document: "Export/Line" }))).toContain(
      "has nothing at Export/Line",
    );
  });

  it("of JSON Lines may be rows, whose numbers keep their kind", () => {
    const proposal = propose(
      '{"invoice":"INV-1","qty":1.50,"paid":true,"n":1}\n{"invoice":"INV-1","qty":2,"paid":false,"n":2}\n{"invoice":"INV-2","qty":2,"paid":null,"n":1}\n',
    );
    expect(proposal.format).toMatchObject({
      layout: "lines",
      rows: { source: "rows", groupBy: ["invoice"] },
      fields: [
        { path: "invoice" },
        { path: "qty", type: "decimal" },
        { path: "paid", type: "boolean" },
        { path: "n", type: "integer" },
      ],
    });
    expect(choiceAt(proposal, "/rows")?.confidence).toBe("guess");
    expect(proposal.trial).toMatchObject({ reads: true, documents: 2 });
  });

  it("of JSON says what its texts, its large numbers and its empty lists are", () => {
    const proposal = propose(
      '{"price":"12,50","id":12345678901234567890,"ok":"true","lines":[]}\n{"price":"3","id":1,"ok":"false","lines":[]}\n',
    );
    expect(proposal.format).toMatchObject({
      decimalMark: ",",
      fields: [{ type: "decimal", numbers: "string" }, { type: "decimal" }, { path: "ok" }],
      records: [{ path: "lines", source: "lines" }],
    });
    expect((proposal.format["fields"] as object[])[2]).not.toHaveProperty("type");
    expect(proposal.trial).toMatchObject({ reads: true, documents: 2 });
  });

  it("whose value is a number here and a text there is said to have no one type", () => {
    const proposal = propose('[{"a":1},{"a":"x"}]');
    expect(choiceAt(proposal, "/fields/0")).toMatchObject({
      confidence: "guess",
      because: expect.stringContaining("a number here and a string there"),
    });
    expect(proposal.trial).toMatchObject({ reads: false });
  });
});

describe("a sample that no draft can come from", () => {
  it.each([
    ["", "The sample is empty"],
    [" \n \n", "nothing but spaces"],
    ["a line of text\n", "looks like none of CSV, fixed width, XML and JSON"],
    ["<a><b></a>", "is not an XML file that a format reads"],
    ['<!DOCTYPE a [<!ENTITY b "c">]><a>&b;</a>', "document type declaration"],
    ["[]", "empty array"],
    ["[[1]]", "array directly inside an array"],
  ])("%j is refused", (content, message) => {
    expect(refusal(() => propose(content))).toContain(message);
  });

  it("is refused for the kind its author gives when it is not one", () => {
    expect(refusal(() => propose("abc\n", { kind: "csv" }))).toContain("No separator");
    expect(refusal(() => propose("abc\n", { kind: "json" }))).toContain("is not JSON");
    expect(refusal(() => propose("a;b\n1;2\n", { document: "x" }))).toContain(
      "for an XML or a JSON sample",
    );
    expect(refusal(() => proposeFormat("f", new Uint8Array(3 * 1024 * 1024)))).toContain(
      "larger than 2 MiB",
    );
    expect(refusal(() => proposeFormat("f", new Uint8Array([0xfe, 0xff, 0x00, 0x41])))).toContain(
      "UTF-16",
    );
  });

  it("is refused when it has more lines or columns than a sample needs, and quickly", () => {
    expect(refusal(() => propose("a\n".repeat(500_000), { kind: "fixed-width" }))).toContain(
      "more than 50000 lines",
    );
    expect(refusal(() => propose(`${"a;".repeat(5_000)}a\n`.repeat(3)))).toContain(
      "more than 1000 values on a line",
    );
    const names = Array.from({ length: 5_000 }, (_, i) => `"n${i}":1`).join(",");
    expect(refusal(() => propose(`{${names}}`))).toContain("more than 1000 names in one place");
    const elements = Array.from({ length: 5_000 }, (_, i) => `<n${i}/>`).join("");
    expect(refusal(() => propose(`<a>${elements}</a>`))).toContain("more than 1000 names");
  });

  it("gives a thousand columns of the same name a name each", () => {
    const names = new UniqueNames();
    const given = Array.from({ length: 1_000 }, () => names.take("a"));
    expect(new Set(given).size).toBe(1_000);
    expect(given.at(-1)).toBe("a_1000");
    expect(names.take("a_7")).toBe("a_7_2");
  });

  it("whatever it holds, gives a draft that loads or a reason, and never another error", () => {
    const line = fc.array(
      fc.constantFrom(
        "1",
        "12,5",
        "1.500",
        "2030-10-15",
        "31/12/30",
        "x",
        "",
        '"',
        " y ",
        "00000000",
        "é",
        "-3",
        "<a>",
        "{",
        "NULL",
      ),
      { minLength: 1, maxLength: 5 },
    );
    const text = fc
      .tuple(
        fc.array(line, { minLength: 1, maxLength: 8 }),
        fc.constantFrom(";", ",", "\t", "|", "  ", ""),
        fc.constantFrom("\n", "\r\n"),
      )
      .map(([lines, separator, end]) => lines.map((cells) => cells.join(separator) + end).join(""));
    const edited = fc
      .tuple(
        fc.constantFrom(...samples.map(([, file]) => file)),
        fc.array(fc.tuple(fc.nat(), fc.nat({ max: 255 })), { minLength: 1, maxLength: 3 }),
      )
      .map(([file, edits]) => {
        const copy = new Uint8Array(file);
        for (const [at, value] of edits) copy[at % copy.length] = value;
        return copy;
      });
    fc.assert(
      fc.property(
        fc.oneof(
          text.map((content) => bytes(content)),
          edited,
        ),
        (file) => {
          let proposal: Proposal;
          try {
            proposal = proposeFormat("f", file);
          } catch (error) {
            expect(error).toBeInstanceOf(ProposalError);
            return;
          }
          // The draft may not read a file that was damaged, and then it says why.
          if (proposal.trial.reads) {
            expect(readFiles(loadFormat(proposal.format), { f: file })).toHaveLength(
              proposal.trial.documents,
            );
          } else expect(proposal.trial.problem).not.toBe("");
        },
      ),
      { numRuns: 400 },
    );
  });
});
