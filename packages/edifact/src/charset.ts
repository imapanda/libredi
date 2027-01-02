import { describeByte } from "./errors.ts";
import type { Separators } from "./separators.ts";

/**
 * The character sets that are read, by the identifier that names them, the first component of S001
 * in UNB: two parts of ASCII (UNOA, UNOB), ten parts of ISO 8859 (UNOC to UNOL) and UTF-8 (UNOW).
 * All of them keep the service characters in the ASCII range, so the tokenizer can split the bytes
 * before anything is known about the set.
 */
export const CHARACTER_SETS = [
  "UNOA",
  "UNOB",
  "UNOC",
  "UNOD",
  "UNOE",
  "UNOF",
  "UNOG",
  "UNOH",
  "UNOI",
  "UNOJ",
  "UNOK",
  "UNOL",
  "UNOW",
] as const;

export type CharacterSet = (typeof CHARACTER_SETS)[number];

/** The sets, in the words of a message. */
export const CHARACTER_SETS_TEXT = "UNOA to UNOL, and UNOW";

const SETS: ReadonlySet<string> = new Set(CHARACTER_SETS);

/**
 * The parts of ISO 8859 other than the first, by the name `TextDecoder` knows them by (Node.js with
 * its full ICU data, as it is released, and every browser). The decoder of part 9 is the one of
 * windows-1254, which differs from it in the control characters only.
 */
const ISO_8859: Readonly<Partial<Record<CharacterSet, string>>> = {
  UNOD: "iso-8859-2",
  UNOE: "iso-8859-5",
  UNOF: "iso-8859-7",
  UNOG: "iso-8859-3",
  UNOH: "iso-8859-4",
  UNOI: "iso-8859-6",
  UNOJ: "iso-8859-8",
  UNOK: "iso-8859-9",
  UNOL: "iso-8859-15",
};

/** The upper half of a part of ISO 8859: the character of each byte, and the byte of each character. */
interface UpperHalf {
  /** The characters of the bytes 0x80 to 0xFF; U+FFFD for a byte that the set leaves out. */
  readonly chars: string;
  readonly bytes: ReadonlyMap<number, number>;
}

const UPPER_HALVES = new Map<CharacterSet, UpperHalf>();

/** Null for a set that is not one of {@link ISO_8859}: its bytes need no table. */
function upperHalf(set: CharacterSet | null): UpperHalf | null {
  const label = set === null ? undefined : ISO_8859[set];
  if (set === null || label === undefined) {
    return null;
  }
  let half = UPPER_HALVES.get(set);
  if (half === undefined) {
    // 0x80 to 0x9F are the C1 control characters in every part, whatever a platform makes of them.
    const controls = Array.from({ length: 0x20 }, (_unused, i) => String.fromCharCode(0x80 + i));
    const letters = Uint8Array.from({ length: 0x60 }, (_unused, i) => 0xa0 + i);
    const chars = controls.join("") + new TextDecoder(label).decode(letters);
    const bytes = new Map<number, number>();
    for (let i = 0; i < chars.length; i++) {
      if (chars.charCodeAt(i) !== REPLACEMENT) {
        bytes.set(chars.charCodeAt(i), 0x80 + i);
      }
    }
    half = { chars, bytes };
    UPPER_HALVES.set(set, half);
  }
  return half;
}

const REPLACEMENT = 0xfffd;

/**
 * What the codes of data element 0133 name, for those that no character set here goes with. These
 * codes, and the sets of {@link ISO_8859}, were checked on 2027-01-01 against the service code lists
 * (release 24A) that the joint working group of ISO and UN/ECE publishes. A map, not an object: the
 * code comes from the file, and an object has a `constructor`.
 */
const OTHER_ENCODINGS: ReadonlyMap<string, string> = new Map([
  ["3", "EBCDIC"],
  ["4", "code page 850"],
  ["5", "UCS-2"],
  ["6", "UCS-4"],
  ["7", "UTF-8"],
  ["8", "UTF-16"],
]);

