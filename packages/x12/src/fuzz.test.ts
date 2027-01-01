import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  readInterchanges,
  readSegments,
  readTransactionSets,
  serialize,
  serializeData,
  type ValidationReport,
  validate,
  X12ReadError,
  X12WriteError,
} from "./index.ts";
import { bytesOf, isa } from "./testing/helpers.ts";
import { readSample, samples } from "./testing/samples.ts";

/*
 * Fuzzing: the whole engine on files that are nearly right (the samples, cut, bent, joined and edited)
 * and on bytes that are not. Each property is a promise that holds for every input.
 *
 * The runs are seeded, so a failure is the same on every machine: fast-check prints the seed and the
 * counterexample, and `LIBREDI_FUZZ_SEED=<seed> LIBREDI_FUZZ_RUNS=<n>` runs it again. The default is a
 * few hundred runs of each property, as part of the tests; the CI has a job that runs tens of
 * thousands (docs/performance.md).
 */

const RUNS = whole("LIBREDI_FUZZ_RUNS", 300, 1);
const SEED = whole("LIBREDI_FUZZ_SEED", 20261029, 0);
/** A property that runs tens of thousands of times needs more than the usual 15 seconds. */
const TIMEOUT = Math.min(Math.max(15_000, RUNS * 60), 10 * 60_000);

function whole(name: string, fallback: number, least: number): number {
  const value = process.env[name];
  if (value === undefined || value === "") {
    return fallback;
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < least) {
    throw new Error(`${name} must be a whole number of at least ${least}, not "${value}"`);
  }
  return number;
}

// --- Inputs ------------------------------------------------------------------------------

const SAMPLES = (["valid", "invalid"] as const).flatMap((directory) =>
  samples(directory).map((name) => readSample(directory, name)),
);

const PIECES = [
  ..."*~^:\n|>'! ",
  "\r\n",
  "\x1c\x1d\x1e\x1f",
  "ISA",
  "GS*",
  "ST*",
  "SE*",
  "GE*",
  "IEA*",
  "TA1*",
  "~ST*Q50*0001~",
  "~SE*2*0001~",
  `${isa()}~`,
  `${isa({ element: "|", repetition: "Q", component: ">" })}\n`,
  "é",
  "\0",
];

/** Takes `remove` bytes out at `at`, and puts others there. */
type Edit = { readonly at: number; readonly remove: number; readonly put: Uint8Array };

const edit: fc.Arbitrary<Edit> = fc.record({
  at: fc.nat(),
  remove: fc.oneof(
    { weight: 3, arbitrary: fc.constant(0) },
    { weight: 2, arbitrary: fc.constant(1) },
    { weight: 1, arbitrary: fc.nat({ max: 60 }) },
    { weight: 1, arbitrary: fc.constant(Number.MAX_SAFE_INTEGER) },
  ),
  put: fc.oneof(
    { weight: 2, arbitrary: fc.constant(new Uint8Array()) },
    { weight: 2, arbitrary: fc.uint8Array({ minLength: 1, maxLength: 3 }) },
    { weight: 4, arbitrary: fc.constantFrom(...PIECES).map((text) => bytesOf(text)) },
  ),
});

const nearlyRight: fc.Arbitrary<Uint8Array> = fc
  .record({
    files: fc.array(fc.constantFrom(...SAMPLES), { minLength: 1, maxLength: 2 }),
    edits: fc.array(edit, { maxLength: 5 }),
  })
  .map(({ files, edits }) => {
    let bytes = new Uint8Array(Buffer.concat(files));
    for (const { at, remove, put } of edits) {
      const start = at % (bytes.length + 1);
      bytes = new Uint8Array(
        Buffer.concat([bytes.subarray(0, start), put, bytes.subarray(start + remove)]),
      );
    }
    return bytes;
  });

const noise: fc.Arbitrary<Uint8Array> = fc.oneof(
  fc.uint8Array({ maxLength: 300 }),
  fc.array(fc.constantFrom(...PIECES), { maxLength: 30 }).map((parts) => bytesOf(parts.join(""))),
);

const anything = fc.oneof({ weight: 5, arbitrary: nearlyRight }, { weight: 1, arbitrary: noise });
const encoding = fc.constantFrom("utf-8" as const, "iso-8859-1" as const);

/** What a loop over a stream gives, and the error that ended it; any other error is a bug. */
function drain<T>(stream: Iterable<T>): { items: T[]; error: X12ReadError | null } {
  const items: T[] = [];
  try {
    for (const item of stream) {
      items.push(item);
    }
  } catch (error) {
    if (error instanceof X12ReadError) {
      return { items, error };
    }
    throw error;
  }
  return { items, error: null };
}

const property = <T extends [unknown, ...unknown[]]>(
  name: string,
  arbitraries: { [K in keyof T]: fc.Arbitrary<T[K]> },
  check: (...values: T) => void,
): void =>
  it(
    name,
    () => {
      fc.assert(fc.property(...arbitraries, check), { numRuns: RUNS, seed: SEED });
    },
    TIMEOUT,
  );

// --- Properties --------------------------------------------------------------------------

