import { CODE_PAGES } from "./code-pages.ts";
import { FormatError, type Position } from "./errors.ts";
import { runningTotal } from "./positions.ts";

/** The encodings of one byte per character. */
type SingleByte = keyof typeof CODE_PAGES;
export type TextEncoding = "utf-8" | "utf-16le" | SingleByte;

/** Whether an encoding has every character, and a byte order mark. */
export const isUnicode = (encoding: TextEncoding): encoding is "utf-8" | "utf-16le" =>
  encoding === "utf-8" || encoding === "utf-16le";

/** Text decoded from a file, and how to find the byte of one of its characters. */
export interface DecodedText {
  text: string;
  /** Byte offset in the file of the UTF-16 index `index` of `text`. */
  offsetOf(index: number): number;
}

const BOM = [0xef, 0xbb, 0xbf];

/** Where a byte is no character. */
const NONE = 0xffff;

/**
 * The character of each byte where an encoding differs from ISO-8859-1, which gives each byte the
 * character of the same number. Few in the encodings of Western Europe, which is what makes reading
 * them fast.
 */
const DIFFERENT = perPage((page) => {
  const codes = [...page].map((char, index) => [0x80 + index, char.charCodeAt(0)] as const);
  return new Map(codes.filter(([byte, code]) => byte !== code));
});

/** The byte of each character above U+007F, where it is not its code point. */
const BYTES = perPage((_page, encoding) => inverse(DIFFERENT[encoding]));

/** The character of every byte, ASCII included. */
const TABLES = perPage((page) =>
  Uint16Array.from({ length: 256 }, (_, byte) =>
    byte < 0x80 ? byte : page.charCodeAt(byte - 0x80),
  ),
);

function perPage<T>(make: (page: string, encoding: SingleByte) => T): Record<SingleByte, T> {
  const pages = Object.entries(CODE_PAGES) as [SingleByte, string][];
  return Object.fromEntries(
    pages.map(([encoding, page]) => [encoding, make(page, encoding)]),
  ) as Record<SingleByte, T>;
}

/** The texts whose bytes are a byte order mark, such as "ÿþ" in Western Europe: see refuseBomLike. */
const MARKS = perPage((page) =>
  [BOM, [0xff, 0xfe], [0xfe, 0xff]]
    .map((mark) => mark.map((byte) => page[byte - 0x80]).join(""))
    .filter((text) => !text.includes(String.fromCharCode(NONE))),
);

/** Which encoding a file is often in when it holds a byte that one of ISO does not have. */
const INSTEAD: Partial<Record<SingleByte, string>> = {
  "iso-8859-1": "windows-1252",
  "iso-8859-15": "windows-1252",
  "iso-8859-2": "windows-1250",
  "iso-8859-7": "windows-1253",
  "iso-8859-9": "windows-1254",
};

function inverse(table: ReadonlyMap<number, number>): Map<number, number> {
  return new Map([...table].flatMap(([byte, code]) => (code === NONE ? [] : [[code, byte]])));
}

const hasBom = (bytes: Uint8Array) => BOM.every((byte, index) => bytes[index] === byte);

/** What starts a file in UTF-16, with the low or the high byte of each character first. */
const startsLow = (bytes: Uint8Array) => bytes[0] === 0xff && bytes[1] === 0xfe;
const startsHigh = (bytes: Uint8Array) => bytes[0] === 0xfe && bytes[1] === 0xff;

const NUL = "holds a NUL character, which no text file has: it may be in utf-16le";
const HIGH_FIRST =
  "is in UTF-16 with the high byte first (UTF-16BE): export it in utf-8, or in utf-16le";

/** First byte at which `bytes` stops being valid UTF-8 (they are known not to be). */
function firstInvalidUtf8(bytes: Uint8Array): number {
  // A streaming decoder accepts every valid prefix, so the longest accepted prefix is found by
  // bisection, with a dozen passes instead of a hand-written UTF-8 validator.
  const accepts = (length: number) => {
    try {
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length), {
        stream: true,
      });
      return true;
    } catch {
      return false;
    }
  };
  if (accepts(bytes.length)) {
    // Only the end is cut, in the middle of a character: point at its first byte.
    let start = bytes.length - 1;
    while (start > 0 && ((bytes[start] as number) & 0xc0) === 0x80) start--;
    return start;
  }
  let good = 0; // longest prefix known to be accepted
  let bad = bytes.length; // shortest prefix known to be refused
  while (bad - good > 1) {
    const middle = Math.floor((good + bad) / 2);
    if (accepts(middle)) good = middle;
    else bad = middle;
  }
  // The decoder notices a broken sequence at the byte that breaks it: point at its first byte.
  for (let start = good - 1; start >= 0 && start >= good - 3; start--) {
    const byte = bytes[start] as number;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return start + length > good ? start : good;
  }
  return good;
}

