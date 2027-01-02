import { describe, expect, it } from "vitest";
import {
  ISSUE_CODES,
  readInterchanges,
  readSegments,
  readTransactionSets,
  serializeData,
  validate,
  X12ReadErrorCode,
} from "./index.ts";
import { bytesOf, thrown } from "./testing/helpers.ts";
import {
  type ExpectedInvalid,
  type ExpectedValid,
  expectedOf,
  readSample,
  samples,
} from "./testing/samples.ts";

describe("valid samples", () => {
  it.each(samples("valid"))("%s is read as its expected result says", (name) => {
    const expected = expectedOf<ExpectedValid>("valid", name);
    const { encoding } = expected;
    const read = [...readSegments(readSample("valid", name), { encoding })];
    const interchanges = expected.interchanges.map(({ delimiters }, index) => ({
      delimiters,
      segments: read
        .filter((segment) => segment.interchange.index === index)
        .map((segment) => [
          segment.tag,
          ...segment.elements.map((element) =>
            element.repetitions.map((components) => components.map((part) => part.text())),
          ),
        ]),
    }));
    expect(interchanges).toEqual(expected.interchanges);
    for (const segment of read) {
      const { delimiters } = segment.interchange;
      const written = expected.interchanges[segment.interchange.index]?.delimiters;
      expect({
        element: String.fromCharCode(delimiters.element),
        component: String.fromCharCode(delimiters.component),
        repetition:
          delimiters.repetition === null ? null : String.fromCharCode(delimiters.repetition),
        terminator: String.fromCharCode(delimiters.terminator),
      }).toEqual(written);
    }
  });

  it.each(samples("valid"))("%s has nothing wrong", (name) => {
    const { encoding } = expectedOf<ExpectedValid>("valid", name);
    const report = validate(readSample("valid", name), { encoding });
    expect(report.issues).toEqual([]);
    expect(report).toMatchObject({ valid: true, complete: true, issueCount: 0 });
  });

  it.each(samples("valid"))("%s is written back byte for byte", (name) => {
    const { encoding } = expectedOf<ExpectedValid>("valid", name);
    const bytes = readSample("valid", name);
    for (const values of ["text", "bytes"] as const) {
      const parts = readInterchanges(bytes, { encoding, values }).map((data) =>
        serializeData(data),
      );
      expect(Buffer.concat(parts)).toEqual(Buffer.from(bytes));
    }
  });

  it.each(samples("valid"))("%s, cut anywhere, ends too early or between segments", (name) => {
    const { encoding } = expectedOf<ExpectedValid>("valid", name);
    const bytes = readSample("valid", name);
    const ends = new Set([...readSegments(bytes, { encoding })].map((segment) => segment.end));
    for (let length = 1; length < bytes.length; length++) {
      const cut = bytes.subarray(0, length);
      const report = validate(cut, { encoding });
      const between = report.complete;
      if (between) {
        // Nothing but line breaks since the last segment.
        const last = Math.max(...[...ends].filter((end) => end <= length));
        expect(cut.subarray(last).every((byte) => byte === 0x0a || byte === 0x0d)).toBe(true);
      } else {
        expect(report.issues.map((issue) => issue.code)).toEqual(["UNEXPECTED_END_OF_FILE"]);
        expect(report.issues[0]?.offset).toBe(length);
      }
    }
  });
});

describe("invalid samples", () => {
  it.each(samples("invalid"))("%s gives its expected issue and no other", (name) => {
    const expected = expectedOf<ExpectedInvalid>("invalid", name);
    const report = validate(readSample("invalid", name));
    expect(
      report.issues.map(({ code, severity, layer, position, expected, found }) => ({
        code,
        severity,
        layer,
        position: {
          segment: position.segment,
          tag: position.tag,
          element: position.element,
          component: position.component,
        },
        expected,
        found,
      })),
    ).toEqual(expected.expectedErrors);
    expect(report.complete).toBe(expected.complete);
    expect(report.valid).toBe(expected.expectedErrors.every((one) => one.severity === "warning"));
  });

  it("has a sample for every code that needs no schema, but the one of a segment that is too long", () => {
    const covered = new Set(
      samples("invalid").flatMap((name) =>
        expectedOf<ExpectedInvalid>("invalid", name).expectedErrors.map((one) => one.code),
      ),
    );
    const withoutSchema = ISSUE_CODES.slice(0, ISSUE_CODES.indexOf("WRONG_GROUP"));
    expect(withoutSchema.filter((code) => !covered.has(code))).toEqual(["SEGMENT_TOO_LARGE"]);
    expect([...covered].filter((code) => !withoutSchema.includes(code)).sort()).toEqual([
      "INVALID_DATA_TYPE",
      "MISSING_MANDATORY_ELEMENT",
    ]);
  });
});

it("gives the transaction sets before the place where a file is cut", () => {
  const bytes = readSample("valid", "several-groups");
  const sets = [...readTransactionSets(bytes)];
  expect(sets.map((set) => [set.gs?.text(6), set.st.text(2), set.segmentCount])).toEqual([
    ["1", "0001", 7],
    ["1", "0002", 7],
    ["2", "0001", 7],
  ]);
  const cut = bytes.subarray(0, (sets[2]?.end as number) - 3);
  const seen: (string | undefined)[] = [];
  const error = thrown(() => {
    for (const set of readTransactionSets(cut)) {
      seen.push(set.st.text(2));
    }
  });
  expect(seen).toEqual(["0001", "0002"]);
  expect(error.code).toBe(X12ReadErrorCode.UnexpectedEndOfFile);
});

it("does not take an EDIFACT file for X12", () => {
  const report = validate(bytesOf("UNB+UNOC:3+1+2+301015:0830+1'UNZ+0+1'"));
  expect(report.issues.map((issue) => issue.code)).toEqual(["MISSING_ISA"]);
  expect(report.complete).toBe(false);
});
