import type { MappingErrorReason } from "./explain.ts";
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
  /** Why the expression failed, more precisely than `code`: docs/validation-errors.md lists them. */
  readonly reason?: MappingErrorReason;
  /** The expression that failed, as the mapping writes it. */
  readonly expression?: string;
  /** The part of the expression that gave the value it failed on, as written. */
  readonly reads?: string;
  /** That value, 32 characters of it at most: it is a partner's data (ADR 14). */
  readonly found?: string;
}

/** A limit of a run, by the name of its setting. */
export type LimitName = keyof Limits | "memoryMb" | "residentMb";

/** The one error the runner throws: nothing partial is kept when it does. */
export class MappingError extends Error implements MappingErrorData {
  readonly code: MappingErrorCode;
  readonly field: string | null;
  readonly position: number | null;
  readonly limit?: LimitName;
  readonly reason?: MappingErrorReason;
  readonly expression?: string;
  readonly reads?: string;
  readonly found?: string;

  constructor(data: MappingErrorData) {
    super(data.message);
    this.name = "MappingError";
    this.code = data.code;
    this.field = data.field;
    this.position = data.position;
    if (data.limit !== undefined) this.limit = data.limit;
    if (data.reason !== undefined) this.reason = data.reason;
    if (data.expression !== undefined) this.expression = data.expression;
    if (data.reads !== undefined) this.reads = data.reads;
    if (data.found !== undefined) this.found = data.found;
  }

  toData(): MappingErrorData {
    const { code, message, field, position, limit, reason, expression, reads, found } = this;
    return {
      code,
      message,
      field,
      position,
      ...(limit === undefined ? {} : { limit }),
      ...(reason === undefined ? {} : { reason }),
      ...(expression === undefined ? {} : { expression }),
      ...(reads === undefined ? {} : { reads }),
      ...(found === undefined ? {} : { found }),
    };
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

/** The limits that JSONata checks by itself, by the code of its error. */
const JSONATA_LIMITS: Readonly<Record<string, keyof Limits>> = {
  D1011: "maxDepth",
  D2014: "maxSequence",
  D2015: "maxSequence",
};

/** The limit that an error of JSONata or of V8 says was reached, as its error, or undefined. */
export function limitReached(thrown: unknown, limits: Limits): MappingError | undefined {
  if (thrown instanceof RangeError) {
    if (/call stack/i.test(thrown.message)) {
      return new MappingError({
        code: "TOO_DEEP",
        message: "The expression, or a value it reads, nests too deeply.",
        field: null,
        position: null,
      });
    }
    // What V8 says when a string or a list cannot be that long, in a step no limit foresaw.
    const tooLong = /invalid (string|array) length/i.exec(thrown.message);
    if (tooLong) {
      return overLimit(tooLong[1] === "array" ? "maxSequence" : "maxStringLength", limits);
    }
  }
  const { code, value } = (thrown ?? {}) as { code?: unknown; value?: unknown };
  const known = typeof code === "string" ? JSONATA_LIMITS[code] : undefined;
  if (known === undefined) return undefined;
  // JSONata has one count for both, and gives the limit that the compiler set for the expression.
  const limit = known === "maxDepth" && value !== limits.maxDepth ? "maxAtOnce" : known;
  // A range has a limit of JSONata's own, whatever the setting.
  return overLimit(limit, code === "D2014" ? { ...limits, maxSequence: 10_000_000 } : limits);
}

/** The same error, with what is known where it is caught and was not where it was thrown. */
export function withDetails(
  error: MappingError,
  details: Partial<Omit<MappingErrorData, "code">>,
): MappingError {
  const known = error.toData();
  return new MappingError({
    ...details,
    ...known,
    message: details.message ?? known.message,
    field: known.field ?? details.field ?? null,
    position: known.position ?? details.position ?? null,
  });
}

/** Turns whatever a worker caught into a {@link MappingError}: one that no expression explained. */
export function toMappingError(thrown: unknown, limits: Limits): MappingError {
  if (thrown instanceof MappingError) return thrown;
  const message = thrown instanceof Error ? thrown.message : String(thrown);
  return (
    limitReached(thrown, limits) ??
    new MappingError({
      code: "EXPRESSION_FAILED",
      message: message.slice(0, 300),
      field: null,
      position: null,
    })
  );
}
