import {
  type Delimiters,
  ISA_COMPONENT,
  ISA_LENGTH,
  ISA_REPETITION,
  readIsa,
} from "./delimiters.ts";
import { decode, type Encoding, encodingOf } from "./encoding.ts";
import { describeByte, X12ReadError, X12ReadErrorCode } from "./errors.ts";
import { type LineColumn, LineIndex } from "./line-index.ts";

/*
 * Reading: bytes in, segments out, one at a time.
 *
 * X12 has no escape character: a delimiter in a file is always a delimiter. So a segment is the bytes
 * up to the next terminator, and nothing else has to be read to find it. The elements of a segment are
 * found when they are asked for, its repetitions and components when an element is. On top of the file
 * itself, which is in memory, a loop holds the segment in hand and nothing else. The size of a segment is
 * limited (`maxSegmentBytes`), because a file with the wrong terminator, or none, would otherwise be one
 * segment as long as the file.
 *
 * The reader judges only what it needs to go on: the layout of ISA, which declares the delimiters, the
 * tag of each segment, and that the last segment is whole. Everything else is the validator's.
 */

export interface ReadOptions {
  /** How values are read as text. Default `utf-8`. */
  readonly encoding?: Encoding;
  /** Most bytes of one segment, its terminator included. Default 256 KiB. */
  readonly maxSegmentBytes?: number;
}

/** Bytes of the input, from `start` up to and not including `end`. */
export interface Span {
  readonly start: number;
  readonly end: number;
}

/** A simple value, or one part of a composite. */
export interface Component extends Span {
  text(): string;
  /** The value as bytes: a copy. */
  bytes(): Uint8Array;
}

export interface Element extends Span {
  /** Position in the segment, from 1. */
  readonly number: number;
  /** Nothing at all between its separators. */
  readonly empty: boolean;
  /** The components of the first repetition: one for a simple element, none when it is empty. */
  readonly components: readonly Component[];
  /** One list of components for each repetition; one list when the element is not repeated. */
  readonly repetitions: readonly (readonly Component[])[];
  /** The whole element as text, its separators included. */
  text(): string;
}

export interface Segment extends Span {
  readonly kind: "segment";
  readonly interchange: Interchange;
  /** Number in the interchange: ISA is 1. */
  readonly number: number;
  readonly tag: string;
  readonly elementCount: number;
  /** The elements, the tag excluded. Made on each call. */
  readonly elements: readonly Element[];
  /** Element `n`, from 1, or undefined when the segment is shorter than that. */
  element(n: number): Element | undefined;
  /**
   * The text of component `c` (default 1) of element `n`, in its first repetition. Undefined when
   * there is none: the segment is shorter than that, or the element is empty. Each call reads the element
   * again: to go over many components, take the list of `element(n)` once.
   */
  text(n: number, c?: number): string | undefined;
}

/** What ISA says, without the spaces that fill its fixed widths. */
export interface InterchangeHeader {
  readonly senderQualifier: string;
  readonly sender: string;
  readonly receiverQualifier: string;
  readonly receiver: string;
  /** As written: YYMMDD and HHMM. */
  readonly date: string;
  readonly time: string;
  /** The repetition separator, or the letter that stands in its place in older versions. */
  readonly repetition: string;
  readonly version: string;
  /** As written, with its leading zeros. */
  readonly controlNumber: string;
  readonly acknowledgementRequest: string;
  readonly usage: string;
}

/** The interchange that a segment belongs to. */
export interface Interchange {
  /** Number of the interchange in the file, from 0. */
  readonly index: number;
  /** The whole input. */
  readonly source: Uint8Array;
  readonly delimiters: Delimiters;
  readonly encoding: Encoding;
  readonly isa: Segment;
  readonly header: InterchangeHeader;
  /** Line and column of a byte offset of the input. */
  locate(offset: number): LineColumn;
}

export const DEFAULT_MAX_SEGMENT_BYTES = 256 * 1024;
/** Offsets are kept as signed 32-bit integers. */
const MAX_INPUT_LENGTH = 0x7fff_ffff;

