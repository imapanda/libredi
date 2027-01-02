import {
  DEFAULT_DELIMITERS,
  type Delimiters,
  delimitersProblem,
  elementName,
  ISA_FIELDS,
  ISA_REPETITION,
} from "./delimiters.ts";
import { characterLength, type Encoding, encode, encodingOf, findNotText } from "./encoding.ts";
import {
  describeByte,
  X12ReadError,
  X12ReadErrorCode,
  X12WriteError,
  X12WriteErrorCode,
} from "./errors.ts";
import {
  type Component,
  type Element,
  holdsDelimiter,
  type Interchange,
  type ReadOptions,
  readSegments,
  type Segment,
} from "./segments.ts";
import type { TransactionSet } from "./transaction-sets.ts";

/*
 * Writing X12: two ways, for two jobs.
 *
 * - `serialize` writes what was read: the bytes of a segment or of a transaction set, as they are in
 *   the file.
 * - `serializeData` writes an interchange described as plain data, and `readInterchanges` reads a file
 *   as such data. Both directions keep every element, empty ones included, so that data that was read
 *   and not changed is written as the same bytes.
 *
 * Neither knows what a segment means. X12 has no escape character, so a value that holds one of the
 * delimiters cannot be written: it is refused, never changed.
 */

/** A value: text, which is encoded, or bytes, which are written as they are. */
export type ValueData = string | Uint8Array;

/**
 * One element: a value, a list of components (a composite), or `{ repetitions }` with one list of
 * components for each. Empty is `""` or `[]`.
 */
export type ElementData =
  ValueData | readonly ValueData[] | { readonly repetitions: readonly (readonly ValueData[])[] };

export interface SegmentData {
  readonly tag: string;
  /** The elements, the tag excluded. */
  readonly elements?: readonly ElementData[];
}

/** A whole interchange, as data. */
export interface InterchangeData {
  /**
   * The segments in order, ISA first. ISA has its 16 elements; they are filled to their widths, with
   * zeros in front for the control number and spaces behind for the others.
   */
  readonly segments: readonly SegmentData[];
  /**
   * Default `*`, `:`, `^` and `~`. They are what ISA declares, whatever its data says: its sixteenth
   * element is written with the component separator, and its eleventh with the repetition separator.
   * Without one (`null`) the eleventh element is the one of the data, a letter in older versions.
   */
  readonly delimiters?: Delimiters;
  /** CR and LF written after every segment. Default: none. */
  readonly lineBreak?: string;
  /** Default `utf-8`. */
  readonly encoding?: Encoding;
  /** Write a UTF-8 byte order mark first. Default false. */
  readonly bom?: boolean;
}

export interface SerializeOptions {
  /** Refuse a value that has a control character or is not in the encoding. Default true. */
  readonly checkCharacters?: boolean;
  /** Most bytes to write. Default 512 MiB. The memory used is up to three times what is written. */
  readonly maxBytes?: number;
}

export interface ReadInterchangesOptions extends ReadOptions {
  /** `text` (default) decodes the values; `bytes` keeps them exactly, even when they are not text. */
  readonly values?: "text" | "bytes";
  /**
   * Most values to keep: data costs many times the bytes it comes from. Default 1,000,000 elements
   * and components, which is a file of about 10 MB.
   */
  readonly maxValues?: number;
}

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_VALUES = 1_000_000;
const MAX_LINE_BREAK = 16;
const TAG = /^[A-Z][A-Z0-9]{1,2}$/;
const BOM = Uint8Array.of(0xef, 0xbb, 0xbf);

/** The bytes of a segment or a transaction set as they were read. A copy. */
export function serialize(item: Segment | TransactionSet): Uint8Array {
  return new Uint8Array(item.interchange.source.subarray(item.start, item.end));
}

// --- File to data -----------------------------------------------------------------------------

/** The line break that follows a segment, up to 16 characters of it. */
function lineBreakAt(source: Uint8Array, offset: number): string {
  let end = offset;
  while (end - offset < MAX_LINE_BREAK && (source[end] === 0x0a || source[end] === 0x0d)) {
    end++;
  }
  return String.fromCharCode(...source.subarray(offset, end));
}

/**
 * Reads a file as data, one item for each interchange, to edit and write with
 * {@link serializeData}. The line break is the one after ISA; a file that mixes line breaks, or has
 * something after its last segment, is written with one line break and nothing after it.
 */
