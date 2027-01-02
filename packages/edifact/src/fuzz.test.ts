import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acknowledge,
  type Interchange,
  interchangeData,
  ParseError,
  parseInterchanges,
  parseMessages,
  readContrl,
  SerializeError,
  serializeData,
  splitMessages,
  TokenizeError,
  validate,
} from "./index.ts";
import { readSample, samples } from "./testing/corpus.ts";
import { corpusRegistries } from "./testing/corpus-registry.ts";
import { bytesOf, tokenize } from "./testing/helpers.ts";

/*
 * Fuzzing: the whole engine, from the tokenizer to the validator and the CONTRL, on inputs that are
 * nearly right (the samples of the corpus, cut, bent, joined and edited) and on bytes that are not.
 * Each property is a promise that holds for every input: nothing throws but the two errors the
 * documentation names, what is written can be read back, and the layers agree with each other.
 *
 * The runs are seeded, so a failure is the same failure on every machine: fast-check prints the seed
 * and the counterexample, and `LIBREDI_FUZZ_SEED=<seed> LIBREDI_FUZZ_RUNS=<n>` runs it again. The
 * default is a few hundred runs of each property, a second or two, as part of the tests; the CI has
 * a job that runs tens of thousands (see docs/ci-cd.md and docs/performance.md).
 */

const RUNS = positive("LIBREDI_FUZZ_RUNS", 300);
const SEED = positive("LIBREDI_FUZZ_SEED", 20261029);
/** A property that runs tens of thousands of times needs more than the usual 15 seconds. */
const TIMEOUT = Math.min(Math.max(15_000, RUNS * 60), 10 * 60_000);
const settings = { numRuns: RUNS, seed: SEED };

function positive(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value === "") {
    return fallback;
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0 || (name === "LIBREDI_FUZZ_RUNS" && number < 1)) {
    throw new Error(
      `${name} must be a whole number${name === "LIBREDI_FUZZ_RUNS" ? " of at least 1" : ""}, not "${value}"`,
    );
  }
  return number;
}

// --- Inputs ------------------------------------------------------------------------------

const VALID = samples("valid").map((name) => readSample("valid", name));
const INVALID = samples("invalid").map((name) => readSample("invalid", name));

/** A sample written another way: what the syntax allows, or senders do, and the corpus does not have. */
const written = (name: string, change: (text: string) => string): Uint8Array =>
  bytesOf(change(Buffer.from(readSample("valid", name)).toString("latin1")));
const VARIANTS = [
  // No release character, and then a question mark that is text.
  written("orders-d96a-s3-unoa-minimal", (text) =>
    text.replace("UNA:+.? '", "UNA:+.  '").replace("PO-0001", "PO?0001"),
  ),
  // Lines padded to a length, then the block padding of a whole file, then another file.
  written(
    "orders-d96a-s3-unoa-crlf",
    (text) => `${text.replaceAll("\r\n", "   \r\n")}\0\0\x1a\xef\xbb\xbf${text}`,
  ),
  // Another part of ISO 8859, and the encoding of the set named next to it.
  written("orders-d96a-s3-unoc-accents", (text) => text.replace("UNOC:3", "UNOD:3")),
  written("orders-d01b-s4-unoc-repetition-separator", (text) =>
    text.replace("UNOC:4", "UNOL:4::2"),
  ),
  // UTF-8 under the name of ISO 8859-1.
  written("orders-d01b-s4-unow-utf8", (text) => text.replace("UNOW:4", "UNOC:4")),
  // Syntax version 2, and release characters that nobody needs.
  written("orders-d96a-s3-unoa-free-text", (text) =>
    text.replace("UNOA:3", "UNOA:2").replaceAll(" ", "? "),
  ),
];
const ALL = [...VALID, ...INVALID, ...VARIANTS];

/** An edit that is meant to break a file in the way files are broken: by a byte, a segment, a cut. */
type Edit =
  | { kind: "set"; at: number; byte: number }
  | { kind: "flip"; at: number; bit: number }
  | { kind: "insert"; at: number; bytes: number[] }
  | { kind: "text"; at: number; text: string }
  | { kind: "delete"; at: number; length: number }
  | { kind: "duplicate"; at: number; length: number }
  | { kind: "truncate"; at: number }
  | { kind: "swap"; first: number; second: number };