const LF = 0x0a;
const CR = 0x0d;

/** What may follow the last segment up to the end: spaces, tabs, NUL, and the 0x1A of DOS tools. */
function isPadding(byte: number): boolean {
  return (
    byte === 0x20 || byte === 0x09 || byte === 0x00 || byte === 0x1a || byte === LF || byte === CR
  );
}

const isCapital = (byte: number): boolean => byte >= 0x41 && byte <= 0x5a;
const isTagByte = (byte: number): boolean => isCapital(byte) || (byte >= 0x30 && byte <= 0x39);

/** Offsets where `separator` stands between `start` and `end`. */
function cuts(bytes: Uint8Array, start: number, end: number, separator: number): number[] {
  const at: number[] = [];
  for (let i = start; i < end; i++) {
    if (bytes[i] === separator) {
      at.push(i);
    }
  }
  return at;
}

/** The spans that the cuts leave: one more than there are cuts. */
function spans<T>(
  start: number,
  end: number,
  at: readonly number[],
  make: (from: number, to: number) => T,
): T[] {
  const parts: T[] = [];
  let from = start;
  for (const cut of at) {
    parts.push(make(from, cut));
    from = cut + 1;
  }
  parts.push(make(from, end));
  return parts;
}

class ComponentView implements Component {
  readonly #interchange: InterchangeNode;
  readonly start: number;
  readonly end: number;

  constructor(interchange: InterchangeNode, start: number, end: number) {
    this.#interchange = interchange;
    this.start = start;
    this.end = end;
  }

  text(): string {
    const { source, encoding } = this.#interchange;
    return decode(source, this.start, this.end, encoding);
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.#interchange.source.subarray(this.start, this.end));
  }
}

class ElementView implements Element {
  readonly #interchange: InterchangeNode;
  readonly number: number;
  readonly start: number;
  readonly end: number;
  /** The elements of ISA are never cut: two of them hold a separator as their value. */
  readonly #whole: boolean;

  constructor(
    interchange: InterchangeNode,
    number: number,
    start: number,
    end: number,
    whole: boolean,
  ) {
    this.#interchange = interchange;
    this.number = number;
    this.start = start;
    this.end = end;
    this.#whole = whole;
  }

  get empty(): boolean {
    return this.start === this.end;
  }

  get components(): Component[] {
    const { source, delimiters } = this.#interchange;
    let end = this.end;
    if (!this.#whole && delimiters.repetition !== null) {
      const cut = source.subarray(this.start, this.end).indexOf(delimiters.repetition);
      end = cut < 0 ? end : this.start + cut;
    }
    return this.#componentsOf(this.start, end);
  }

  get repetitions(): Component[][] {
    const { source, delimiters } = this.#interchange;
    const at =
      this.#whole || delimiters.repetition === null
        ? []
        : cuts(source, this.start, this.end, delimiters.repetition);
    return spans(this.start, this.end, at, (from, to) => this.#componentsOf(from, to));
  }

  text(): string {
    return decode(this.#interchange.source, this.start, this.end, this.#interchange.encoding);
  }

  #componentsOf(start: number, end: number): Component[] {
    if (start === end) {
      return [];
    }
    const { source, delimiters } = this.#interchange;
    const at = this.#whole ? [] : cuts(source, start, end, delimiters.component);
    return spans(start, end, at, (from, to) => new ComponentView(this.#interchange, from, to));
  }
}

export class SegmentView implements Segment {
  readonly kind = "segment";
  readonly #interchange: InterchangeNode;
  readonly start: number;
  readonly end: number;
  readonly number: number;
  /** Offsets of the separators that open the elements; found once, when an element is asked for. */
  #opens: readonly number[] | null = null;
  #tag: string | null = null;

  constructor(interchange: InterchangeNode, start: number, end: number, number: number) {
    this.#interchange = interchange;
    this.start = start;
    this.end = end;
    this.number = number;
  }

  get interchange(): Interchange {
    return this.#interchange;
  }

  get tag(): string {
    if (this.#tag === null) {
      const bytes = this.#interchange.source;
      const length = isTagByte(bytes[this.start + 2] as number) ? 3 : 2;
      this.#tag = String.fromCharCode(...bytes.subarray(this.start, this.start + length));
    }
    return this.#tag;
  }

  get elementCount(): number {
    return this.#separators().length;
  }

  get elements(): Element[] {
    return this.#separators().map((_open, i) => this.#elementAt(i));
  }

  element(n: number): Element | undefined {
    return Number.isInteger(n) && n >= 1 && n <= this.elementCount
      ? this.#elementAt(n - 1)
      : undefined;
  }

  text(n: number, c = 1): string | undefined {
    return this.element(n)?.components[c - 1]?.text();
  }

  #separators(): readonly number[] {
    this.#opens ??= cuts(
      this.#interchange.source,
      this.start,
      this.end - 1,
      this.#interchange.delimiters.element,
    );
    return this.#opens;
  }

  #elementAt(i: number): Element {
    const opens = this.#separators();
    return new ElementView(
      this.#interchange,
      i + 1,
      (opens[i] as number) + 1,
      opens[i + 1] ?? this.end - 1,
      this.number === 1,
    );
  }
}

