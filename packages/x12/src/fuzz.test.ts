import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type AcknowledgementDocument,
  type AcknowledgeOptions,
  acknowledge,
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
import { loadSchema, X12SchemaError } from "./load-schema.ts";
import type { X12Schema } from "./schema.ts";
import { CODES_BY_LEVEL } from "./summary.ts";
import { fictitious, fictitiousDocument } from "./testing/fictitious-schema.ts";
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
  "QHD*PO1*20301015~",
  "QPT*BUYER*A~",
  "QPT*PAYER**B~",
  "QLN*1*2*EACH*A:B:C*5~",
  "QTX*A^B~",
  "QTL*1~",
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
const schemas = fc.constantFrom<readonly X12Schema[]>([], [fictitious]);

const layout = fictitious.document.acknowledgement as AcknowledgementDocument;
const answers: Omit<AcknowledgeOptions, "controlNumber"> = {
  layout,
  agreement: {
    authorization: { qualifier: "Q0" },
    password: { qualifier: "Q0" },
    acknowledgementRequest: "Q",
  },
  notChecked: "accept",
  now: new Date("2030-10-16T09:05:59Z"),
};

const JUNK: readonly unknown[] = [null, -1, "", "constructor", "__proto__", [], {}, [1], "QTX"];

/** Another value of the same kind, so that the document has a chance to be a schema still. */
function similar(value: unknown, n: number): unknown {
  if (typeof value === "number") {
    return 1 + (n % 12);
  }
  if (typeof value === "boolean") {
    return !value;
  }
  if (typeof value === "string") {
    return ["QTX", "QPT", "QLN", "note", "size", "count", "text", "integer", "toString"][n % 9];
  }
  if (Array.isArray(value)) {
    const at = n % (value.length + 1);
    return n % 2 === 0 ? value.toSpliced(at, 1) : value.toSpliced(at, 0, ...value.slice(0, 1));
  }
  return value;
}

/** The invented schema with values changed, taken out or put where they do not belong. */
const bentDocument: fc.Arbitrary<unknown> = fc
  .array(
    fc.record({
      path: fc.array(fc.nat(), { minLength: 1, maxLength: 10 }),
      how: fc.constantFrom("similar", "similar", "similar", "similar", "remove", "junk"),
      n: fc.nat(),
    }),
    { minLength: 1, maxLength: 3 },
  )
  .map((edits) => {
    const document: unknown = fictitiousDocument();
    for (const { path, how, n } of edits) {
      let holder = document as Record<string, unknown>;
      for (const [depth, step] of path.entries()) {
        const keys = Object.keys(holder);
        const key = keys[step % keys.length];
        if (key === undefined) {
          break;
        }
        const next = holder[key];
        if (depth < path.length - 1 && typeof next === "object" && next !== null) {
          holder = next as Record<string, unknown>;
          continue;
        }
        if (how === "remove") {
          delete holder[key];
        } else {
          holder[key] = how === "junk" ? structuredClone(JUNK[n % JUNK.length]) : similar(next, n);
        }
        break;
      }
    }
    return document;
  });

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
          // ISA is the one segment whose characters are always checked.
          expect(error).toBeInstanceOf(X12WriteError);
          expect((error as X12WriteError).position.tag).toBe("ISA");
          expect((error as X12WriteError).code).toBe("INVALID_CHARACTER");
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
    [anything, encoding, fc.constantFrom(0, 1, 3), schemas],
    (
      bytes: Uint8Array,
      chosen: "utf-8" | "iso-8859-1",
      maxIssues: number,
      used: readonly X12Schema[],
    ) => {
      const options = { encoding: chosen, schemas: used };
      const report = validate(bytes, options);
      expect(validate(bytes, options)).toEqual(report);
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
      const some: ValidationReport = validate(bytes, { ...options, maxIssues });
      expect(some).toEqual({ ...report, issues: report.issues.slice(0, maxIssues) });
      // A schema adds what it has to say, and takes nothing away of what the envelopes say.
      const envelopes = validate(bytes, { encoding: chosen }).issues;
      expect(report.issues).toEqual(expect.arrayContaining([...envelopes]));
    },
  );

  property(
    "an answer is a valid file, and says what the validation found",
    [anything, encoding, schemas, fc.boolean()],
    (
      bytes: Uint8Array,
      chosen: "utf-8" | "iso-8859-1",
      used: readonly X12Schema[],
      rejected: boolean,
    ) => {
      let number = 0;
      const { report, interchanges } = acknowledge(bytes, {
        ...answers,
        encoding: chosen,
        schemas: used,
        rejected,
        controlNumber: () => String(++number),
      });
      const counted = interchanges.reduce(
        (sum, { summary }) =>
          sum +
          summary.errorCount +
          summary.groups.reduce(
            (own, group) =>
              own +
              group.errorCount +
              group.transactionSets.reduce((errors, set) => errors + set.errorCount, 0),
            0,
          ),
        0,
      );
      for (const { summary } of interchanges) {
        for (const group of summary.groups) {
          expect([...CODES_BY_LEVEL.group]).toEqual(
            expect.arrayContaining([...summary.errors, ...group.errors]),
          );
          for (const set of group.transactionSets) {
            expect([...CODES_BY_LEVEL.transactionSet]).toEqual(
              expect.arrayContaining([...set.errors]),
            );
            for (const { level, code } of set.details) {
              expect(CODES_BY_LEVEL[level].has(code), `${level} ${code}`).toBe(true);
            }
          }
        }
      }
      // Only what is wrong before the first ISA, or between two interchanges, is in no summary.
      expect(report.errorCount - counted).toBeGreaterThanOrEqual(0);
      expect(report.errorCount - counted).toBeLessThanOrEqual(report.stoppedBy === null ? 0 : 1);
      for (const one of interchanges) {
        expect(one.bytes === null).toBe(one.notAnswered !== null);
        expect(one.groups.some((group) => group.notAnswered === null)).toBe(one.bytes !== null);
        for (const group of one.groups) {
          expect(group.outcome === "accepted").toBe(
            !rejected &&
              one.summary.errorCount === 0 &&
              group.summary.errorCount === 0 &&
              group.accepted.every((accepted) => accepted),
          );
        }
        if (one.bytes === null) {
          continue;
        }
        expect(validate(one.bytes, { encoding: chosen }).issues).toEqual([]);
        const named = [...readSegments(one.bytes, { encoding: chosen })].filter(
          (segment) => segment.tag === "QRG",
        );
        expect(named).toHaveLength(one.groups.filter((group) => group.notAnswered === null).length);
      }
    },
  );

  property(
    "a schema is refused with its faults, or can be used",
    [bentDocument, nearlyRight],
    (document: unknown, bytes: Uint8Array) => {
      let schema: X12Schema;
      try {
        schema = loadSchema(document);
      } catch (error) {
        expect(error).toBeInstanceOf(X12SchemaError);
        expect((error as X12SchemaError).problems.length).toBeGreaterThan(0);
        return;
      }
      const given = schema.document.acknowledgement;
      if (given === undefined) {
        validate(bytes, { schemas: [schema] });
        return;
      }
      let number = 0;
      const { interchanges } = acknowledge(bytes, {
        ...answers,
        layout: given,
        schemas: [schema],
        controlNumber: () => String(++number),
      });
      for (const one of interchanges) {
        expect(one.bytes === null).toBe(one.notAnswered !== null);
      }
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
