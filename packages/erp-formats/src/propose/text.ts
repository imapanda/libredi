import { decode, type TextEncoding } from "../encoding.ts";
import { encodingNamed } from "../encoding-names.ts";
import { FormatError } from "../errors.ts";
import { type Choices, ProposalError } from "./choices.ts";

/** A sample decoded, and how its characters and lines are written. */
export interface SampleText {
  readonly text: string;
  readonly encoding: TextEncoding;
  readonly bom: boolean;
  readonly lineEnding: "crlf" | "lf";
}

/** The encoding that an XML declaration names, when it is one that a format can name. */
function declaredEncoding(bytes: Uint8Array): TextEncoding | undefined {
  const start = Buffer.from(bytes.subarray(0, 200)).toString("latin1");
  const name = /^(?:\xEF\xBB\xBF)?<\?xml\s[^>]{0,100}?encoding=["']([A-Za-z0-9_-]+)["']/.exec(
    start,
  )?.[1];
  return name === undefined ? undefined : encodingNamed(name.toLowerCase());
}

/**
 * How many of the special characters of a text are letters where a letter should be: in a word, and
 * not a capital among small ones. "pr‚sent‚" has none, where the file says "présenté" in DOS.
 */
function fitting(text: string): number {
  const inWords = [...text.matchAll(/(?<=\p{L})\P{ASCII}|\P{ASCII}(?=\p{L})/gu)];
  const fit = inWords.filter(({ 0: char, index }) => {
    const before = text[index - 1] ?? "";
    return /\p{Ll}/u.test(before) ? /\p{Ll}/u.test(char) : /\p{Lu}|\p{Ll}/u.test(char);
  });
  return inWords.length === 0 ? 1 : fit.length / inWords.length;
}

/**
 * Whether a word holds a byte that is a letter in DOS and a sign in windows-1252, as é, è, ê, à and
 * ç are. Quotes and dashes, which stand next to words in windows-1252, are not among them: they
 * are letters in DOS too.
 */
function hasDosLetters(bytes: Uint8Array): boolean {
  const small = (byte = 0) => byte >= 0x61 && byte <= 0x7a;
  const letter = (byte = 0) => small(byte | 0x20);
  return bytes.some(
    (byte, index) =>
      ((byte >= 0x81 && byte <= 0x8c) || (byte >= 0xa1 && byte <= 0xa5)) &&
      small(bytes[index - 1]) &&
      letter(bytes[index + 1]),
  );
}

/** The bytes of the euro sign, of quotes, dashes, dots and a few letters in windows-1252. */
const USUAL = new Set([0x80, 0x85, 0x8c, 0x91, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x99, 0x9c]);

/** The first special characters of a text, for its author to recognize. */
const specialOf = (text: string): string =>
  [...new Set([...text].filter((char) => char.charCodeAt(0) > 0x7f))].slice(0, 8).join(" ");

function utf16(bytes: Uint8Array, bom: boolean, choices: Choices): SampleText {
  try {
    const { text } = decode(bytes, "utf-16le");
    choices.add(
      bom ? "sure" : "likely",
      "/encoding",
      `UTF-16, ${bom ? "with" : "without"} a byte order mark`,
      bom ? "the sample starts with one" : "every other byte of its letters is a zero",
    );
    return { text, encoding: "utf-16le", bom, lineEnding: lineEnding(text, choices) };
  } catch (error) {
    if (!(error instanceof FormatError)) throw error;
    throw new ProposalError(`The sample is not a text file, or not a whole one: ${error.message}.`);
  }
}