export class InterchangeNode implements Interchange {
  readonly index: number;
  readonly source: Uint8Array;
  readonly delimiters: Delimiters;
  readonly encoding: Encoding;
  readonly isa: Segment;
  readonly #lines: LineIndex;
  #header: InterchangeHeader | null = null;

  constructor(
    index: number,
    source: Uint8Array,
    delimiters: Delimiters,
    encoding: Encoding,
    isaStart: number,
    lines: LineIndex,
  ) {
    this.index = index;
    this.source = source;
    this.delimiters = delimiters;
    this.encoding = encoding;
    this.#lines = lines;
    this.isa = new SegmentView(this, isaStart, isaStart + ISA_LENGTH, 1);
  }

  get header(): InterchangeHeader {
    const text = (n: number): string => (this.isa.element(n) as Element).text().trim();
    this.#header ??= {
      senderQualifier: text(5),
      sender: text(6),
      receiverQualifier: text(7),
      receiver: text(8),
      date: text(9),
      time: text(10),
      repetition: text(11),
      version: text(12),
      controlNumber: text(13),
      acknowledgementRequest: text(14),
      usage: text(15),
    };
    return this.#header;
  }

  locate(offset: number): LineColumn {
    return this.#lines.locate(offset);
  }
}

/** Whether the text of ISA's element `n` is one of the delimiters, and not a value. */
export function holdsDelimiter(element: number, delimiters: Delimiters): boolean {
  return (
    element === ISA_COMPONENT || (element === ISA_REPETITION && delimiters.repetition !== null)
  );
}

/** Checked by tag, not by `instanceof`, so that a Uint8Array from another realm passes. */
function checkInput(bytes: Uint8Array): void {
  if (
    !ArrayBuffer.isView(bytes) ||
    Object.prototype.toString.call(bytes) !== "[object Uint8Array]"
  ) {
    throw new TypeError("bytes must be a Uint8Array (a Node.js Buffer is one)");
  }
  if (bytes.length > MAX_INPUT_LENGTH) {
    throw new RangeError("the input is 2 GiB or more, which 32-bit offsets cannot address");
  }
}

/**
 * Every segment of a file, one at a time and in order, ISA and IEA among them.
 *
 * ```ts
 * for (const segment of readSegments(bytes)) {
 *   segment.tag; // "GS"
 *   segment.text(2); // its second element, or undefined
 * }
 * ```
 *
 * What it does:
 *
 * - reads the delimiters of each interchange from its ISA, so that a file may hold several
 *   interchanges that do not use the same ones;
 * - skips CR and LF between segments, a UTF-8 byte order mark at the start, and, after the last
 *   segment, padding up to the end of the file: spaces, tabs, NUL bytes and 0x1A;
 * - takes an ISA for the start of an interchange even when the one before it has no IEA;
 * - stops with an {@link X12ReadError} when it cannot go on. Every segment before the error has been
 *   delivered by then: a loop that stops early never sees it.
 *
 * The input is not copied, and must not change while it is read.
 */
