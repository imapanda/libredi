import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { valuesOf } from "./check.ts";
import { compareFiles } from "./compare.ts";
import type { CsvFormat } from "./csv.ts";
import { FormatError, LayoutError } from "./errors.ts";
import { loadFormat, readFiles, renderFiles } from "./formats.ts";
import { proposeFormat } from "./propose/propose.ts";
import { bytes, canonicalExample, formatExample, text } from "./test-support.ts";

/*
 * Records that belong to another record, and not to the document: the lines of a pallet, the
 * batches of a line. Each follows the one it belongs to, and repeats nothing of it.
 */

const message = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof FormatError || error instanceof LayoutError) return error.message;
    throw error;
  }
  throw new Error("nothing was refused");
};

const code = (value: string) => ({ name: "RECORD", value });
/** Orders with lines, the batches of each, the places of each batch, and texts of the order. */
const records = [
  { name: "header", columns: [code("H"), { name: "NO", field: "number" }] },
  { name: "line", source: "lines", columns: [code("L"), { name: "ITEM", field: "item" }] },
  {
    name: "batch",
    parent: "line",
    source: "batches",
    columns: [code("B"), { name: "BATCH", field: "batch" }],
  },
  {
    name: "place",
    parent: "batch",
    source: "places",
    columns: [code("P"), { name: "PLACE", field: "place" }],
  },
  {
    name: "remark",
    parent: "line",
    source: "remarks",
    columns: [code("R"), { name: "TEXT", field: "text" }],
  },
  { name: "text", source: "texts", columns: [code("T"), { name: "TEXT", field: "text" }] },
];
const end = {
  name: "end",
  placement: "document-end",
  columns: [code("E"), { name: "BATCHES", count: ["batch"] }, { name: "PLACES", count: ["place"] }],
};
const csv = (all: object[] = records) =>
  loadFormat({ formatVersion: 1, format: "csv", files: [{ name: "f", records: all }] });
const read = (format: ReturnType<typeof csv>, content: string) =>
  readFiles(format, { f: bytes(content) });
const write = (format: ReturnType<typeof csv>, documents: unknown[]) =>
  text(renderFiles(format, documents, "f")[0]?.bytes ?? new Uint8Array());

const order = {
  number: "PO-1",
  lines: [
    {
      item: "A",
      batches: [
        { batch: "A1", places: [{ place: "X" }, { place: "Y" }] },
        { batch: "A2", places: [{ place: "Z" }] },
      ],
      remarks: [{ text: "fragile" }],
    },
    { item: "B" },
    { item: "C", batches: [{ batch: "C1" }] },
  ],
  texts: [{ text: "before noon" }],
};
const content =
  "H,PO-1\r\nL,A\r\nB,A1\r\nP,X\r\nP,Y\r\nB,A2\r\nP,Z\r\nR,fragile\r\nL,B\r\nL,C\r\nB,C1\r\nT,before noon\r\n";