/**
 * Why values cannot be read in `set` when UNB also names their encoding (0133, the fourth
 * component of S001, syntax version 4): the name of the other encoding, or null when the code
 * agrees with the set. The letters of UNOC in code page 850, say, are other bytes than in
 * ISO 8859-1, and would be read as other letters without a word.
 */
export function otherEncoding(set: CharacterSet, code: string): string | null {
  if (code === "1" || code === "2") {
    return null; // ASCII, 7 and 8 bits: what the set says
  }
  if (code === "7" && (set === "UNOW" || set === "UNOA" || set === "UNOB")) {
    return null; // UTF-8, and ASCII is a part of it
  }
  return OTHER_ENCODINGS.get(code) ?? "an encoding of the partners' own";
}

/**
 * The set named by the bytes `start` to `end`, read as ISO 646 (plain ASCII), which is how the
 * start of UNB is always written whatever the set; null for a name Libredi does not support.
 */
export function characterSetOf(bytes: Uint8Array, start: number, end: number): CharacterSet | null {
  if (end - start !== 4) {
    return null;
  }
  const name = String.fromCharCode(
    bytes[start] as number,
    bytes[start + 1] as number,
    bytes[start + 2] as number,
    bytes[start + 3] as number,
  );
  return SETS.has(name) ? (name as CharacterSet) : null;
}

// --- What is valid ----------------------------------------------------------------------------

/** Level A of ISO 9735: capital letters, digits, space and these marks (`'+:?` are service marks). */
const UNOA_MARKS = " .,-()/=!\"%&*;<>'+:?";

function baseTable(set: CharacterSet): Uint8Array {
  const table = new Uint8Array(256);
  if (set === "UNOA") {
    for (const mark of UNOA_MARKS) {
      table[mark.charCodeAt(0)] = 1;
    }
    table.fill(1, 0x30, 0x3a);
    table.fill(1, 0x41, 0x5b);
    return table;
  }
  table.fill(1, 0x20, 0x7f); // printable ISO 646: UNOB, and the ASCII part of the others
  if (set !== "UNOB" && set !== "UNOW") {
    table.fill(1, 0xa0, 0x100); // ISO 8859, without the C1 controls 0x80 to 0x9F
    const chars = upperHalf(set)?.chars ?? "";
    for (let i = 0; i < chars.length; i++) {
      if (chars.charCodeAt(i) === REPLACEMENT) {
        table[0x80 + i] = 0;
      }
    }
  }
  if (LATIN.has(set)) {
    table[0xc2] = 0;
    table[0xc3] = 0;
  }
  return table;
}

/**
 * ISO 8859-1, and 8859-9 and 8859-15 that differ from it in a few letters: the sets that are named
 * for a file that is written in UTF-8. The bytes
 * C2 and C3 (two capital letters, A circumflex and A tilde) start the accented letters of UTF-8:
 * they are valid, and a value that has one is worth a look.
 */
const LATIN: ReadonlySet<CharacterSet> = new Set(["UNOC", "UNOK", "UNOL"]);

const TABLES = new Map<CharacterSet, WeakMap<Separators, Uint8Array>>();

/**
 * One table per set and per set of separators: 1 for a byte that may appear in data, 0 for one that
 * may not, or that {@link LATIN} has a second look at.
 */
function validBytes(set: CharacterSet, separators: Separators): Uint8Array {
  let bySeparators = TABLES.get(set);
  if (bySeparators === undefined) {
    bySeparators = new WeakMap();
    TABLES.set(set, bySeparators);
  }
  let table = bySeparators.get(separators);
  if (table === undefined) {
    table = baseTable(set);
    // The service characters of the interchange are always allowed: released, they are data.
    for (const byte of [
      separators.component,
      separators.element,
      separators.decimalMark,
      separators.release,
      separators.repetition,
      separators.terminator,
    ]) {
      if (byte !== null) {
        table[byte] = 1;
      }
    }
    bySeparators.set(separators, table);
  }
  return table;
}

/**
 * Length of the well-formed UTF-8 character at `at` (1 to 4) that may appear in data, or 0 when
 * the bytes there are not one: ill-formed (overlong, surrogate, above U+10FFFF, cut short at
 * `end`) or a C1 control character.
 */