const PIECES = [
  "'",
  "+",
  ":",
  "?",
  "*",
  "\n",
  "\r\n",
  "UNH+",
  "UNT+",
  "UNZ+",
  "UNB+",
  "UNA",
  "UNG+",
  "UNE+",
  "'UNH+1+ORDERS:D:96A:UN'",
  "UNOC",
  "UNOW:4",
  "UNOD",
  "UNOC:4::7",
  "??",
  "?'",
  "?A",
  " ",
  "\t",
  "\0",
  "\xef\xbb\xbf",
  "é",
  "\xc3\xa9",
];

const edit: fc.Arbitrary<Edit> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("set" as const),
      at: fc.nat(),
      byte: fc.integer({ min: 0, max: 255 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("flip" as const),
      at: fc.nat(),
      bit: fc.integer({ min: 0, max: 7 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("insert" as const),
      at: fc.nat(),
      bytes: fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 4 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("text" as const),
      at: fc.nat(),
      text: fc.constantFrom(...PIECES),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("delete" as const),
      at: fc.nat(),
      length: fc.nat({ max: 40 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("duplicate" as const),
      at: fc.nat(),
      length: fc.nat({ max: 200 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("truncate" as const), at: fc.nat() }) },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant("swap" as const), first: fc.nat(), second: fc.nat() }),
  },
);

function apply(input: Uint8Array, change: Edit): Uint8Array {
  const at = (n: number): number => n % (input.length + 1);
  const splice = (start: number, remove: number, put: ArrayLike<number>): Uint8Array => {
    const out = new Uint8Array(input.length - remove + put.length);
    out.set(input.subarray(0, start));
    out.set(put, start);
    out.set(input.subarray(start + remove), start + put.length);
    return out;
  };
  switch (change.kind) {
    case "set": {
      const copy = new Uint8Array(input);
      if (copy.length > 0) {
        copy[change.at % copy.length] = change.byte;
      }
      return copy;
    }
    case "flip": {
      const copy = new Uint8Array(input);
      if (copy.length > 0) {
        const i = change.at % copy.length;
        copy[i] = (copy[i] as number) ^ (1 << change.bit);
      }
      return copy;
    }
    case "insert":
      return splice(at(change.at), 0, change.bytes);
    case "text":
      return splice(at(change.at), 0, bytesOf(change.text));
    case "delete": {
      const start = at(change.at);
      return splice(start, Math.min(change.length, input.length - start), []);
    }
    case "duplicate": {
      const start = at(change.at);
      return splice(start, 0, input.subarray(start, Math.min(input.length, start + change.length)));
    }
    case "truncate":
      return input.slice(0, at(change.at));
    case "swap": {
      // Two segments, as the terminator ' cuts the file, exchanged.
      const text = Buffer.from(input).toString("latin1").split("'");
      if (text.length < 2) {
        return input;
      }
      const a = change.first % text.length;
      const b = change.second % text.length;
      [text[a], text[b]] = [text[b] as string, text[a] as string];
      return bytesOf(text.join("'"));
    }
  }
}

/** A sample or two, edited: the files a partner could really send, or nearly. */
const nearlyRight: fc.Arbitrary<Uint8Array> = fc
  .record({
    first: fc.constantFrom(...ALL),
    second: fc.option(fc.constantFrom(...ALL), { nil: undefined }),
    edits: fc.array(edit, { maxLength: 6 }),
  })
  .map(({ first, second, edits }) => {
    let bytes = second === undefined ? first : new Uint8Array(Buffer.concat([first, second]));
    for (const change of edits) {
      bytes = apply(bytes, change);
    }
    return bytes;
  });

/** Bytes with no sense at all, and a few that look like EDIFACT. */
const noise: fc.Arbitrary<Uint8Array> = fc.oneof(
  fc.uint8Array({ maxLength: 300 }),
  fc
    .array(
      fc.constantFrom(
        ...PIECES,
        "UNB+UNOA:3+A:1+B:1+301015:0830+R1'",
        "ORDERS",
        "BGM+220+X",
        "DTM+137:2030",
      ),
      { maxLength: 30 },
    )
    .map((parts) => bytesOf(parts.join(""))),
);

const anything = fc.oneof({ weight: 4, arbitrary: nearlyRight }, { weight: 1, arbitrary: noise });

/** Only these two errors are the engine saying the bytes are not EDIFACT; anything else is a bug. */
function parsed(bytes: Uint8Array): ReturnType<typeof parseInterchanges> | null {
  try {
    return parseInterchanges(bytes);
  } catch (error) {
    if (error instanceof TokenizeError || error instanceof ParseError) {
      return null;
    }
    throw error;
  }
}

// --- Properties --------------------------------------------------------------------------

describe(`fuzzing: ${RUNS} runs of each property, seed ${SEED}`, () => {
  it(
    "the tokenizer gives the same tokens and the same error whatever the size of its batches",
    () => {
      fc.assert(
        fc.property(anything, fc.constantFrom(2, 3, 7, 64, 1000), (bytes, batchSize) => {
          const whole = tokenize(bytes);
          const cut = tokenize(bytes, batchSize);
          expect(cut.tokens).toEqual(whole.tokens);
          expect(cut.error?.code).toBe(whole.error?.code);
          expect(cut.error?.offset).toBe(whole.error?.offset);
          // Every token is inside the file, in order and without overlap.
          let end = 0;
          for (const token of whole.tokens) {
            expect(token.start).toBeGreaterThanOrEqual(end);
            expect(token.end).toBeGreaterThan(token.start - 1);
            expect(token.end).toBeLessThanOrEqual(bytes.length);
            end = token.end;
          }
        }),
        settings,
      );
    },
    TIMEOUT,
  );

  it(
    "the splitter, the parser and the stream stop on the same bytes and find the same messages",
    () => {
      fc.assert(
        fc.property(anything, (bytes) => {
          const result = parsed(bytes);
          let streamed = 0;
          let streamError = false;
          try {
            for (const _message of parseMessages(bytes)) {
              streamed++;
            }
          } catch (error) {
            if (!(error instanceof TokenizeError || error instanceof ParseError)) {
              throw error;
            }
            streamError = true;
          }
          let sliced = 0;
          let sliceError = false;
          try {
            for (const _slice of splitMessages(bytes)) {
              sliced++;
            }
          } catch (error) {
            if (!(error instanceof TokenizeError || error instanceof ParseError)) {
              throw error;
            }
            sliceError = true;
          }
          // The three readers stop on the same bytes, and find the same messages before.
          expect(streamError).toBe(result === null);
          expect(sliceError).toBe(result === null);
          expect(streamed).toBe(sliced);
          if (result !== null) {
            // The whole tree holds the messages the stream delivered, those in groups included.
            let inTree = 0;
            for (const interchange of result.interchanges) {
              for (const item of interchange.items) {
                if (item.kind === "message") {
                  inTree++;
                } else if (item.kind === "group") {
                  inTree += item.items.filter((inside) => inside.kind === "message").length;
                }
              }
            }
            expect(inTree).toBe(streamed);
          }
        }),
        settings,
      );
    },
    TIMEOUT,
  );

  it(
    "a tree is written as data and read back as the same segments, elements and values",
    () => {
      fc.assert(
        fc.property(anything, (bytes) => {
          const result = parsed(bytes);
          if (result === null) {
            return;
          }
          for (const interchange of result.interchanges) {
            let written: Uint8Array;
            try {
              written = serializeData(interchangeData(interchange, { values: "bytes" }), {
                checkCharacters: false,
              });
            } catch (error) {
              // The serializer refuses data it cannot write as it is, and that is the only way it
              // says no: separators that only a UNA string can declare (an interchange without one
              // that follows one that never ended keeps the separators of that one), a repetition
              // under a syntax version that has none. Anything else it throws is a bug.
              expect(error).toBeInstanceOf(SerializeError);
              continue;
            }
            const back = parsed(written);
            expect(back, "what was written reads again").not.toBeNull();
            expect(back?.interchanges).toHaveLength(1);
            expect(shape(back?.interchanges[0] as Interchange)).toEqual(shape(interchange));
          }
        }),
        settings,
      );
    },
    TIMEOUT,
  );

  it(
    "the validator never throws, says the same twice, and keeps its counts",
    () => {
      fc.assert(
        fc.property(anything, fc.boolean(), (bytes, withRegistries) => {
          const options = withRegistries
            ? { registries: corpusRegistries, summary: true }
            : { summary: true };
          const report = validate(bytes, options);
          expect(validate(bytes, options)).toEqual(report);
          expect(report.errorCount + report.warningCount).toBe(report.issueCount);
          expect(report.valid).toBe(report.errorCount === 0);
          expect(report.issues.length).toBeLessThanOrEqual(report.issueCount);
          // In file order, by offset, and each inside the file.
          for (let i = 0; i < report.issues.length; i++) {
            const issue = report.issues[i];
            expect(issue?.offset).toBeGreaterThanOrEqual(0);
            expect(issue?.offset).toBeLessThanOrEqual(bytes.length);
            if (i > 0) {
              expect(issue?.offset).toBeGreaterThanOrEqual(report.issues[i - 1]?.offset as number);
            }
            expect(issue?.line).toBeGreaterThanOrEqual(1);
            expect(issue?.column).toBeGreaterThanOrEqual(1);
          }
          // What the summary says of each interchange adds up to what the report says, and a file
          // without one has that one error and nothing to sum up.
          const inSummary = report.interchanges.reduce(
            (n, one) =>
              [...one.groups, ...one.messages].reduce((m, part) => m + part.errorCount, n) +
              one.errorCount,
            0,
          );
          const nothing = report.issues[0]?.code === "NO_INTERCHANGE";
          expect(nothing).toBe(report.interchanges.length === 0);
          expect(inSummary).toBe(nothing ? 0 : report.errorCount);
          if (report.complete) {
            expect(report.interchanges).toHaveLength(report.interchangeCount);
          }
          // A file that was read to its end is a file whose parser agrees.
          if (report.complete) {
            expect(parsed(bytes)).not.toBeNull();
          }
        }),
        settings,
      );
    },
    TIMEOUT,
  );

  it(
    "limiting the issues kept limits the list and nothing else",
    () => {
      fc.assert(
        fc.property(anything, fc.integer({ min: 0, max: 6 }), (bytes, max) => {
          const all = validate(bytes, { registries: corpusRegistries, maxIssues: 100_000 });
          const some = validate(bytes, { registries: corpusRegistries, maxIssues: max });
          expect({ ...some, issues: [] }).toEqual({ ...all, issues: [] });
          // The errors first, then the warnings that there is room for, in file order.
          const errors = all.issues.filter((i) => i.severity === "error").slice(0, max);
          const warnings = all.issues.filter((i) => i.severity === "warning");
          const first = new Set([...errors, ...warnings.slice(0, max - errors.length)]);
          expect(some.issues).toEqual(all.issues.filter((issue) => first.has(issue)));
        }),
        settings,
      );
    },
    TIMEOUT,
  );

  it(
    "checking against a registry adds issues to those of the file and its envelopes, and takes none away",
    () => {
      fc.assert(
        fc.property(anything, (bytes) => {
          const plain = validate(bytes, { maxIssues: 100_000 });
          const checked = validate(bytes, { registries: corpusRegistries, maxIssues: 100_000 });
          const key = (issue: { code: string; offset: number }): string =>
            `${issue.code}@${issue.offset}`;
          const later = new Set(checked.issues.map(key));
          for (const issue of plain.issues) {
            // A registry judges the messages: the issues of the file and its envelopes remain.
            if (issue.code === "MESSAGE_NOT_CHECKED") {
              continue;
            }
            // The envelope checks of UNH and UNT give way to the registry's own for the same
            // element, and report it once: the position is what must be kept.
            const kept =
              later.has(key(issue)) ||
              checked.issues.some((other) => other.offset === issue.offset);
            expect(kept, `${key(issue)} disappeared`).toBe(true);
          }
          expect(checked.complete).toBe(plain.complete);
          expect(checked.messageCount).toBe(plain.messageCount);
        }),
        settings,
      );
    },
    TIMEOUT,
  );

  it(
    "every interchange is answered by a CONTRL that is valid and says what the validation said",
    () => {
      fc.assert(
        fc.property(anything, (bytes) => {
          const result = acknowledge(bytes, {
            reference: "C1",
            always: true,
            now: new Date(0),
            validate: { registries: corpusRegistries },
          });
          expect(result.interchanges).toHaveLength(result.report.interchanges.length);
          for (const answer of result.interchanges) {
            if (answer.contrl === null) {
              expect(answer.notAnswered).not.toBeNull();
              continue;
            }
            const check = validate(answer.contrl);
            expect(check.valid, `a CONTRL that is not valid: ${check.issues[0]?.code}`).toBe(true);
            const read = readContrl(answer.contrl);
            expect(read.complete).toBe(true);
            expect(read.acknowledgements).toHaveLength(1);
            expect(read.acknowledgements[0]?.outcome).toBe(answer.outcome);
          }
        }),
        settings,
      );
    },
    TIMEOUT,
  );
});

/** What a tree holds, without where it is in the bytes: the tags, and the values of each position. */
function shape(interchange: Interchange): unknown {
  return [...interchange.segments()].map((segment) => ({
    tag: segment.tag,
    elements: segment.elements.map((element) =>
      element.repetitions.map((repetition) =>
        repetition.map((component) => Buffer.from(component.bytes()).toString("hex")),
      ),
    ),
  }));
}