describe("records that belong to another record", () => {
  it("are written after it, and read back into it", () => {
    expect(write(csv(), [order])).toBe(content);
    expect(read(csv(), content)).toEqual([order]);
  });

  it("are counted wherever they are", () => {
    const counted = csv([...records, end]);
    expect(write(counted, [order])).toBe(`${content}E,3,3\r\n`);
    expect(read(counted, `${content}E,3,3\r\n`)).toEqual([order]);
    expect(message(() => read(counted, `${content}E,3,2\r\n`))).toContain(
      "says 2 records of type place, and the document has 3",
    );
  });

  it("have their place in a file, which an error gives", () => {
    const wrong = { ...order, lines: [{ item: "A" }, { item: "B", batches: [{ batch: 7 }] }] };
    expect(message(() => write(csv(), [wrong]))).toContain(
      "lines[1].batches[0].batch: is a number",
    );
    const noList = { ...order, lines: [{ item: "A", batches: "A1" }] };
    expect(message(() => write(csv(), [noList]))).toContain(
      "lines[0].batches: is a string, not an array",
    );
  });

  it("must come after one that they can belong to, in the same document", () => {
    const missing =
      "line 2, character 1, byte 6, record batch: has no line record before it in its document";
    expect(message(() => read(csv(), "H,PO-1\nB,A1\n"))).toContain(
      missing.replace("byte 6", "byte 7"),
    );
    // The line of the order before is not one of this order.
    expect(message(() => read(csv(), "H,PO-1\nL,A\nH,PO-2\nB,A1\n"))).toContain("line 4, ");
    // Nor is the batch of the line before one of this line.
    expect(message(() => read(csv(), "H,PO-1\nL,A\nB,A1\nL,B\nP,X\n"))).toContain(
      "line 5, character 1, byte 20, record place: has no batch record before it",
    );
  });

  it("are the lines of a document whose first record repeats its number", () => {
    const format = csv([
      {
        name: "pallet",
        source: "pallets",
        columns: [
          code("P"),
          { name: "NO", documentField: "number" },
          { name: "SSCC", field: "sscc" },
        ],
      },
      {
        name: "content",
        parent: "pallet",
        source: "contents",
        columns: [
          code("C"),
          { name: "NO", documentField: "number" },
          { name: "ITEM", field: "item" },
        ],
      },
    ]);
    const file = "P,D1,1\r\nC,D1,A\r\nP,D1,2\r\nC,D1,B\r\nP,D2,3\r\n";
    const documents = [
      {
        number: "D1",
        pallets: [
          { sscc: "1", contents: [{ item: "A" }] },
          { sscc: "2", contents: [{ item: "B" }] },
        ],
      },
      { number: "D2", pallets: [{ sscc: "3" }] },
    ];
    expect(read(format, file)).toEqual(documents);
    expect(write(format, documents)).toBe(file);
  });

  it("say the document of what they belong to, or are refused", () => {
    const format = csv([
      {
        name: "line",
        source: "lines",
        columns: [code("L"), { name: "ORDER", field: "order", groupBy: true }],
      },
      {
        name: "batch",
        parent: "line",
        source: "batches",
        columns: [
          code("B"),
          { name: "NO", documentField: "number" },
          { name: "BATCH", field: "batch" },
        ],
      },
    ]);
    expect(read(format, "L,A\nB,1,x\nB,1,y\nL,A\nB,1,z\n")).toEqual([
      {
        number: "1",
        lines: [
          { order: "A", batches: [{ batch: "x" }, { batch: "y" }] },
          { order: "A", batches: [{ batch: "z" }] },
        ],
      },
    ]);
    // Nothing of the second line says that it starts another document.
    expect(message(() => read(format, "L,A\nB,1,x\nL,A\nB,2,y\n"))).toContain(
      'record batch: number is "2", but the document it belongs to has "1"',
    );
  });

  it("are in one of several files, with what they belong to", () => {
    const format = loadFormat({
      formatVersion: 1,
      format: "csv",
      files: [
        { name: "heads", records: [{ name: "head", columns: [{ name: "NO", field: "number" }] }] },
        {
          name: "lines",
          records: [
            {
              name: "line",
              source: "lines",
              columns: [
                code("L"),
                { name: "NO", documentField: "number" },
                { name: "ITEM", field: "item" },
              ],
            },
            {
              name: "batch",
              parent: "line",
              source: "batches",
              columns: [
                code("B"),
                { name: "NO", documentField: "number" },
                { name: "BATCH", field: "batch" },
              ],
            },
          ],
        },
      ],
    });
    const documents = [
      { number: "1", lines: [{ item: "A", batches: [{ batch: "x" }] }, { item: "B" }] },
      { number: "2", lines: [{ item: "C" }] },
    ];
    const files = Object.fromEntries(
      renderFiles(format, documents, "").map((file) => [file.name, file.bytes]),
    );
    expect(text(files["lines"] as Uint8Array)).toBe("L,1,A\r\nB,1,x\r\nL,1,B\r\nL,2,C\r\n");
    expect(readFiles(format, files)).toEqual(documents);
  });

  it("are in fixed width too", () => {
    const wide = records.map((record) => ({
      ...record,
      columns: record.columns.map((column) => ({
        ...column,
        width: column.name === "RECORD" ? 1 : 12,
      })),
    }));
    const format = loadFormat({
      formatVersion: 1,
      format: "fixed-width",
      files: [{ name: "f", records: wide }],
    });
    const [file] = renderFiles(format, [order], "f");
    expect(text(file?.bytes as Uint8Array).split("\r\n")[3]).toBe("PX           ");
    expect(readFiles(format, { f: file?.bytes as Uint8Array })).toEqual([order]);
  });

  it("give back any document", () => {
    const word = fc.stringMatching(/^[A-Za-z0-9]{1,6}$/);
    const list = <T>(item: fc.Arbitrary<T>) => fc.array(item, { minLength: 1, maxLength: 3 });
    const batch = fc.record(
      { batch: word, places: list(fc.record({ place: word })) },
      { requiredKeys: ["batch"] },
    );
    const line = fc.record(
      { item: word, batches: list(batch), remarks: list(fc.record({ text: word })) },
      { requiredKeys: ["item"] },
    );
    const document = fc.record(
      { number: word, lines: list(line), texts: list(fc.record({ text: word })) },
      { requiredKeys: ["number"] },
    );
    const counted = csv([...records, end]);
    fc.assert(
      fc.property(fc.array(document, { maxLength: 4 }), (documents) => {
        expect(read(counted, write(counted, documents))).toEqual(documents);
      }),
      { numRuns: 500 },
    );
  });

  it("describe the packages of a canonical despatch advice", () => {
    const format = loadFormat(formatExample("despatch-packages.csv.yaml"));
    const [file] = renderFiles(format, [canonicalExample("despatch-advice")], "");
    const written = text(file?.bytes as Uint8Array);
    expect(written.split("\r\n")).toEqual([
      "H;DES-0001;20/10/2030;9520000000011",
      "L;1;9520000010010;60",
      "L;2;9520000010027;30",
      "P;395200000000000012",
      "K;395200000000000029",
      "C;1;60;LOT-0001",
      "K;395200000000000036",
      "C;2;30;LOT-0002",
      "E;2",
      "",
    ]);
    const [document] = readFiles(format, { "despatches.csv": file?.bytes as Uint8Array });
    expect(document?.["packages"]).toEqual([
      {
        sscc: "395200000000000012",
        packages: [
          {
            sscc: "395200000000000029",
            contents: [{ lineNumber: 1, quantity: { value: "60" }, batchNumber: "LOT-0001" }],
          },
          {
            sscc: "395200000000000036",
            contents: [{ lineNumber: 2, quantity: { value: "30" }, batchNumber: "LOT-0002" }],
          },
        ],
      },
    ]);
  });
});