/** Decodes a whole file. Refuses, with its byte offset, any byte the encoding does not define. */
export function decode(bytes: Uint8Array, encoding: TextEncoding, file?: string): DecodedText {
  const where = (offset: number) => (file === undefined ? { offset } : { file, offset });
  if (startsHigh(bytes)) throw new FormatError(HIGH_FIRST, where(0));
  if (encoding === "utf-16le") return decodeUtf16(bytes, where);
  if (startsLow(bytes)) {
    throw new FormatError(
      `starts with the byte order mark of UTF-16, but the format says ${encoding}: it may be in utf-16le`,
      where(0),
    );
  }
  if (encoding === "utf-8") {
    const start = hasBom(bytes) ? BOM.length : 0;
    const body = bytes.subarray(start);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
    } catch {
      throw new FormatError("is not valid UTF-8", where(start + firstInvalidUtf8(body)));
    }
    const bytesBefore = runningTotal(text, (part) => Buffer.byteLength(part, "utf8"));
    const offsetOf = (index: number) => start + bytesBefore(index);
    const nul = text.indexOf("\0");
    if (nul >= 0) throw new FormatError(NUL, where(offsetOf(nul)));
    return { text, offsetOf };
  }
  if (hasBom(bytes)) {
    throw new FormatError(
      `starts with a UTF-8 byte order mark, but the format says ${encoding}`,
      where(0),
    );
  }
  const table = TABLES[encoding];
  const offsetOf = (index: number) => index;
  // Most files of Western Europe have none of the characters that their encoding changes: they are
  // read as they are, in strings of one byte per character.
  let same = true;
  for (let offset = 0; offset < bytes.length; offset++) {
    const byte = bytes[offset] as number;
    if (byte === 0) throw new FormatError(NUL, where(offset));
    if (table[byte] !== byte) same = false;
  }
  if (same) {
    const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { text: file.toString("latin1"), offsetOf };
  }
  // One table and one pass: a replacement for each character would keep them all until the end, some
  // 25 times the size of a file in Greek or Cyrillic.
  const codes = new Uint16Array(bytes.length);
  for (let offset = 0; offset < bytes.length; offset++) {
    const byte = bytes[offset] as number;
    const code = table[byte] as number;
    if (code === NONE) {
      const instead = INSTEAD[encoding];
      const hint = instead === undefined ? "" : `: the file may be in ${instead} or utf-8`;
      throw new FormatError(
        `byte 0x${byte.toString(16).toUpperCase()} is not a character in ${encoding}${hint}`,
        where(offset),
      );
    }
    codes[offset] = code;
  }
  return { text: Buffer.from(codes.buffer).toString("utf16le"), offsetOf };
}

/** Decodes a file in UTF-16 with the low byte first, which Windows programs call Unicode. */
function decodeUtf16(bytes: Uint8Array, where: (offset: number) => Position): DecodedText {
  const start = startsLow(bytes) ? 2 : 0;
  if (bytes.length % 2 !== 0) {
    throw new FormatError("ends in the middle of a character of UTF-16", where(bytes.length - 1));
  }
  // Any two bytes are a character of UTF-16. A line end, a separator or a digit has a zero byte:
  // a file without one is in another encoding, and would be read as one long line of ideograms.
  if (start === 0 && bytes.length > 0 && !bytes.includes(0)) {
    throw new FormatError(
      "is not in UTF-16: none of its characters is one of ASCII, such as a digit or a line end",
      where(0),
    );
  }
  const body = Buffer.from(bytes.buffer, bytes.byteOffset + start, bytes.byteLength - start);
  const text = body.toString("utf16le");
  const offsetOf = (index: number) => start + 2 * index;
  const bad = firstUnencodable(text, "utf-16le");
  if (bad >= 0) {
    throw new FormatError(
      `holds ${describeCharacter(text, bad)}, which no text file has`,
      where(offsetOf(bad)),
    );
  }
  return { text, offsetOf };
}

