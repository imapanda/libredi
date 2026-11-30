import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { loadCsvFormat, readCsv, renderCsv } from "./csv.ts";
import { FormatError } from "./errors.ts";
import { loadFixedWidthFormat, readFixedWidth, renderFixedWidth } from "./fixed-width.ts";
import { canonicalExample, formatExample, formatExamples } from "./test-support.ts";

/** Files of each record-based example, written from fictitious documents, then damaged at random. */
const subjects = formatExamples.flatMap((name) => {
  const config = formatExample(name) as { format: string };
  const order = canonicalExample("order");
  const rows = {
    rows: [
      { order_number: "PO-1", line: "1", quantity: "12", unit_price: "1.00" },
      { order_number: "PO-1", line: "2", quantity: "3.5" },
    ],
  };
  const documents = name.includes("order-lines")
    ? [rows]
    : [order, { ...order, documentNumber: "PO-2" }];
  if (config.format === "csv") {
    const format = loadCsvFormat(config);
    return [
      {
        name,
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
    "%s: read the file or refuse it with a positioned FormatError, never anything else",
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
        }),
        { numRuns: 400 },
      );
    },
  );
});