export function readSegments(
  bytes: Uint8Array,
  options: ReadOptions = {},
): Generator<Segment, void, undefined> {
  checkInput(bytes);
  const encoding = encodingOf(options.encoding);
  const maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES;
  if (!Number.isInteger(maxSegmentBytes) || maxSegmentBytes < ISA_LENGTH) {
    throw new RangeError(
      `maxSegmentBytes must be an integer of at least ${ISA_LENGTH}, not ${maxSegmentBytes}`,
    );
  }
  return new Reader(bytes, encoding, maxSegmentBytes).read();
}

class Reader {
  readonly #bytes: Uint8Array;
  readonly #encoding: Encoding;
  readonly #maxSegmentBytes: number;
  readonly #lines: LineIndex;
  #pos: number;
  #interchange: InterchangeNode | null = null;
  /** Number of the last segment read in the interchange. */
  #number = 0;
  /** An ISA must come next: the file starts, or an IEA was read. */
  #closed = true;

  constructor(bytes: Uint8Array, encoding: Encoding, maxSegmentBytes: number) {
    this.#bytes = bytes;
    this.#encoding = encoding;
    this.#maxSegmentBytes = maxSegmentBytes;
    this.#lines = new LineIndex(bytes);
    this.#pos = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  }

  *read(): Generator<Segment, void, undefined> {
    const bytes = this.#bytes;
    for (;;) {
      while (bytes[this.#pos] === LF || bytes[this.#pos] === CR) {
        this.#pos++;
      }
      if (this.#pos >= bytes.length && this.#interchange !== null) {
        return;
      }
      if (this.#interchange !== null && this.#paddingEnd() === bytes.length) {
        return;
      }
      const segment = this.#startsInterchange() ? this.#isa() : this.#segment();
      this.#pos = segment.end;
      this.#number = segment.number;
      this.#closed = segment.tag === "IEA";
      yield segment;
    }
  }

  /** Where the padding that starts here ends; the position itself when there is none. */
  #paddingEnd(): number {
    const bytes = this.#bytes;
    let at = this.#pos;
    while (at < bytes.length && isPadding(bytes[at] as number)) {
      at++;
    }
    return at;
  }

  /** Whether ISA is next. Where nothing else can stand, anything else stops the reader. */
  #startsInterchange(): boolean {
    const bytes = this.#bytes;
    const at = this.#pos;
    const isIsa = bytes[at] === 0x49 && bytes[at + 1] === 0x53 && bytes[at + 2] === 0x41;
    if (!this.#closed) {
      // "ISA1*" is a tag of four characters, which is a mistake of its own.
      const after = bytes[at + 3];
      return isIsa && (after === undefined || !isTagByte(after));
    }
    if (isIsa) {
      return true;
    }
    const left = String.fromCharCode(...bytes.subarray(at, at + 3));
    if (left.length > 0 && left.length < 3 && "ISA".startsWith(left)) {
      throw this.#stop(
        X12ReadErrorCode.UnexpectedEndOfFile,
        "The file ends in the tag of an ISA segment",
        bytes.length,
        1,
      );
    }
    if (at >= bytes.length) {
      throw this.#stop(
        X12ReadErrorCode.MissingIsa,
        "The file holds no interchange: there is nothing in it but line breaks, if anything",
        at,
        1,
      );
    }
    if (this.#interchange === null) {
      throw this.#stop(
        X12ReadErrorCode.MissingIsa,
        `The file does not start with an ISA segment, but with ${describeByte(bytes[at] as number)}`,
        at,
        1,
      );
    }
    // Padding can be at the end of the file only. What comes after it is at fault, unless that is
    // the ISA that had to come: then the padding is.
    const next = this.#paddingEnd();
    const beforeIsa = bytes[next] === 0x49 && bytes[next + 1] === 0x53 && bytes[next + 2] === 0x41;
    const fault = beforeIsa ? at : next;
    throw this.#stop(
      X12ReadErrorCode.MissingIsa,
      `After the IEA segment of interchange ${this.#interchange.index + 1} the file goes on with ${describeByte(bytes[fault] as number)}, where only ${
        beforeIsa
          ? "line breaks can stand before the next ISA segment"
          : "the ISA segment of another interchange can be"
      }`,
      fault,
      1,
    );
  }

  #isa(): Segment {
    const reading = readIsa(this.#bytes, this.#pos);
    if (!reading.ok) {
      throw this.#stop(
        reading.truncated ? X12ReadErrorCode.UnexpectedEndOfFile : X12ReadErrorCode.InvalidIsa,
        reading.truncated
          ? `The file ends inside the ISA segment: ${reading.reason}`
          : `The ISA segment cannot be read: ${reading.reason}`,
        reading.offset,
        1,
        "ISA",
        reading.element,
      );
    }
    this.#interchange = new InterchangeNode(
      this.#interchange === null ? 0 : this.#interchange.index + 1,
      this.#bytes,
      reading.delimiters,
      this.#encoding,
      this.#pos,
      this.#lines,
    );
    return this.#interchange.isa;
  }

  /** A segment other than ISA: a tag, then everything up to the terminator. */
  #segment(): Segment {
    const bytes = this.#bytes;
    const start = this.#pos;
    const interchange = this.#interchange as InterchangeNode;
    const { element, terminator } = interchange.delimiters;
    const number = this.#number + 1;
    let length = 0;
    while (
      length < 3 &&
      (length === 0
        ? isCapital(bytes[start] as number)
        : isTagByte(bytes[start + length] as number))
    ) {
      length++;
    }
    const tag = length < 2 ? null : String.fromCharCode(...bytes.subarray(start, start + length));
    const after = bytes[start + length];
    if (after === undefined) {
      throw this.#stop(
        X12ReadErrorCode.UnexpectedEndOfFile,
        `The file ends in the tag of segment ${number}`,
        bytes.length,
        number,
        tag,
      );
    }
    if (tag === null || (after !== element && after !== terminator)) {
      throw this.#stop(
        X12ReadErrorCode.InvalidSegmentTag,
        `Segment ${number} does not start with a valid tag: a tag is a capital letter and one or two capital letters or digits, followed by the element separator ${describeByte(element)} or the segment terminator ${describeByte(terminator)}, but found ${describeByte(after)}`,
        start + length,
        number,
      );
    }
    // One that is not found stops the reader, so the file is searched to its end once at most.
    const found = bytes.indexOf(terminator, start);
    if (found >= 0 && found - start < this.#maxSegmentBytes) {
      return new SegmentView(interchange, start, found + 1, number);
    }
    if (bytes.length - start > this.#maxSegmentBytes) {
      throw this.#stop(
        X12ReadErrorCode.SegmentTooLarge,
        `The ${tag} segment is longer than maxSegmentBytes (${this.#maxSegmentBytes} bytes): raise it if the segment really is that long, or check that the segments end with ${describeByte(terminator)}, the terminator that ISA declares`,
        start,
        number,
        tag,
      );
    }
    throw this.#stop(
      X12ReadErrorCode.UnexpectedEndOfFile,
      `The file ends inside the ${tag} segment (segment ${number}): the segment terminator ${describeByte(terminator)} is missing`,
      bytes.length,
      number,
      tag,
    );
  }

  #stop(
    code: X12ReadErrorCode,
    detail: string,
    offset: number,
    segment: number,
    tag: string | null = null,
    element: number | null = null,
  ): X12ReadError {
    // Where an ISA must come, or has come, the problem is in the interchange it opens.
    const opens = this.#closed || tag === "ISA";
    return new X12ReadError(code, detail, {
      offset,
      ...this.#lines.locate(offset),
      interchange: (this.#interchange?.index ?? -1) + (opens ? 1 : 0),
      segment,
      tag,
      element,
    });
  }
}