export function readInterchanges(
  bytes: Uint8Array,
  options: ReadInterchangesOptions = {},
): InterchangeData[] {
  const maxValues = options.maxValues ?? DEFAULT_MAX_VALUES;
  if (!Number.isInteger(maxValues) || maxValues < 1) {
    throw new RangeError(`maxValues must be a positive integer, not ${maxValues}`);
  }
  const asBytes = options.values === "bytes";
  const interchanges: InterchangeData[] = [];
  let segments: SegmentData[] = [];
  let current: Interchange | null = null;
  let values = 0;

  for (const segment of readSegments(bytes, options)) {
    if (segment.interchange !== current) {
      current = segment.interchange;
      segments = [];
      interchanges.push({
        segments,
        delimiters: current.delimiters,
        lineBreak: lineBreakAt(bytes, segment.end),
        encoding: current.encoding,
        bom: current.index === 0 && BOM.every((byte, i) => bytes[i] === byte),
      });
    }
    // Counted before anything is made: one segment can hold a million of them.
    values += 1 + separatorsIn(segment);
    if (values > maxValues) {
      throw new X12ReadError(
        X12ReadErrorCode.TooManyValues,
        `The file has more than maxValues (${maxValues}) elements and components by the time it reaches this segment: read a file this size with readTransactionSets, or raise maxValues`,
        {
          offset: segment.start,
          ...current.locate(segment.start),
          interchange: current.index,
          segment: segment.number,
          tag: segment.tag,
          element: null,
        },
      );
    }
    const elements = segment.elements.map((element) =>
      dataOf(element, (component) =>
        asBytes ? component.bytes() : textOf(component, element, segment),
      ),
    );
    segments.push({ tag: segment.tag, elements });
  }
  return interchanges;
}

function separatorsIn(segment: Segment): number {
  const { source, delimiters } = segment.interchange;
  let count = 0;
  for (let i = segment.start; i < segment.end; i++) {
    const byte = source[i];
    if (
      byte === delimiters.element ||
      byte === delimiters.component ||
      byte === delimiters.repetition
    ) {
      count++;
    }
  }
  return count;
}

/**
 * A value as text that is written back as the same bytes. Decoding puts U+FFFD in the place of a byte that
 * is not text, which would change the value without a word.
 */
function textOf(component: Component, element: Element, segment: Segment): string {
  const text = component.text();
  const { encoding, source } = segment.interchange;
  const at = text.includes("\uFFFD")
    ? findNotText(source, component.start, component.end, encoding)
    : -1;
  if (at >= 0) {
    throw new X12ReadError(
      X12ReadErrorCode.NotText,
      `A value holds ${describeByte(source[at] as number)}, which is not ${encoding}: read the file with the encoding it is in, or its values as bytes`,
      {
        offset: at,
        ...segment.interchange.locate(at),
        interchange: segment.interchange.index,
        segment: segment.number,
        tag: segment.tag,
        element: element.number,
      },
    );
  }
  return text;
}

function dataOf(element: Element, read: (component: Component) => ValueData): ElementData {
  const repetitions = element.repetitions.map((components) => components.map(read));
  return repetitions.length > 1 ? { repetitions } : (repetitions[0] as ValueData[]);
}

// --- Data to file -----------------------------------------------------------------------------

/** By tag and not by `instanceof`, which a Uint8Array from another realm is not. */
const isValue = (value: unknown): value is ValueData =>
  typeof value === "string" ||
  (ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === "[object Uint8Array]");

/**
 * The repetitions of an element. What comes from JSON can be anything, whatever its type says: a number in
 * the place of a text would be written as nothing.
 */
function repetitionsOf(element: ElementData, writer: Writer): readonly (readonly ValueData[])[] {
  if (isValue(element)) {
    return [[element]];
  }
  const repetitions: unknown = Array.isArray(element)
    ? [element]
    : (element as { readonly repetitions?: unknown } | null)?.repetitions;
  if (
    !Array.isArray(repetitions) ||
    !repetitions.every((components) => Array.isArray(components) && components.every(isValue))
  ) {
    throw writer.error(
      X12WriteErrorCode.InvalidValue,
      "An element must be a text, bytes, a list of them, or `repetitions` with a list of such lists",
    );
  }
  return repetitions as readonly (readonly ValueData[])[];
}

class Writer {
  #bytes = new Uint8Array(1024);
  #length = 0;
  readonly #encoding: Encoding;
  readonly #check: boolean;
  readonly #max: number;
  /** 1 for a byte that is a delimiter, and that no value can hold. */
  readonly #special = new Uint8Array(256);
  #segment = 0;
  #tag: string | null = null;
  #element: number | null = null;
  #component: number | null = null;

  constructor(delimiters: Delimiters, encoding: Encoding, check: boolean, max: number) {
    this.#encoding = encoding;
    this.#check = check;
    this.#max = max;
    for (const byte of Object.values(delimiters) as (number | null)[]) {
      if (byte !== null) {
        this.#special[byte] = 1;
      }
    }
  }