/** Index of the first character of `text` that `encoding` cannot write, or -1. */
export function firstUnencodable(text: string, encoding: TextEncoding): number {
  const nul = text.indexOf("\0");
  if (isUnicode(encoding)) {
    if (text.isWellFormed()) return nul;
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      if (code === 0) return index;
      if (code < 0xd800 || code > 0xdfff) continue;
      const next = text.charCodeAt(index + 1);
      if (code > 0xdbff || !(next >= 0xdc00 && next <= 0xdfff)) return index;
      index++;
    }
    return -1;
  }
  for (let index = 0; index < text.length; index++) {
    if (singleByte(text.charCodeAt(index), encoding) === undefined) return index;
  }
  return -1;
}

/** Why an encoding cannot write a text that a format always writes, if it cannot. */
export function unwritableProblem(text: string, encoding: TextEncoding): string | undefined {
  const bad = firstUnencodable(text, encoding);
  if (bad >= 0) return `holds ${describeCharacter(text, bad)}, which ${encoding} cannot write`;
  return undefined;
}

/** The byte of a character in an encoding of one byte per character, or undefined. */
function singleByte(code: number, encoding: SingleByte): number | undefined {
  if (code === 0) return undefined;
  if (code < 0x80) return code;
  const byte = BYTES[encoding].get(code);
  if (byte !== undefined) return byte;
  return code >= 0xa0 && code <= 0xff && !DIFFERENT[encoding].has(code) ? code : undefined;
}

/** Where the line of a character starts. From -1, lastIndexOf would look at the first one. */
export const lineStartOf = (text: string, index: number): number =>
  index === 0 ? 0 : text.lastIndexOf("\n", index - 1) + 1;

/** Characters of a part of a text, as people count them, without a copy of it. */
export function charactersBetween(text: string, start: number, end: number): number {
  let count = 0;
  for (let index = start; index < end; index++) {
    const code = text.charCodeAt(index);
    // The second half of a pair belongs to the character before it.
    const paired = code >= 0xdc00 && code <= 0xdfff && index > start;
    if (!paired) count++;
  }
  return count;
}

/** A character as people read it in an error message: the character and its code point. */
export function describeCharacter(text: string, index: number): string {
  const code = text.codePointAt(index) ?? 0;
  const hex = code.toString(16).toUpperCase().padStart(4, "0");
  if (code === 0) return `U+${hex} (NUL)`;
  return code >= 0xd800 && code <= 0xdfff
    ? `U+${hex} (a lone surrogate)`
    : `"${String.fromCodePoint(code)}" (U+${hex})`;
}

/**
 * Refuses a file whose text starts with what a reader takes for a byte order mark: it would strip
 * it in Unicode, and refuse the file in another encoding.
 */
export function refuseBomLike(text: string, encoding: TextEncoding, where: Position): void {
  const marks = isUnicode(encoding) ? ["\uFEFF"] : MARKS[encoding];
  if (marks.some((mark) => text.startsWith(mark))) {
    throw new FormatError(
      "the file would start with a byte order mark, which a reader drops",
      where,
    );
  }
}

/**
 * Encodes a whole file. Call `firstUnencodable` on each value first, to report a problem where it
 * is; this function only refuses, by index, what slipped through.
 */
export function encode(text: string, encoding: TextEncoding, bom = false): Uint8Array {
  const bad = firstUnencodable(text, encoding);
  if (bad >= 0) {
    throw new FormatError(`${describeCharacter(text, bad)} cannot be written in ${encoding}`);
  }
  if (encoding === "utf-8") {
    const body = new TextEncoder().encode(text);
    if (!bom) return body;
    const bytes = new Uint8Array(body.length + BOM.length);
    bytes.set(BOM);
    bytes.set(body, BOM.length);
    return bytes;
  }
  if (encoding === "utf-16le")
    return new Uint8Array(Buffer.from(bom ? `\uFEFF${text}` : text, "utf16le"));
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) {
    // firstUnencodable found a byte for every character.
    bytes[index] = singleByte(text.charCodeAt(index), encoding) as number;
  }
  return bytes;
}