function utf8Length(bytes: Uint8Array, at: number, end: number): number {
  const lead = bytes[at] as number;
  if (lead < 0xc2 || lead > 0xf4) {
    return 0;
  }
  const length = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  if (at + length > end) {
    return 0;
  }
  const second = bytes[at + 1] as number;
  // The second byte is the one with the extra rules that rule out overlong forms and surrogates.
  const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
  const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
  if (second < low || second > high) {
    return 0;
  }
  if (lead === 0xc2 && second < 0xa0) {
    return 0; // U+0080 to U+009F
  }
  for (let i = 2; i < length; i++) {
    const next = bytes[at + i] as number;
    if (next < 0x80 || next > 0xbf) {
      return 0;
    }
  }
  return length;
}

/**
 * Where the first letter of UTF-8 is in a value that is probably written in it, or -1. It is when
 * each of its bytes outside ASCII belongs to a pair, C2 or C3 then A0 to BF: the characters U+00A0
 * to U+00FF. A value that is right in a set of {@link LATIN} looks the same only when all its
 * accented letters are one of two capitals, each followed by a sign such as the cent or the degree.
 */
function utf8Letter(bytes: Uint8Array, start: number, end: number): number {
  let letter = -1;
  for (let i = start; i < end; i++) {
    const byte = bytes[i] as number;
    if (byte < 0x80) {
      continue;
    }
    const next = i + 1 < end ? (bytes[++i] as number) : 0;
    if (byte < 0xc2 || byte > 0xc3 || next < 0xa0 || next > 0xbf) {
      return -1;
    }
    // C2 A0, the no-break space of UTF-8, proves nothing: it is also a capital and such a space.
    if (letter < 0 && (byte !== 0xc2 || next !== 0xa0)) {
      letter = i - 1;
    }
  }
  return letter;
}

/** What {@link CharacterChecker.scan} returns for a value that is valid and probably in UTF-8. */
export const SUSPECT = -2;
/** ... and for one that has printable ASCII that UNOA lacks: there is one way to read it. */
export const OUTSIDE = -3;

/**
 * Checks values against a character set, for one interchange: the table of valid bytes is made
 * once, so a check costs a loop over the value and nothing else.
 */
export class CharacterChecker {
  readonly set: CharacterSet;
  /** After {@link scan} returned `SUSPECT` or `OUTSIDE`: the offset of the first such character. */
  notedAt = -1;
  readonly #valid: Uint8Array;
  readonly #latin: boolean;

  constructor(set: CharacterSet, separators: Separators) {
    this.set = set;
    this.#valid = validBytes(set, separators);
    this.#latin = LATIN.has(set);
  }

  /**
   * Offset of the first byte in `start` to `end` that the set does not allow in data, or -1. For
   * UNOW it is the first byte of the ill-formed sequence. Control characters (C0, DEL and, in
   * UNOC and UNOW, C1) are never allowed: a line break inside a value is an error here. The
   * separators of the interchange are allowed whatever the set.
   */
  find(bytes: Uint8Array, start: number, end: number): number {
    const valid = this.#valid;
    for (let i = start; i < end; i++) {
      if (valid[bytes[i] as number] === 0) {
        // Not plainly valid: it may be all the same.
        const found = this.scan(bytes, start, end);
        return found === SUSPECT ? -1 : found === OUTSIDE ? this.notedAt : found;
      }
    }
    return -1;
  }

  /**
   * {@link find}, which also returns `SUSPECT` for a value that the set allows and that is probably
   * UTF-8 (in a set of Western Europe), and `OUTSIDE` for one that only has characters of ASCII that
   * UNOA lacks: one number to test for a value with nothing to say.
   */
  scan(bytes: Uint8Array, start: number, end: number): number {
    const valid = this.#valid;
    if (this.set !== "UNOW") {
      for (let i = start; i < end; i++) {
        if (valid[bytes[i] as number] === 0) {
          return this.#latin
            ? this.#look(bytes, start, i, end)
            : this.set === "UNOA"
              ? this.#beyond(bytes, i, end)
              : i;
        }
      }
      return -1;
    }
    let i = start;
    while (i < end) {
      const byte = bytes[i] as number;
      if (byte < 0x80) {
        if (valid[byte] === 0) {
          return i;
        }
        i++;
      } else {
        const length = utf8Length(bytes, i, end);
        if (length === 0) {
          return i;
        }
        i += length;
      }
    }
    return -1;
  }

