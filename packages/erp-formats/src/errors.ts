/** Where a problem is, as precisely as the format allows. Every property is optional. */
export interface Position {
  /** Name of the file, as the format names it. */
  file?: string;
  /** Line of the file, from 1. */
  line?: number;
  /** Character of the line, from 1. */
  character?: number;
  /** Byte of the file, from 0, byte order mark included. */
  offset?: number;
  /** Record type, as the format names it. */
  record?: string;
  /** Column, as the format names it. */
  column?: string;
  /** Place in an XML or JSON file, such as /Orders/Order/Lines/Line/@no or /orders/0/lines/1/qty. */
  node?: string;
  /** Document given to a renderer, from 1. */
  document?: number;
  /** Path of the value in that document, such as lines[1].unitPrice.amount. */
  path?: string;
}

/**
 * The most characters of each part of a message. A file can hold a name of any length, which the
 * message may quote, and messages are stored, shown and sent.
 */
const MOST = { file: 200, node: 400, reason: 1000 } as const;

/** A text cut to `most` characters, never in the middle of one (a pair of UTF-16 surrogates). */
const cut = (text: string, most: number): string =>
  text.length > most ? `${text.slice(0, most - 3).replace(/[\uD800-\uDBFF]$/, "")}...` : text;

function describe(position: Position): string {
  const parts: string[] = [];
  if (position.file !== undefined) parts.push(`file ${cut(position.file, MOST.file)}`);
  if (position.document !== undefined) parts.push(`document ${position.document}`);
  if (position.line !== undefined) parts.push(`line ${position.line}`);
  if (position.character !== undefined) parts.push(`character ${position.character}`);
  if (position.offset !== undefined) parts.push(`byte ${position.offset}`);
  if (position.node !== undefined) parts.push(cut(position.node, MOST.node));
  if (position.record !== undefined) parts.push(`record ${position.record}`);
  if (position.column !== undefined) parts.push(`column ${position.column}`);
  if (position.path !== undefined) parts.push(position.path);
  return parts.length === 0 ? "" : `${parts.join(", ")}: `;
}

/**
 * A file that cannot be read, or a document that cannot be written, with where it went wrong.
 * `message` starts with the position in words; `reason` is the same message without it.
 */
export class FormatError extends Error {
  override readonly name: string = "FormatError";
  readonly reason: string;
  readonly position: Position;

  constructor(reason: string, position: Position = {}) {
    const shortened = cut(reason, MOST.reason);
    super(`${describe(position)}${shortened}`);
    this.reason = shortened;
    this.position = position;
  }
}

const TOO_LARGE = {
  maxRecords: (most: number) => `is record ${most + 1}, and a file may have ${most}: split it`,
  maxDocuments: (most: number) => `is document ${most + 1}, and a file may have ${most}: split it`,
  maxValues: (most: number) => `is value ${most + 1}, and a file may have ${most}: split it`,
  textLength: (most: number) => `is a text of more than ${most} characters, the most one may have`,
  names: (most: number) => `has more than ${most} names, the most an object may have`,
} as const;

/** What a file has too much of: see contracts/erp-formats, "Limits". */
export type Limit = keyof typeof TOO_LARGE;

/**
 * A file that may be right, and holds more than whoever reads it takes: records, documents,
 * values, the characters of one text or the names of one object. It is an error of its own, so that a caller
 * can tell it from a file that does not follow its format.
 */
export class TooLargeError extends FormatError {
  readonly limit: Limit;
  readonly most: number;

  constructor(limit: Limit, most: number, position: Position) {
    super(TOO_LARGE[limit](most), position);
    this.limit = limit;
    this.most = most;
  }
}

/** Characters of a value that a message quotes: a file can hold one of any length. */
const SHOWN = 80;

/** A value as a message quotes it, cut when it is long. */
export function shown(text: string): string {
  return text.length > SHOWN
    ? `${JSON.stringify(text.slice(0, SHOWN))}... (${text.length} characters)`
    : JSON.stringify(text);
}

/** A name of an XML or a JSON file in the place of an error, cut when it is long. */
export const shownName = (name: string): string => cut(name, 60);

/** One problem of a format configuration: the JSON Pointer of the offending value and why. */
export interface LayoutProblem {
  path: string;
  message: string;
}

/** A format configuration that is not valid, with every problem found. */
export class LayoutError extends Error {
  override readonly name = "LayoutError";
  readonly problems: readonly LayoutProblem[];

  constructor(problems: readonly LayoutProblem[]) {
    super(
      `The format configuration is not valid: ${problems
        .map((problem) => `${problem.path || "/"} ${problem.message}`)
        .join("; ")}`,
    );
    this.problems = problems;
  }
}