/** Decodes a sample in the first encoding that fits its bytes, and says how sure that is. */
export function readText(bytes: Uint8Array, choices: Choices): SampleText {
  if (bytes.length === 0) throw new ProposalError("The sample is empty.");
  const marked = bytes[0] === 0xff && bytes[1] === 0xfe;
  // A zero byte is in no other text: the second one of a letter in UTF-16.
  if (marked || bytes.includes(0)) return utf16(bytes, marked, choices);
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const ascii = bytes.every((byte) => byte < 0x80);
  const attempt = (encoding: TextEncoding) => {
    try {
      return decode(bytes, encoding).text;
    } catch (error) {
      if (error instanceof FormatError) return undefined;
      throw error;
    }
  };
  const declared = declaredEncoding(bytes);
  const stated = declared === undefined ? undefined : attempt(declared);
  if (declared !== undefined && stated !== undefined) {
    choices.add("sure", "/encoding", declared, "the XML declaration says so, and the bytes agree");
    return { text: stated, encoding: declared, bom, lineEnding: lineEnding(stated, choices) };
  }
  const utf8 = attempt("utf-8");
  let text = utf8;
  let encoding: TextEncoding = "utf-8";
  if (utf8 !== undefined) {
    if (bom)
      choices.add(
        "sure",
        "/encoding",
        "UTF-8, with a byte order mark",
        "the sample starts with one",
      );
    else if (ascii) {
      choices.add(
        "guess",
        "/encoding",
        "UTF-8",
        "the sample has no accented letter or other special character, which every encoding writes the same way",
        "windows-1252, which many ERPs on Windows write",
      );
    } else {
      choices.add(
        "sure",
        "/encoding",
        "UTF-8",
        "its special characters are valid UTF-8, which another encoding is not by chance",
      );
    }
  } else {
    encoding = "windows-1252";
    text = attempt(encoding);
    // Without a word that shows it, only what windows-1252 does not have speaks for DOS.
    const dos = hasDosLetters(bytes) || text === undefined ? attempt("cp850") : undefined;
    if (dos !== undefined && fitting(dos) > 0.9) {
      choices.add(
        "likely",
        "/encoding",
        `cp850, the one of DOS, where its special characters are ${specialOf(dos)}`,
        "they are letters there, in the words that hold them, and signs in windows-1252",
        "cp437, cp852 (Central Europe) or cp858, if they are not the ones of the document",
      );
      return { text: dos, encoding: "cp850", bom, lineEnding: lineEnding(dos, choices) };
    }
    if (text === undefined) {
      throw new ProposalError(
        "The sample is not a text file in UTF-8, UTF-16, windows-1252 or cp850. If it is in another encoding, export it in UTF-8 to draft from it.",
      );
    }
    const special = bytes.filter((byte) => byte >= 0x80);
    const isoHasThem = special.every((byte) => byte >= 0xa0);
    // Some are signs that no text has, and letters in DOS.
    const usual = special.every((byte) => byte >= 0xa0 || USUAL.has(byte));
    const others =
      "windows-1250 (Central Europe), windows-1251 (Cyrillic), windows-1253 (Greek), windows-1254 (Turkish), windows-1257 (Baltic) or cp850 (DOS), if these characters are not the ones of the document";
    choices.add(
      !isoHasThem && usual ? "likely" : "guess",
      "/encoding",
      `windows-1252, where its special characters are ${specialOf(text)}`,
      isoHasThem
        ? "the sample is not UTF-8"
        : "the sample is not UTF-8, and has characters that the ISO-8859 encodings do not have",
      isoHasThem
        ? `iso-8859-1 or iso-8859-15, which differ by a few characters such as the euro sign; ${others}`
        : others,
    );
  }
  const content = text as string;
  return { text: content, encoding, bom, lineEnding: lineEnding(content, choices) };
}

/** How most lines end. */
function lineEnding(text: string, choices: Choices): "crlf" | "lf" {
  const all = text.split("\n").length - 1;
  const crlf = text.split("\r\n").length - 1;
  const most = crlf > 0 && crlf * 2 >= all ? "crlf" : "lf";
  if (all === 0) {
    choices.add(
      "guess",
      "/lineEnding",
      "LF",
      "the sample has one line and no line end",
      "crlf, which most ERPs on Windows write",
    );
  } else {
    const mixed = crlf > 0 && crlf < all;
    choices.add(
      mixed ? "likely" : "sure",
      "/lineEnding",
      most.toUpperCase(),
      mixed
        ? `${crlf} of ${all} lines end with CRLF, and the others with LF`
        : `its ${all === 1 ? "line ends" : "lines end"} so`,
    );
  }
  return most;
}

/** The lines of a text, without their ends. What follows the last line end is a line if not empty. */
export function linesOf(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}