  /**
   * The rest of a scan, in a set of {@link LATIN}, from a byte that is invalid or may start a
   * character of UTF-8. The value is looked at once more, and not once for each of these bytes.
   */
  #look(bytes: Uint8Array, start: number, from: number, end: number): number {
    for (let i = from; i < end; i++) {
      const byte = bytes[i] as number;
      if (this.#valid[byte] === 0 && byte !== 0xc2 && byte !== 0xc3) {
        return i;
      }
    }
    this.notedAt = utf8Letter(bytes, start, end);
    return this.notedAt < 0 ? -1 : SUSPECT;
  }

  /** The rest of a scan in UNOA, from a byte it lacks: one that no part of ASCII has is worse. */
  #beyond(bytes: Uint8Array, from: number, end: number): number {
    for (let i = from; i < end; i++) {
      const byte = bytes[i] as number;
      if (byte < 0x20 || byte > 0x7e) {
        return i;
      }
    }
    this.notedAt = from;
    return OUTSIDE;
  }
}

/** {@link CharacterChecker.find} for a single value; use a checker for many. */
export function findInvalidCharacter(
  bytes: Uint8Array,
  start: number,
  end: number,
  set: CharacterSet,
  separators: Separators,
): number {
  return new CharacterChecker(set, separators).find(bytes, start, end);
}

const hexByte = (byte: number): string =>
  `byte 0x${byte.toString(16).toUpperCase().padStart(2, "0")}`;

/** The character of UTF-8, outside ASCII, that the byte at `offset` is a part of, or null. */
export function utf8Around(bytes: Uint8Array, offset: number): string | null {
  for (let lead = offset; lead >= 0 && lead > offset - 4; lead--) {
    const length = (bytes[lead] as number) < 0x80 ? 0 : utf8Length(bytes, lead, bytes.length);
    if (length > 0) {
      return lead + length > offset ? UTF8.decode(bytes.subarray(lead, lead + length)) : null;
    }
  }
  return null;
}

/** Why the byte at `offset`, found by {@link findInvalidCharacter}, is not allowed, in plain words. */
export function explainInvalidCharacter(
  bytes: Uint8Array,
  offset: number,
  set: CharacterSet,
): string {
  const lead = bytes[offset] as number;
  if (lead === 0x0a || lead === 0x0d) {
    return `a line break (${describeByte(lead)}) inside a value is not a character of ${set}; the file was probably cut into lines on its way`;
  }
  if (set !== "UNOW" || lead < 0x80) {
    const char = lead < 0x80 ? null : utf8Around(bytes, offset);
    return `${describeByte(lead)} is not a character of ${set}${char === null ? "" : `; the file is probably in UTF-8, where it is part of "${char}"`}`;
  }
  const hex = hexByte(lead);
  if (lead <= 0xbf) {
    return `${hex} is not the start of a UTF-8 character`;
  }
  if (lead < 0xc2 || lead > 0xf4) {
    return `the UTF-8 sequence that starts with ${hex} is not well formed`;
  }
  const length = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  for (let i = 1; i < length; i++) {
    const next = bytes[offset + i];
    if (next === undefined) {
      return `the UTF-8 sequence that starts with ${hex} is cut short`;
    }
    if (next < 0x80 || next > 0xbf) {
      return `${hexByte(next)} after lead ${hex} does not continue a UTF-8 sequence`;
    }
  }
  return lead === 0xc2
    ? `the UTF-8 sequence that starts with ${hex} is a control character`
    : `the UTF-8 sequence that starts with ${hex} is not well formed`;
}

// --- Decoding ---------------------------------------------------------------------------------

const UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });
const CHUNK = 4096;

