/*
 * What may be said about an error outside the process, in a log line or in a span that goes to a
 * collector. The text of an error is not: the errors of the engine quote the values of the file they
 * could not read (a price, a GLN, a name), so the text of an error can hold data of a partner. What is
 * safe is the kind of error: its name, its code and its position.
 */

export interface ErrorInfo {
  /** The class of the error, such as `RangeError` or `MappingError`; `non-error` for a thrown value that is not an `Error`. */
  readonly name: string;
  /** Its `code` when it is a short token, such as `TIMEOUT` or `ECONNREFUSED`. */
  readonly code?: string;
  /** Where in an expression it failed, when it says so. */
  readonly position?: number;
}

const SHORT_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;
/** A run of digits as long as an identifier (a GLN has 13), or a decimal number (a price). */
const LOOKS_LIKE_DATA = /\d{6,}|\d[.,]\d/;

/**
 * Whether a name or a code may go in a log line: a short token that does not look like a value of a
 * document. A code is a fixed word of the code (`TIMEOUT`, `23505`); this refuses one that some error
 * class built from its input, such as `GLN5412345000013` (#400, ADR 14).
 */
export function isLoggableToken(token: string): boolean {
  return SHORT_TOKEN.test(token) && !LOOKS_LIKE_DATA.test(token);
}

export function describeError(error: unknown): ErrorInfo {
  if (typeof error !== "object" || error === null) return { name: "non-error" };
  const fields = error as { name?: unknown; code?: unknown; position?: unknown };
  const name = error instanceof Error ? error.name : "non-error";
  return {
    name: isLoggableToken(name) ? name : "Error",
    ...(typeof fields.code === "string" && isLoggableToken(fields.code)
      ? { code: fields.code }
      : {}),
    ...(typeof fields.position === "number" && Number.isInteger(fields.position)
      ? { position: fields.position }
      : {}),
  };
}

/** `RangeError` or `MappingError TIMEOUT`: a line of a span that names the kind of error and nothing of its text. */
export function errorSummary(error: unknown): string {
  const { name, code } = describeError(error);
  return code === undefined ? name : `${name} ${code}`;
}
