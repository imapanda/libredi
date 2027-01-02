/**
 * How the text of a file is written. X12 does not say it in the file, so the reader is told.
 * `utf-8` is the default because it is the one that notices a mistake: a file in another encoding
 * that has a letter with an accent is almost never valid UTF-8, and is reported, where ISO 8859-1
 * reads any bytes at all and would give wrong text without a word.
 */
export type Encoding = "utf-8" | "iso-8859-1";

const ENCODINGS: readonly string[] = ["utf-8", "iso-8859-1"];

/** The encoding of an option, checked: a caller without types can pass anything. */
export function encodingOf(encoding: Encoding | undefined): Encoding {
  const value = encoding ?? "utf-8";
  if (!ENCODINGS.includes(value)) {
    throw new RangeError(`encoding must be "utf-8" or "iso-8859-1", not ${String(value)}`);
  }
  return value;
}

// `ignoreBOM: true` keeps a byte order mark that stands inside the file: it is data there.
const UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });
const UTF8_ENCODER = new TextEncoder();

/** Up to this many bytes, reading them one by one costs less than calling a decoder. */
const SHORT = 32;

/** Bytes as text. A broken UTF-8 sequence gives U+FFFD; the validator reports it. */
export function decode(bytes: Uint8Array, start: number, end: number, encoding: Encoding): string {
  if (end - start <= SHORT) {
    let text = "";
    let at = start;
    while (at < end && (bytes[at] as number) < 0x80) {
      text += String.fromCharCode(bytes[at] as number);
      at++;
    }
    if (at === end) {
      return text;
    }
  }
  const slice = bytes.subarray(start, end);
  if (encoding === "utf-8") {
    return UTF8.decode(slice);
  }
  return Buffer.from(slice.buffer, slice.byteOffset, slice.length).toString("latin1");
}

/** Text as bytes, or the index of the first character that the encoding cannot hold. */
export function encode(text: string, encoding: Encoding): Uint8Array | number {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (encoding === "iso-8859-1") {
      if (code > 0xff) {
        return i;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      // Half of a pair on its own cannot be written in UTF-8.
      const next = text.charCodeAt(i + 1);
      if (code >= 0xdc00 || !(next >= 0xdc00 && next <= 0xdfff)) {
        return i;
      }
      i++;
    }
  }
  return encoding === "utf-8"
    ? UTF8_ENCODER.encode(text)
    : new Uint8Array(Buffer.from(text, "latin1"));
}

/**
 * The number of bytes of the character at `at`, when it is one that a value may hold; otherwise minus
 * the bytes to skip over. Control characters are never allowed in a value (C0, DEL, and C1, which UTF-8
 * writes on two bytes: -2), nor is a sequence that is not UTF-8 (-1).
 */
export function characterLength(
  bytes: Uint8Array,
  at: number,
  end: number,
  encoding: Encoding,
): number {
  const first = bytes[at] as number;
  if (first < 0x80) {
    return first < 0x20 || first === 0x7f ? -1 : 1;
  }
  if (encoding === "iso-8859-1") {
    return first < 0xa0 ? -1 : 1;
  }
  const length = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : 2;
  if (first < 0xc2 || first > 0xf4 || at + length > end) {
    return -1;
  }
  const second = bytes[at + 1] as number;
  for (let i = 1; i < length; i++) {
    if (((bytes[at + i] as number) & 0xc0) !== 0x80) {
      return -1;
    }
  }
  if (
    (first === 0xe0 && second < 0xa0) || // written on more bytes than it needs
    (first === 0xed && second > 0x9f) || // half of a UTF-16 pair
    (first === 0xf0 && second < 0x90) ||
    (first === 0xf4 && second > 0x8f) // past the last character of Unicode
  ) {
    return -1;
  }
  return first === 0xc2 && second < 0xa0 ? -2 : length;
}

/**
 * Where the first byte is that is not text in the encoding, or -1. Control characters are text here: that
 * a value should not hold one is another matter.
 */
export function findNotText(
  bytes: Uint8Array,
  start: number,
  end: number,
  encoding: Encoding,
): number {
  for (let at = start; at < end; ) {
    const length = characterLength(bytes, at, end, encoding);
    if (length === -1 && encoding === "utf-8" && (bytes[at] as number) >= 0x80) {
      return at;
    }
    at += Math.abs(length);
  }
  return -1;
}