describe(`fuzzing: ${RUNS} runs of each property, seed ${SEED}`, () => {
  property(
    "the reader gives segments in order, inside the file, or its own error",
    [anything],
    (bytes: Uint8Array) => {
      const { items, error } = drain(readSegments(bytes));
      let end = 0;
      let number = 0;
      for (const segment of items) {
        expect(segment.start).toBeGreaterThanOrEqual(end);
        expect(segment.end).toBeGreaterThan(segment.start + 2);
        number = segment.tag === "ISA" ? 1 : number + 1;
        expect(segment.number).toBe(number);
        expect(segment.tag).toMatch(/^[A-Z][A-Z0-9]{1,2}$/);
        expect(segment.elements).toHaveLength(segment.elementCount);
        for (const element of segment.elements) {
          expect(element.repetitions[0]?.length).toBe(element.components.length);
        }
        end = segment.end;
      }
      expect(end).toBeLessThanOrEqual(bytes.length);
      if (error !== null) {
        expect(error.offset).toBeGreaterThanOrEqual(end);
        expect(error.offset).toBeLessThanOrEqual(bytes.length);
      }
    },
  );

  property(
    "segments and transaction sets stop on the same bytes",
    [anything],
    (bytes: Uint8Array) => {
      const segments = drain(readSegments(bytes));
      const sets = drain(readTransactionSets(bytes));
      expect([sets.error?.code, sets.error?.offset]).toEqual([
        segments.error?.code,
        segments.error?.offset,
      ]);
      const opened = segments.items.filter((segment) => segment.tag === "ST").map((s) => s.start);
      const given = sets.items.map((set) => set.start);
      // The one that an error cut is not given.
      expect(opened.slice(0, given.length)).toEqual(given);
      expect(opened.length - given.length).toBeLessThanOrEqual(segments.error === null ? 0 : 1);
      for (const set of sets.items) {
        expect(serialize(set)).toEqual(bytes.slice(set.start, set.end));
      }
    },
  );

  property(
    "what was read is written as it was, or refused with a reason",
    [anything, encoding, fc.constantFrom("bytes" as const, "text" as const)],
    (bytes: Uint8Array, chosen: "utf-8" | "iso-8859-1", values: "bytes" | "text") => {
      let read: ReturnType<typeof readInterchanges>;
      try {
        read = readInterchanges(bytes, { encoding: chosen, values });
      } catch (error) {
        expect(error).toBeInstanceOf(X12ReadError);
        return;
      }
      const segments = [...readSegments(bytes, { encoding: chosen })];
      read.forEach((data, index) => {
        let again: Uint8Array;
        try {
          again = serializeData(data, { checkCharacters: false });
        } catch (error) {
          // ISA is the one segment whose values can hold a delimiter, since it is read by its widths.
          expect(error).toBeInstanceOf(X12WriteError);
          expect((error as X12WriteError).position.tag).toBe("ISA");
          expect(["DELIMITER_IN_VALUE", "INVALID_CHARACTER"]).toContain(
            (error as X12WriteError).code,
          );
          return;
        }
        // The segments as they are in the file, with the line break after the first one after each.
        const lineBreak = bytesOf(data.lineBreak ?? "");
        const own = segments.filter((segment) => segment.interchange.index === index);
        const expected = own.flatMap((segment) => [serialize(segment), lineBreak]);
        const mark = data.bom === true ? [bytesOf("\uFEFF")] : [];
        expect(Buffer.from(again)).toEqual(Buffer.concat([...mark, ...expected]));
      });
    },
  );

  property(
    "the validator never throws, says the same twice, and keeps its counts",
    [anything, encoding, fc.constantFrom(0, 1, 3)],
    (bytes: Uint8Array, chosen: "utf-8" | "iso-8859-1", maxIssues: number) => {
      const report = validate(bytes, { encoding: chosen });
      expect(validate(bytes, { encoding: chosen })).toEqual(report);
      expect(report.issueCount).toBe(report.issues.length);
      expect(report.errorCount + report.warningCount).toBe(report.issueCount);
      expect(report.valid).toBe(report.issues.every((issue) => issue.severity === "warning"));
      const offsets = report.issues.map((issue) => issue.offset);
      expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
      for (const issue of report.issues) {
        expect(issue.offset).toBeLessThanOrEqual(bytes.length);
        // biome-ignore lint/suspicious/noControlCharactersInRegex: what a message must not hold
        expect(issue.message + issue.hint).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
      }
      const some: ValidationReport = validate(bytes, { encoding: chosen, maxIssues });
      expect(some).toEqual({ ...report, issues: report.issues.slice(0, maxIssues) });
    },
  );

  property(
    "the validator and the reader agree on where the file stops",
    [anything],
    (bytes: Uint8Array) => {
      const { items, error } = drain(readSegments(bytes));
      const report = validate(bytes);
      expect(report.complete).toBe(error === null);
      expect(report.transactionSetCount).toBe(items.filter((s) => s.tag === "ST").length);
      expect(report.interchangeCount).toBe(items.filter((s) => s.tag === "ISA").length);
      expect([report.stoppedBy?.code, report.stoppedBy?.offset]).toEqual([
        error?.code,
        error?.offset,
      ]);
      if (report.stoppedBy !== null) {
        expect(report.issues).toContainEqual(report.stoppedBy);
      }
    },
  );
});