  /** Where the data being written is, for an error. */
  at(element: number | null, component: number | null): void {
    this.#element = element;
    this.#component = component;
  }

  segment(number: number, tag: string): void {
    this.#segment = number;
    this.#tag = tag;
    this.at(null, null);
  }

  error(code: X12WriteErrorCode, detail: string): X12WriteError {
    return new X12WriteError(code, detail, {
      segment: this.#segment,
      tag: this.#tag,
      element: this.#element,
      component: this.#component,
    });
  }

  /** Makes room for `extra` more bytes. Stops, before it allocates, when they are over the limit. */
  #room(extra: number): void {
    const length = this.#length + extra;
    if (length > this.#max) {
      throw this.error(
        X12WriteErrorCode.OutputTooLarge,
        `The output is larger than maxBytes (${this.#max} bytes); raise maxBytes, or write fewer transaction sets in an interchange`,
      );
    }
    if (length > this.#bytes.length) {
      const grown = new Uint8Array(Math.max(length, Math.min(this.#bytes.length * 2, this.#max)));
      grown.set(this.#bytes.subarray(0, this.#length));
      this.#bytes = grown;
    }
  }

  byte(value: number): void {
    this.#room(1);
    this.#bytes[this.#length++] = value;
  }

  raw(bytes: Uint8Array): void {
    this.#room(bytes.length);
    this.#bytes.set(bytes, this.#length);
    this.#length += bytes.length;
  }

  /** A tag, or anything else known to be ASCII. */
  ascii(text: string): void {
    this.#room(text.length);
    for (let i = 0; i < text.length; i++) {
      this.#bytes[this.#length++] = text.charCodeAt(i);
    }
  }

  /** A value, once it is known that a reader gives it back. */
  value(value: ValueData): void {
    // Most values are plain ASCII, and need no copy of their own.
    if (typeof value === "string" && this.#isPlain(value)) {
      this.ascii(value);
    } else {
      this.raw(this.encoded(value));
    }
  }

  #isPlain(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x20 || code >= 0x7f || this.#special[code] === 1) {
        return false;
      }
    }
    return true;
  }