describe("the description of a record that belongs to another", () => {
  const problems = (...changed: object[]) =>
    message(() => csv([...records.slice(0, 2), ...changed]));
  const batch = records[2] as object;

  it.each([
    [
      { ...batch, parent: "header" },
      "header must be an earlier record type of the same file, with a source",
    ],
    [{ ...batch, parent: "nothing" }, "nothing must be an earlier record type"],
    [{ ...batch, parent: "batch" }, "batch must be an earlier record type"],
    [{ name: "x", parent: "line", columns: [code("X")] }, "is for a record type with a source"],
    [
      { ...batch, columns: [code("B"), { name: "A", field: "a", groupBy: true }] },
      "a record with a parent starts none",
    ],
    [
      { ...batch, columns: [code("B"), { name: "N", count: ["line"] }] },
      "applies to a record type without source only",
    ],
  ])("is refused for %j", (record, problem) => {
    expect(problems(record)).toContain(problem);
  });

  it("is refused when a list is there twice, or where a value is, in the same item only", () => {
    expect(problems(batch, { ...batch, name: "other", columns: [code("O")] })).toContain(
      "batches is already the source of record type batch",
    );
    const line = { ...records[1], columns: [code("L"), { name: "ITEM", field: "batches.first" }] };
    expect(message(() => csv([records[0] as object, line, batch]))).toContain(
      "batches.first overlaps the source batches of batch",
    );
    // A list of the same name in the document, or in another record, is another list.
    expect(() =>
      csv([...records, { name: "all", source: "batches", columns: [code("A")] }]),
    ).not.toThrow();
  });

  it("says where each value is, through every list", () => {
    expect(valuesOf(csv())?.map(({ sources, field }) => [...sources, field].join("/"))).toEqual([
      "number",
      "lines/item",
      "lines/batches/batch",
      "lines/batches/places/place",
      "lines/remarks/text",
      "texts/text",
    ]);
  });
});

