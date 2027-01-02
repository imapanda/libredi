import {
  compareFiles,
  FormatError,
  loadCsvFormat,
  loadFixedWidthFormat,
  loadJsonFormat,
  loadXmlFormat,
  readCsv,
  readFixedWidth,
  renderCsv,
  renderFixedWidth,
  renderJson,
  renderXml,
} from "@libredi/erp-formats";
import { describe, expect, it } from "vitest";
import { filesOf, reading, repeat, tooFast, type Work } from "./growth.ts";

/*
 * The readers and the writers of the ERP's files, over the shapes that such a file can take.
 * Fictitious content, with characters of more than one byte.
 */

const columns = (extra: object = {}) => [
  { name: "NUMBER", documentField: "number", ...extra },
  { name: "ITEM", field: "item", ...extra },
  { name: "QUANTITY", field: "quantity", type: "decimal", ...extra },
];
const files = (extra?: object) => [
  { name: "f", records: [{ name: "line", source: "lines", columns: columns(extra) }] },
];
const csv = loadCsvFormat({ formatVersion: 1, format: "csv", files: files() });
const fixed = loadFixedWidthFormat({
  formatVersion: 1,
  format: "fixed-width",
  files: files({ width: 12 }),
});
const xml = loadXmlFormat({ formatVersion: 1, format: "xml", root: "Order", wrapper: "Orders" });
const json = loadJsonFormat({ formatVersion: 1, format: "json", layout: "array" });

/** A file that the format refuses is answered by an error of its own. */
const refused =
  (read: (bytes: Uint8Array) => unknown) =>
  (bytes: Uint8Array): unknown => {
    try {
      return read(bytes);
    } catch (error) {
      if (error instanceof FormatError) return error;
      throw error;
    }
  };

const CSV: Readonly<Record<string, (size: number) => string>> = {
  "many documents": (n) => repeat(n, (i) => `é${i},A,1.50\r\n`),
  "many lines in a document": (n) => repeat(n, (i) => `é,A${i},1.50\r\n`),
  "many quoted lines": (n) => repeat(n, (i) => `"é","A${i}","1.50"\r\n`),
  "many values in a line": (n) => `${",".repeat(n * 10)}\r\n`,
  "a value full of quotes": (n) => `é,"${'""'.repeat(n * 5)}",1.50\r\n`,
  "a value of many lines": (n) => `é,"${"é\n".repeat(n * 5)}",1.50\r\n`,
  "a long value": (n) => `é,${"a".repeat(n * 10)},1.50\r\n`,
  "a long number": (n) => `é,A,${"1".repeat(n * 10)}\r\n`,
  "a quote that is never closed": (n) => `é,"${"a\n".repeat(n * 5)}`,
};
const padded = (text: string) => text.padEnd(12);
const FIXED: Readonly<Record<string, (size: number) => string>> = {
  "many documents": (n) =>
    repeat(n, (i) => `${padded(`é${i}`)}${padded("A")}${"1.50".padStart(12)}\r\n`),
  "many lines in a document": (n) =>
    repeat(n, (i) => `${padded("é")}${padded(`A${i}`)}${"1.50".padStart(12)}\r\n`),
  "a long line": (n) => "é".repeat(n * 10),
  "empty lines": (n) => "\r\n".repeat(n * 5),
};

/** Shapes that the reader refuses, some of them at their first line; it reads the others whole. */
const REFUSED: ReadonlySet<string> = new Set([
  "empty lines",
  "many values in a line",
  "a long line",
  "a quote that is never closed",
]);

