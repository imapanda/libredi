import type { Limits } from "./limits.ts";

/** Why a mapping could not be run on a document. */
export type MappingErrorCode =
  /** An expression is not valid JSONata. */
  | "INVALID_EXPRESSION"
  /** An expression uses a function a mapping may not call, such as `$eval()` or `$now()`. */
  | "UNAVAILABLE_FUNCTION"
  /** An expression failed: `$error()`, a wrong type, a function given a bad value. */
  | "EXPRESSION_FAILED"
  /** Recursion went deeper than the limit. */
  | "TOO_DEEP"
  /** A sequence grew longer than the limit. */
  | "TOO_LONG"
  /** The document took longer than the time limit. */
  | "TIMEOUT"
  /** The worker running the document went over its memory limit. */
  | "OUT_OF_MEMORY"
  /** The worker running the document stopped for another reason, or the pool was closed. */
  | "WORKER_FAILED"
  /** The mapping is not shaped as contracts/mapping says: validate it against its schema first. */
  | "INVALID_MAPPING"
  /** The input is not JSON data: a function, a Map, a Date, a cycle, a number JSON cannot hold. */
  | "INVALID_INPUT"
  /** The output is not a valid canonical document, of the type the `flow` of the mapping names. */
  | "CANONICAL_INVALID"
  /** The pool has as many documents waiting as `maxQueue` allows. */
  | "BUSY";

/** What a {@link MappingError} carries, as plain data that can cross a worker boundary. */
export interface MappingErrorData {
  readonly code: MappingErrorCode;
  readonly message: string;
  /** The output field being computed, such as `lines[2].unit`, or null for the whole document. */
  readonly field: string | null;
  /** Where in the expression, in characters from its start, when JSONata says. */
  readonly position: number | null;
  /** The limit that was reached, by its name in {@link Limits}; `memoryMb` is that of the pool. */
  readonly limit?: LimitName;
}

/** A limit of a run, by the name of its setting. */
export type LimitName = keyof Limits | "memoryMb" | "residentMb";

/** The one error the runner throws: nothing partial is kept when it does. */
export class MappingError extends Error implements MappingErrorData {
  readonly code: MappingErrorCode;
  readonly field: string | null;
  readonly position: number | null;
  readonly limit?: LimitName;

  constructor(data: MappingErrorData) {
    super(data.message);
    this.name = "MappingError";
    this.code = data.code;
    this.field = data.field;
    this.position = data.position;
    if (data.limit !== undefined) this.limit = data.limit;
  }

  toData(): MappingErrorData {
    const { code, message, field, position, limit } = this;
    return { code, message, field, position, ...(limit === undefined ? {} : { limit }) };
  }
}

/** What is said of each limit, and the code of its error. */
const SAYS: Readonly<Record<keyof Limits, readonly [MappingErrorCode, (most: number) => string]>> =
  {
    timeoutMs: ["TIMEOUT", (most) => `The document took longer than ${most} ms`],
    maxDepth: [
      "TOO_DEEP",
      (most) =>
        `The expression nests more than ${most} evaluations: a function calls itself too many times`,
    ],
    maxAtOnce: [
      "TOO_DEEP",
      (most) =>
        `The expression has more than ${most} evaluations under way at once: it groups too many rows`,
    ],
    maxSequence: ["TOO_LONG", (most) => `A list may have at most ${most} items`],
    maxPadLength: ["TOO_LONG", (most) => `$pad() may add at most ${most} characters`],
    maxPictureLength: [
      "TOO_LONG",
      (most) => `The picture of a date or of a number may have at most ${most} characters`,
    ],
    maxStringLength: ["TOO_LONG", (most) => `A string may have at most ${most} characters`],
    maxValueSize: [
      "TOO_LONG",
      (most) => `A list or an object may have at most ${most} characters as JSON`,
    ],
    maxNesting: [
      "TOO_DEEP",
      (most) => `Lists and objects may nest at most ${most} levels, one inside the other`,
    ],
    maxOutputSize: ["TOO_LONG", (most) => `The output may have at most ${most} characters as JSON`],
    maxFields: ["TOO_LONG", (most) => `A mapping may have at most ${most} fields`],
    maxExpressionLength: [
      "TOO_LONG",
      (most) => `An expression may have at most ${most} characters`,
    ],
    maxMappingLength: [
      "TOO_LONG",
      (most) => `The expressions of a mapping may have at most ${most} characters together`,
    ],
  };

/** The error of a limit that is reached, which names it: in `limit`, and at the end of the text. */
export function overLimit(
  limit: keyof Limits,
  limits: Limits,
  field: string | null = null,
): MappingError {
  const [code, says] = SAYS[limit];
  const message = `${says(limits[limit])} (limit ${limit})`;
  return new MappingError({ code, message, field, position: null, limit });
}

/** Most characters of the message of an expression that failed. */
const MAX_MESSAGE = 500;

/** JSONata throws plain objects with a code (`D1011`) and a message, not `Error`s. */
interface JsonataError {
  code?: unknown;
  message?: unknown;
  position?: unknown;
  /** The limit it checked, for an error of {@link JSONATA_LIMITS}. */
  value?: unknown;
}

/** The limits that JSONata checks by itself, by the code of its error. */
const JSONATA_LIMITS: Readonly<Record<string, keyof Limits>> = {
  D1011: "maxDepth",
  D2014: "maxSequence",
  D2015: "maxSequence",
};

/** Turns whatever an evaluation threw into a {@link MappingError} for that field. */
export function toMappingError(
  thrown: unknown,
  field: string | null,
  limits: Limits,
): MappingError {
  if (thrown instanceof MappingError) {
    return thrown.field === null && field !== null
      ? new MappingError({ ...thrown.toData(), field })
      : thrown;
  }
  if (thrown instanceof RangeError && /call stack/i.test(thrown.message)) {
    return new MappingError({
      code: "TOO_DEEP",
      message: "The expression, or a value it reads, nests too deeply.",
      field,
      position: null,
    });
  }
  // What V8 says when a string or a list cannot be that long, in a step no limit foresaw.
  const tooLong =
    thrown instanceof RangeError && /invalid (string|array) length/i.exec(thrown.message);
  if (tooLong) {
    return overLimit(tooLong[1] === "array" ? "maxSequence" : "maxStringLength", limits, field);
  }
  const error = (typeof thrown === "object" && thrown !== null ? thrown : {}) as JsonataError;
  const code = typeof error.code === "string" ? error.code : "";
  const position = typeof error.position === "number" ? error.position : null;
  const known = JSONATA_LIMITS[code];
  // JSONata has one count for both, and gives the limit that the compiler set for the expression.
  const limit = known === "maxDepth" && error.value !== limits.maxDepth ? "maxAtOnce" : known;
  if (limit !== undefined) {
    // A range has a limit of JSONata's own, whatever the setting.
    const reached = code === "D2014" ? { ...limits, maxSequence: 10_000_000 } : limits;
    return new MappingError({ ...overLimit(limit, reached, field).toData(), position });
  }
  const text =
    typeof error.message === "string" && error.message !== "" ? error.message : String(thrown);
  // JSONata quotes the value it could not read, which can be a whole file.
  const message = text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}...` : text;
  return new MappingError({
    code: code.startsWith("S") ? "INVALID_EXPRESSION" : "EXPRESSION_FAILED",
    message: code === "" ? message : `${message} (${code})`,
    field,
    position,
  });
}