function latin1(bytes: Uint8Array, start: number, end: number): string {
  if (end - start <= CHUNK) {
    return String.fromCharCode(...bytes.subarray(start, end));
  }
  let text = "";
  for (let i = start; i < end; i += CHUNK) {
    text += String.fromCharCode(...bytes.subarray(i, Math.min(end, i + CHUNK)));
  }
  return text;
}

/** Each byte by a table of the upper half, with U+FFFD for one that the set leaves out. */
function byTable(bytes: Uint8Array, start: number, end: number, upper: string): string {
  let text = "";
  for (let i = start; i < end; i++) {
    const byte = bytes[i] as number;
    text += byte < 0x80 ? String.fromCharCode(byte) : upper[byte - 0x80];
  }
  return text;
}

/**
 * The text of the bytes `start` to `end`, release characters already removed. The single-byte
 * sets are read one byte per character: UNOA, UNOB and UNOC as ISO 8859-1, a superset of ASCII, and
 * the others in their own part of ISO 8859. UNOW is read as UTF-8, with U+FFFD in place of a broken
 * sequence; a byte order mark that is part of the text is kept. A null set (unknown or unsupported)
 * is read as ISO 8859-1 so that no byte is ever refused.
 */
export function decodeText(
  bytes: Uint8Array,
  start: number,
  end: number,
  set: CharacterSet | null,
): string {
  if (set === "UNOW") {
    return UTF8.decode(bytes.subarray(start, end));
  }
  const half = upperHalf(set);
  return half === null ? latin1(bytes, start, end) : byTable(bytes, start, end, half.chars);
}

// --- Encoding ---------------------------------------------------------------------------------

const UTF8_ENCODER = new TextEncoder();

/**
 * Index of the first character of `text` that `set` cannot hold, or -1: above U+00FF in UNOC,
 * above U+007F in UNOA and UNOB, not in the part of ISO 8859 of the others, a lone surrogate in
 * UNOW. Whether the set also *allows* the character in data (lowercase letters in UNOA, say) is the
 * job of {@link CharacterChecker}.
 */
export function findUnencodable(text: string, set: CharacterSet): number {
  return new CharacterEncoder(set).find(text);
}

/** {@link findUnencodable}, in ASCII, ISO 8859-1 or UTF-8: the sets that need no table. */
function plainUnencodable(text: string, set: CharacterSet): number {
  const limit = set === "UNOC" ? 0xff : set === "UNOW" ? 0x10ffff : 0x7f;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0xd800 || code > 0xdfff) {
      if (code > limit) {
        return i;
      }
    } else if (set !== "UNOW") {
      return i;
    } else if (
      code >= 0xdc00 ||
      !(text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff)
    ) {
      return i; // a low surrogate on its own, or a high one with no low one after it
    } else {
      i++;
    }
  }
  return -1;
}

/**
 * The bytes of `text` in the set: UTF-8 in UNOW, one byte per character in the others.
 * The text must hold only characters that {@link findUnencodable} accepts.
 */
export function encodeText(text: string, set: CharacterSet): Uint8Array {
  return new CharacterEncoder(set).encode(text);
}

/** {@link encodeText}, in the sets that need no table. */
function plainBytes(text: string, set: CharacterSet): Uint8Array {
  if (set === "UNOW") {
    return UTF8_ENCODER.encode(text);
  }
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    bytes[i] = text.charCodeAt(i);
  }
  return bytes;
}

/**
 * Writes text in one set: {@link findUnencodable} and {@link encodeText} for many values. The table
 * of the set is looked up once, and the sets that have none pay nothing for it.
 */
export class CharacterEncoder {
  readonly #set: CharacterSet;
  readonly #half: UpperHalf | null;

  constructor(set: CharacterSet) {
    this.#set = set;
    this.#half = upperHalf(set);
  }

  find(text: string): number {
    const half = this.#half;
    if (half === null) {
      return plainUnencodable(text, this.#set);
    }
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0x80 && !half.bytes.has(code)) {
        return i;
      }
    }
    return -1;
  }

  encode(text: string): Uint8Array {
    const half = this.#half;
    if (half === null) {
      return plainBytes(text, this.#set);
    }
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      bytes[i] = code < 0x80 ? code : (half.bytes.get(code) as number);
    }
    return bytes;
  }
}
