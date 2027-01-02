/** Codes of the errors that stop the reader: what follows them in the file cannot be read. */
export const X12ReadErrorCode = {
  /** An interchange does not start with an ISA segment, which is where the delimiters are. */
  MissingIsa: "MISSING_ISA",
  /** The ISA segment is not laid out in its fixed widths, or declares delimiters that cannot work. */
  InvalidIsa: "INVALID_ISA",
  /** The file ends inside a segment. */
  UnexpectedEndOfFile: "UNEXPECTED_END_OF_FILE",
  /** A segment does not start with a tag of two or three characters. */
  InvalidSegmentTag: "INVALID_SEGMENT_TAG",
  /** A segment is longer than `maxSegmentBytes`. */
  SegmentTooLarge: "SEGMENT_TOO_LARGE",
  /** A transaction set needs more memory than `memoryBudget` (`readTransactionSets` only). */
  TransactionSetTooLarge: "TRANSACTION_SET_TOO_LARGE",
  /** A value is not text in the encoding of the file (`readInterchanges` only, when it reads text). */
  NotText: "NOT_TEXT",
  /** A file read as data has more values than `maxValues` (`readInterchanges` only). */
  TooManyValues: "TOO_MANY_VALUES",
} as const;

export type X12ReadErrorCode = (typeof X12ReadErrorCode)[keyof typeof X12ReadErrorCode];

export interface ReadErrorPosition {
  /** Byte offset in the input, 0-based. For a file that ends too early, the length of the input. */
  readonly offset: number;
  /** Line, 1-based. CR LF, LF and a lone CR each end a line. */
  readonly line: number;
  /** Column, 1-based, counted in bytes. */
  readonly column: number;
  /** Number of the interchange in the file, 0-based: the one that could not start, for a bad ISA. */
  readonly interchange: number;
  /** Number of the segment in the interchange, 1-based (ISA is 1). */
  readonly segment: number;
  /** Tag of that segment, or null when the problem is that there is no valid tag. */
  readonly tag: string | null;
  /** The element at fault, 1-based, or null when the problem is not in one. */
  readonly element: number | null;
}

/** Why the reader stopped. Everything it had found before this point has been delivered. */
export class X12ReadError extends Error implements ReadErrorPosition {
  readonly code: X12ReadErrorCode;
  /** What is wrong, without the line, column and offset that `message` adds. */
  readonly detail: string;
  readonly offset: number;
  readonly line: number;
  readonly column: number;
  readonly interchange: number;
  readonly segment: number;
  readonly tag: string | null;
  readonly element: number | null;

  constructor(code: X12ReadErrorCode, detail: string, position: ReadErrorPosition) {
    super(`${detail} (line ${position.line}, column ${position.column}, byte ${position.offset})`);
    this.name = "X12ReadError";
    this.code = code;
    this.detail = detail;
    this.offset = position.offset;
    this.line = position.line;
    this.column = position.column;
    this.interchange = position.interchange;
    this.segment = position.segment;
    this.tag = position.tag;
    this.element = position.element;
  }
}

/** Codes of the errors of the serializer. */
export const X12WriteErrorCode = {
  /** The first segment is not ISA, without which nothing says what the delimiters are. */
  MissingIsa: "MISSING_ISA",
  /** ISA does not have its 16 elements. */
  InvalidIsa: "INVALID_ISA",
  /**
   * A tag is not two or three capital letters or digits starting with a letter, or the segment cannot
   * be where it is: a second ISA, or anything after IEA.
   */
  InvalidTag: "INVALID_TAG",
  /** The delimiters could not be read back: a letter, a digit, a space, or one character used twice. */
  InvalidDelimiters: "INVALID_DELIMITERS",
  /** The line break is made of something other than CR and LF. */
  InvalidLineBreak: "INVALID_LINE_BREAK",
  /** A value holds one of the delimiters: X12 has no escape character, so it cannot be written. */
  DelimiterInValue: "DELIMITER_IN_VALUE",
  /** Something in the data is not text, bytes, or a list of them. */
  InvalidValue: "INVALID_VALUE",
  /** A value of ISA does not fit the fixed width of its element. */
  ValueTooLong: "VALUE_TOO_LONG",
  /** An element is repeated and the delimiters have no repetition separator. */
  RepetitionNotAllowed: "REPETITION_NOT_ALLOWED",
  /** A value has a control character, or a character that the encoding cannot hold. */
  InvalidCharacter: "INVALID_CHARACTER",
  /** The output would be larger than `maxBytes`. */
  OutputTooLarge: "OUTPUT_TOO_LARGE",
} as const;

export type X12WriteErrorCode = (typeof X12WriteErrorCode)[keyof typeof X12WriteErrorCode];

/**
 * Why the serializer stopped. The position is that of the data it was given: the number of the
 * segment (ISA is 1; 0 when the problem is not in a segment), its tag, and its element and
 * component counted from 1, null when the problem is not at that level.
 */
export class X12WriteError extends Error {
  readonly code: X12WriteErrorCode;
  readonly position: {
    readonly segment: number;
    readonly tag: string | null;
    readonly element: number | null;
    readonly component: number | null;
  };

  constructor(code: X12WriteErrorCode, detail: string, position: X12WriteError["position"]) {
    super(detail);
    this.name = "X12WriteError";
    this.code = code;
    this.position = position;
  }
}

/**
 * A byte as it can be shown in an error message: printable ASCII quoted, anything else by its
 * value, so that a message never carries a raw control character or half of a character.
 */
export function describeByte(byte: number): string {
  if (byte >= 0x20 && byte <= 0x7e) {
    return `"${String.fromCharCode(byte)}"`;
  }
  return `byte 0x${byte.toString(16).toUpperCase().padStart(2, "0")}`;
}