describe("a draft from a sample with records that belong to others", () => {
  const propose = (content: string) => proposeFormat("f", bytes(content));
  const kinds = (content: string) =>
    (propose(content).format["files"] as { records: Record<string, unknown>[] }[])[0]?.records.map(
      ({ name, parent }) => (parent === undefined ? name : `${parent}/${name}`),
    );

  it("finds the one that comes again after them", () => {
    const sample = "H;1;x\nP;395;a;b\nL;1\nL;2\nP;396;a;b\nL;1\nH;2;y\nP;397;a;b\nL;1\n";
    expect(kinds(sample)).toEqual(["h", "p", "p/l"]);
    const proposal = propose(sample);
    expect(proposal.trial).toEqual({ reads: true, documents: 2, same: true });
    expect(proposal.choices).toContainEqual(
      expect.objectContaining({
        at: "/files/0/records/2/parent",
        confidence: "likely",
        choice: 'each "L" belongs to the "P" before it',
      }),
    );
  });

  it("finds them two levels down, and two kinds in one", () => {
    expect(
      kinds(
        "H;1;x\nP;1;a;b\nK;1\nC;1;2;3;4\nK;2\nC;1;2;3;4\nP;2;a;b\nK;3\nC;1;2;3;4\nH;2;y\nP;3;a;b\nK;4\nC;1;2;3;4\n",
      ),
    ).toEqual(["h", "p", "p/k", "k/c"]);
    expect(
      kinds("H;1;x\nL;1;a;b\nB;1\nA;1;2;3;4\nL;2;a;b\nA;1;2;3;4\nL;3;a;b\nB;1\nH;2;x\nL;1;a;b\n"),
    ).toEqual(["h", "l", "l/b", "l/a"]);
  });

  it("asks when no document has two of what they may belong to", () => {
    const choices = (content: string) =>
      propose(content).choices.filter(({ at }) => /^\/files\/0\/records\/\d+$/.test(at));
    const one = "H;1;x\nL;1;a;b\nT;text\nH;2;y\nL;1;a;b\nT;text\nT;more\n";
    expect(choices(one)[2]).toMatchObject({
      confidence: "guess",
      because: 'it comes after a "L", and no document of the sample has two: it may belong to it',
      otherwise: expect.stringContaining('parent: the record type of "L"'),
    });
    // Taxes after all the lines, in every document: they belong to the document.
    const several = `${one}H;3;z\nL;1;a;b\nL;2;a;b\nT;text\n`;
    expect(choices(several)[2]).toMatchObject({ confidence: "likely" });
    // And so do texts that also come before any line.
    const before = `${one}H;3;z\nT;text\nL;1;a;b\n`;
    expect(choices(before)[2]?.otherwise).toBeUndefined();
    // A line is not asked about the batches that belong to it.
    const nested = "H;1;x\nL;1;a;b\nB;1\nL;2;a;b\nB;1\nH;2;x\nL;1;a;b\nB;1\n";
    expect(kinds(nested)).toEqual(["h", "l", "l/b"]);
    expect(choices(nested).map(({ confidence }) => confidence)).toEqual(["likely", "sure"]);
  });
});

describe("a comparison of records that belong to others", () => {
  const compare = (ours: string, theirs: string, sortKeys: Record<string, string[]>) =>
    compareFiles(csv() as CsvFormat, "f", bytes(ours), bytes(theirs), { sortKeys }).result;

  it("sorts each with what belongs to it", () => {
    const sortKeys = { line: ["ITEM"], batch: ["BATCH"] };
    const ours = "H,1\nL,2\nB,y\nB,x\nP,1\nL,1\nB,z\n";
    expect(compare(ours, "H,1\nL,1\nB,z\nL,2\nB,x\nP,1\nB,y\n", sortKeys)).toBe("identical");
    // The batch is under another line, and the place under another batch.
    expect(compare("H,1\nL,2\nL,1\nB,x\n", "H,1\nL,1\nL,2\nB,x\n", sortKeys)).toBe("different");
    expect(compare(ours, "H,1\nL,1\nB,z\nL,2\nB,x\nB,y\nP,1\n", sortKeys)).toBe("different");
    expect(compare(ours, "H,1\nL,1\nB,z\nL,2\nB,x\nP,1\nB,y\n", {})).toBe("different");
  });
});
