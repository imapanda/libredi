import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { interchangeData, parseInterchanges, validate } from "../src/index.ts";
import { readSample, samples } from "../src/testing/corpus.ts";
import { type Fault, type Generated, generated } from "./generated.ts";
import {
  builtInterchanges,
  compareFile,
  type KnownDifference,
  librediFindings,
  normalSegments,
  staediFindings,
} from "./oracle.ts";

const seen = (overrides: Partial<Parameters<typeof staediFindings>[0]> = {}) => ({
  file: "x.edi",
  segments: [],
  errors: [],
  fatal: null,
  ...overrides,
});

describe("the interchanges written at random", () => {
  const some = Array.from({ length: 500 }, (_, i) => generated(i + 1));

  it("are read by the engine as they were written, with the fault they were given and no other", () => {
    const codes: Record<Fault, string> = {
      "count of UNT": "UNT_COUNT_MISMATCH",
      "reference of UNT": "UNT_REFERENCE_MISMATCH",
      "no UNT": "MISSING_ENVELOPE_SEGMENT",
      "count of UNE": "UNE_COUNT_MISMATCH",
      "reference of UNE": "UNE_REFERENCE_MISMATCH",
      "no UNE": "MISSING_ENVELOPE_SEGMENT",
      "count of UNZ": "UNZ_COUNT_MISMATCH",
      "reference of UNZ": "UNZ_REFERENCE_MISMATCH",
      "no UNZ": "MISSING_ENVELOPE_SEGMENT",
    };
    for (const { name, bytes, segments, fault } of some) {
      const issues = validate(bytes).issues.map((issue) => issue.code);
      expect(issues, name).toEqual(fault === null ? [] : [codes[fault]]);
      const read = parseInterchanges(bytes).interchanges.flatMap((one) =>
        normalSegments(interchangeData(one).segments),
      );
      expect(read, name).toEqual(normalSegments(segments));
    }
    // Every fault is there, and files without one.
    expect(new Set(some.map(({ fault }) => fault)).size).toBe(Object.keys(codes).length + 1);
  });

  it("are the same for the same seed, and compared by their verdict", () => {
    expect(generated(7)).toEqual(generated(7));
    const { bytes } = some.find(({ fault }) => fault === "no UNT") as Generated;
    const file = "/work/generated/generated-1.edi";
    const refused = [{ code: "MANDATORY_SEGMENT_MISSING", tag: "UNZ" }];
    expect(compareFile(seen({ file, errors: refused }), bytes).differences).toEqual([]);
    expect(compareFile(seen({ file }), bytes).differences).toEqual([
      expect.stringMatching(/^libredi-only: MISSING_ENVELOPE_SEGMENT@/),
    ]);
  });
});

describe("the StAEDI oracle's comparison", () => {
  it("names StAEDI's errors and exceptions as findings", () => {
    expect(
      staediFindings(
        seen({
          errors: [
            { code: "CONTROL_COUNT_DOES_NOT_MATCH_ACTUAL_COUNT", tag: "UNT" },
            { code: "CONTROL_REFERENCE_MISMATCH", tag: "UNZ" },
            { code: "INVALID_CODE_VALUE", tag: "UNB" },
            { code: "DATA_ELEMENT_TOO_SHORT", tag: "UNB" },
          ],
        }),
      ),
    ).toEqual(new Set(["count@UNT", "reference@UNZ", "value@UNB"]));
    const fatal = (text: string) => [...staediFindings(seen({ fatal: text }))];
    expect(fatal("EDIException: EDIE005 - Unexpected end of stream in segment NAD")).toEqual([
      "end-of-file",
    ]);
    expect(fatal("EDIStreamException: Error parsing input in segment FTX at position 6")).toEqual([
      "character@FTX",
    ]);
    expect(fatal("EDIException: EDIE003 - Invalid processing state at offset 14")).toEqual([
      "unreadable",
    ]);
  });

  it("names Libredi's errors in the same words, and finds none in a valid sample", () => {
    expect(librediFindings(readSample("invalid", "unt-count-mismatch"))).toEqual(
      new Set(["count@UNT"]),
    );
    expect(librediFindings(readSample("invalid", "unz-reference-mismatch"))).toEqual(
      new Set(["reference@UNZ"]),
    );
    expect(librediFindings(readSample("invalid", "unexpected-end-of-file"))).toEqual(
      new Set(["end-of-file"]),
    );
    for (const name of samples("valid"))
      expect(librediFindings(readSample("valid", name)), name).toEqual(new Set());
  });

  it("does not count empty components and elements at the end, as EDIFACT does not", () => {
    expect(
      normalSegments([{ tag: "NAD", elements: ["BY", ["952", "", "9", ""], "", [], [""]] }]),
    ).toEqual([JSON.stringify(["NAD", ["BY"], ["952", "", "9"]])]);
    expect(
      normalSegments([{ tag: "FTX", elements: [{ repetitions: [["a", ""], ["b"]] }] }]),
    ).toEqual([JSON.stringify(["FTX", { repetitions: [["a"], ["b"]] }])]);
  });

  it("finds the segments of a file different when one value differs", () => {
    const bytes = readSample("valid", "orders-d96a-s3-unoa-minimal");
    const expected = JSON.parse(
      readFileSync(
        new URL(
          "../../../samples/edifact/valid/orders-d96a-s3-unoa-minimal.expected.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { segments: { tag: string; elements: unknown[] }[] };
    expect(compareFile(seen({ segments: expected.segments }), bytes).differences).toEqual([]);
    const changed = expected.segments.map((segment, i) =>
      i === 2 ? { ...segment, elements: [["999"]] } : segment,
    );
    const quiet = console.error;
    console.error = () => {};
    try {
      expect(compareFile(seen({ segments: changed }), bytes).differences).toEqual(["segments"]);
    } finally {
      console.error = quiet;
    }
  });

  it("builds an interchange back from every valid sample that is not a CONTRL", () => {
    const built = builtInterchanges();
    expect([...built.keys()]).toEqual(
      samples("valid").filter((name) => !name.startsWith("contrl")),
    );
    for (const [name, bytes] of built) expect(librediFindings(bytes), name).toEqual(new Set());
  });

  it("gives a reason for every known difference, and lists none twice", () => {
    const known = JSON.parse(
      readFileSync(new URL("known-differences.json", import.meta.url), "utf8"),
    ) as KnownDifference[];
    for (const entry of known) {
      expect(entry.reason.length, JSON.stringify(entry)).toBeGreaterThan(40);
      expect(entry.difference).toMatch(/^(staedi-only|libredi-only): \S+$|^segments$/);
    }
    const keys = known.map((entry) => `${entry.file} ${entry.difference}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