describe("reading an ERP file takes a time in proportion to it, with", () => {
  const measured = new Set<string>();
  const inProportion = async (reader: "csv" | "fixed", shape: string, read: Work) => {
    expect(read(500)() instanceof FormatError).toBe(REFUSED.has(shape));
    expect(await tooFast({ [reader]: read }, { most: 256_000, measured })).toEqual([]);
  };

  it.each(Object.entries(CSV))(
    "%s (CSV)",
    async (shape, text) => {
      const read = refused((bytes) => readCsv(csv, { f: bytes }));
      await inProportion("csv", shape, reading(filesOf(text), read));
    },
    180_000,
  );

  it("many lines in windows-1252, whose characters are not those of their bytes (CSV)", async () => {
    const format = loadCsvFormat({
      formatVersion: 1,
      format: "csv",
      encoding: "windows-1252",
      files: files(),
    });
    await inProportion("csv", "windows-1252", (size) => {
      const text = repeat(size, (i) => `\xe9,\x80A${i},1.50\r\n`);
      const bytes = Buffer.from(text, "latin1");
      return () => readCsv(format, { f: bytes });
    });
  }, 180_000);

  it.each(Object.entries(FIXED))(
    "%s (fixed width)",
    async (shape, text) => {
      const read = refused((bytes) => readFixedWidth(fixed, { f: bytes }));
      await inProportion("fixed", shape, reading(filesOf(text), read));
    },
    180_000,
  );

  it("and both readers cost enough to be measured", () => {
    expect([...measured].toSorted()).toEqual(["csv", "fixed"]);
  });
});

interface Order {
  readonly number: string;
  readonly lines: readonly { readonly item: string; readonly quantity: string }[];
}
const line = (i: number) => ({ item: `é${i}`, quantity: "1.50" });
const DOCUMENTS: Readonly<Record<string, (size: number) => Order[]>> = {
  "many documents": (n) =>
    Array.from({ length: n }, (_, i) => ({ number: `N${i}`, lines: [line(i)] })),
  "many lines in a document": (n) => [
    { number: "N", lines: Array.from({ length: n }, (_, i) => line(i)) },
  ],
  "a long value": (n) => [{ number: "N", lines: [{ item: '"é'.repeat(n * 5), quantity: "1" }] }],
};

describe("writing an ERP file takes a time in proportion to it, with", () => {
  const measured = new Set<string>();

  it.each(Object.entries(DOCUMENTS))(
    "%s",
    async (shape, make) => {
      const writing =
        (write: (documents: readonly unknown[]) => unknown): Work =>
        (size) => {
          const documents = make(size);
          return () => write(documents);
        };
      const works = {
        csv: writing((documents) => renderCsv(csv, documents)),
        xml: writing((documents) => renderXml(xml, documents)),
        json: writing((documents) => renderJson(json, documents)),
        // A column has a width: no long value.
        ...(shape === "a long value"
          ? {}
          : { fixed: writing((documents) => renderFixedWidth(fixed, documents)) }),
      };
      // A value of ten million characters, the second look of the larger size, no longer fits in the
      // caches: its cost makes a step of 7 there, once.
      const most = shape === "a long value" ? 64_000 : 256_000;
      expect(await tooFast(works, { most, measured })).toEqual([]);
    },
    180_000,
  );

  it("and each writer cost enough to be measured", () => {
    expect([...measured].toSorted()).toEqual(["csv", "fixed", "json", "xml"]);
  });
});

describe("comparing two files takes a time in proportion to them, when", () => {
  const lines = (size: number, item: (i: number) => string) =>
    new TextEncoder().encode(repeat(size, (i) => `é,${item(i)},1.50\r\n`));
  const comparing =
    (theirs: (size: number) => Uint8Array, options = {}): Work =>
    (size) => {
      const ours = lines(size, (i) => `A${i}`);
      const other = theirs(size);
      return () => compareFiles(csv, "f", ours, other, options);
    };

  it("they are the same, differ in every line, or only in the order of the lines", async () => {
    const works = {
      same: comparing((size) => lines(size, (i) => `A${i}`)),
      different: comparing((size) => lines(size, (i) => `B${i}`)),
      reversed: comparing((size) => lines(size, (i) => `A${size - i + 1}`), {
        sortKeys: { line: ["ITEM"] },
      }),
    };
    const measured = new Set<string>();
    expect(await tooFast(works, { measured })).toEqual([]);
    expect([...measured]).toEqual(Object.keys(works));
  }, 180_000);
});