  /** The bytes of a value, checked. `check` is for the characters; a delimiter is always refused. */
  encoded(value: ValueData, check = this.#check): Uint8Array {
    let bytes: Uint8Array;
    if (typeof value === "string") {
      const result = encode(value, this.#encoding);
      if (typeof result === "number") {
        const code = (value.codePointAt(result) as number).toString(16).toUpperCase();
        throw this.error(
          X12WriteErrorCode.InvalidCharacter,
          `The character U+${code.padStart(4, "0")} cannot be written in ${this.#encoding}`,
        );
      }
      bytes = result;
    } else {
      bytes = value;
    }
    for (let i = 0; i < bytes.length; ) {
      const byte = bytes[i] as number;
      if (this.#special[byte] === 1) {
        throw this.error(
          X12WriteErrorCode.DelimiterInValue,
          `The value holds ${describeByte(byte)}, which is a delimiter of this interchange, and X12 has no escape character: change the value, or use other delimiters`,
        );
      }
      const length = characterLength(bytes, i, bytes.length, this.#encoding);
      if (length < 0 && check) {
        throw this.error(
          X12WriteErrorCode.InvalidCharacter,
          `The value holds ${describeByte(byte)}, which is a control character or is not ${this.#encoding}`,
        );
      }
      i += Math.abs(length);
    }
    return bytes;
  }

  done(): Uint8Array {
    return this.#bytes.slice(0, this.#length);
  }
}

/**
 * Writes an interchange described as data. Every element is written, trailing empty ones included;
 * nothing is added, trimmed or changed but the widths and the delimiters of ISA. Throws an
 * {@link X12WriteError} for data that could not be read back as it is.
 */
export function serializeData(data: InterchangeData, options: SerializeOptions = {}): Uint8Array {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError(`maxBytes must be a positive integer, not ${maxBytes}`);
  }
  const delimiters = data.delimiters ?? DEFAULT_DELIMITERS;
  const lineBreak = data.lineBreak ?? "";
  const writer = new Writer(
    delimiters,
    encodingOf(data.encoding),
    options.checkCharacters ?? true,
    maxBytes,
  );
  const problem = delimitersProblem(delimiters);
  if (problem !== null) {
    throw writer.error(
      X12WriteErrorCode.InvalidDelimiters,
      `The delimiters could not be read back: ${problem.reason}`,
    );
  }
  if (!/^[\r\n]*$/.test(lineBreak)) {
    throw writer.error(
      X12WriteErrorCode.InvalidLineBreak,
      "The line break must be made of CR and LF only, since a reader skips nothing else between segments",
    );
  }
  if (data.segments[0]?.tag !== "ISA") {
    throw writer.error(
      X12WriteErrorCode.MissingIsa,
      "The first segment must be ISA, which tells a reader what the delimiters are",
    );
  }

  const after = Uint8Array.of(
    delimiters.terminator,
    ...Array.from(lineBreak, (character) => character.charCodeAt(0)),
  );
  if (data.bom === true) {
    writer.raw(BOM);
  }
  data.segments.forEach((segment, index) => {
    writer.segment(index + 1, segment.tag);
    if (
      typeof segment.tag !== "string" ||
      !TAG.test(segment.tag) ||
      (segment.tag === "ISA" && index > 0)
    ) {
      throw writer.error(
        X12WriteErrorCode.InvalidTag,
        segment.tag === "ISA"
          ? "A second ISA starts another interchange: write each interchange on its own"
          : "A tag is a capital letter and one or two capital letters or digits",
      );
    }
    if (data.segments[index - 1]?.tag === "IEA") {
      throw writer.error(
        X12WriteErrorCode.InvalidTag,
        "IEA ends the interchange, and nothing can follow it: a reader would refuse the file",
      );
    }
    writer.ascii(segment.tag);
    if (index === 0) {
      writeIsa(segment, delimiters, writer);
    } else {
      writeElements(segment, delimiters, writer);
    }
    writer.raw(after);
  });
  return writer.done();
}

function writeElements(segment: SegmentData, delimiters: Delimiters, writer: Writer): void {
  segment.elements?.forEach((element, e) => {
    writer.at(e + 1, null);
    writer.byte(delimiters.element);
    if (isValue(element)) {
      writer.at(e + 1, 1);
      writer.value(element);
      return;
    }
    repetitionsOf(element, writer).forEach((components, r) => {
      if (r > 0) {
        writer.at(e + 1, null);
        if (delimiters.repetition === null) {
          throw writer.error(
            X12WriteErrorCode.RepetitionNotAllowed,
            "The element is repeated, and the delimiters have no repetition separator",
          );
        }
        writer.byte(delimiters.repetition);
      }
      components.forEach((value, c) => {
        writer.at(e + 1, c + 1);
        if (c > 0) {
          writer.byte(delimiters.component);
        }
        writer.value(value);
      });
    });
  });
}

/** Position of the control number in ISA: a number, filled with zeros in front. */
const ISA_CONTROL_NUMBER = 13;

function writeIsa(segment: SegmentData, delimiters: Delimiters, writer: Writer): void {
  const elements = segment.elements ?? [];
  if (elements.length !== ISA_FIELDS.length) {
    throw writer.error(
      X12WriteErrorCode.InvalidIsa,
      `ISA has ${ISA_FIELDS.length} elements, and the data has ${elements.length}`,
    );
  }
  ISA_FIELDS.forEach(({ width, name }, i) => {
    const element = i + 1;
    writer.at(element, null);
    writer.byte(delimiters.element);
    if (holdsDelimiter(element, delimiters)) {
      writer.byte(
        element === ISA_REPETITION ? (delimiters.repetition as number) : delimiters.component,
      );
      return;
    }
    const components = repetitionsOf(elements[i] as ElementData, writer)[0] ?? [];
    if (components.length > 1) {
      throw writer.error(
        X12WriteErrorCode.InvalidIsa,
        `${elementName("ISA", element)} (${name}) is a simple value, and the data has a composite`,
      );
    }
    // Always checked: a line break inside ISA makes the whole file unreadable.
    const value = writer.encoded(components[0] ?? "", true);
    if (value.length > width) {
      throw writer.error(
        X12WriteErrorCode.ValueTooLong,
        `${elementName("ISA", element)} (${name}) takes ${width} bytes, and the value has ${value.length}`,
      );
    }
    if (element === ISA_REPETITION && !/^[A-Za-z0-9 ]?$/.test(String.fromCharCode(...value))) {
      throw writer.error(
        X12WriteErrorCode.InvalidDelimiters,
        `${elementName("ISA", element)} holds ${describeByte(value[0] as number)}, which a reader would take for a repetition separator: give it in the delimiters, or write a letter`,
      );
    }
    const filler = new Uint8Array(width - value.length).fill(
      element === ISA_CONTROL_NUMBER ? 0x30 : 0x20,
    );
    writer.raw(element === ISA_CONTROL_NUMBER ? filler : value);
    writer.raw(element === ISA_CONTROL_NUMBER ? value : filler);
  });
}
