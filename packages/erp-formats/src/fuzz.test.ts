import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compareFiles } from "./compare.ts";
import { loadCsvFormat, readCsv, renderCsv } from "./csv.ts";
import { FormatError } from "./errors.ts";
import { loadFixedWidthFormat, readFixedWidth, renderFixedWidth } from "./fixed-width.ts";
import { canonicalExample, formatExample, formatExamples } from "./test-support.ts";

interface Subject {
  readonly name: string;
  readonly format: Parameters<typeof compareFiles>[0];
  readonly files: readonly { readonly name: string; readonly bytes: Uint8Array }[];
  readonly read: (files: Record<string, Uint8Array>) => unknown;
}

/** Files of each record-based example, written from fictitious documents, then damaged at random. */
const subjects = formatExamples.flatMap((name): Subject[] => {
  const config = formatExample(name) as { format: string };
  const order = canonicalExample("order");
  const rows = {
    rows: [
      { order_number: "PO-1", line: "1", quantity: "12", unit_price: "1.00" },
      { order_number: "PO-1", line: "2", quantity: "3.5" },
    ],
  };
  const despatch = canonicalExample("despatch-advice");
  const documents = name.includes("order-lines")
    ? [rows]
    : name.includes("despatch")
      ? [despatch, { ...despatch, documentNumber: "DES-2" }]
      : [order, { ...order, documentNumber: "PO-2" }];
  if (config.format === "csv") {
    const format = loadCsvFormat(config);
    return [
      {
        name,
        format,
        files: renderCsv(format, documents),
        read: (f: Record<string, Uint8Array>) => readCsv(format, f),
      },
    ];
  }
  if (config.format === "fixed-width") {
    const format = loadFixedWidthFormat(config);
    return [
      {
        name,
        format,
        files: renderFixedWidth(format, documents),
        read: (f: Record<string, Uint8Array>) => readFixedWidth(format, f),
      },
    ];
  }
  return [];
});

const edits = fc.array(
  fc.tuple(fc.nat(), fc.integer({ min: 0, max: 255 }), fc.constantFrom("set", "insert", "delete")),
  { minLength: 1, maxLength: 4 },
);

describe("the readers, given damaged files", () => {
  it.each(subjects.map((subject) => [subject.name, subject] as const))(
    "%s: read the file or refuse it with a positioned FormatError, and compare it, never anything else",
    (_name, subject) => {
      fc.assert(
        fc.property(fc.nat({ max: subject.files.length - 1 }), edits, (which, changes) => {
          const files = Object.fromEntries(subject.files.map((file) => [file.name, file.bytes]));
          const target = subject.files[which] as { name: string; bytes: Uint8Array };
          const bytes = [...target.bytes];
          for (const [at, value, kind] of changes) {
            const i = bytes.length === 0 ? 0 : at % bytes.length;
            if (kind === "set") bytes[i] = value;
            else if (kind === "insert") bytes.splice(i, 0, value);
            else bytes.splice(i, 1);
          }
          files[target.name] = new Uint8Array(bytes);
          try {
            subject.read(files);
          } catch (error) {
            expect(error).toBeInstanceOf(FormatError);
            expect((error as FormatError).position.file).toBeDefined();
          }
          // libredi compare reads both files record by record: a damaged file is a difference
          // to report, never an exception, and the original against itself is identical.
          const damaged = files[target.name] as Uint8Array;
          const comparison = compareFiles(subject.format, target.name, target.bytes, damaged);
          if (comparison.result === "unreadable") {
            expect(comparison.side).toBe("theirs");
            expect(comparison.position.file).toBe(target.name);
          }
          const same = compareFiles(subject.format, target.name, target.bytes, target.bytes);
          expect(same.result).toBe("identical");
        }),
        { numRuns: 400 },
      );
    },
  );
});
