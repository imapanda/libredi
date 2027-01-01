import { decode, type TextEncoding } from "../encoding.ts";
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
  const name = /^(?:\xEF\xBB\xBF)?<\?xml\s[^>]{0,100}?encoding=["']([A-Za-z0-9-]+)["']/.exec(
    start,
  )?.[1];
  const known: readonly TextEncoding[] = ["utf-8", "windows-1252", "iso-8859-1", "iso-8859-15"];
  return known.find((encoding) => encoding === name?.toLowerCase());
}

/** Decodes a sample in the first encoding that fits its bytes, and says how sure that is. */
export function readText(bytes: Uint8Array, choices: Choices): SampleText {
  if (bytes.length === 0) throw new ProposalError("The sample is empty.");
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
    if (text === undefined) {
      throw new ProposalError(
        "The sample is not a text file in UTF-8, windows-1252 or an ISO-8859 encoding. If it is in UTF-16, export it in UTF-8.",
      );
    }
    const controls = bytes.some((byte) => byte >= 0x80 && byte < 0xa0);
    const special = [...text]
      .filter((char) => char.charCodeAt(0) > 0x7f)
      .slice(0, 5)
      .join(" ");
    choices.add(
      controls ? "likely" : "guess",
      "/encoding",
      `windows-1252, where its special characters are ${special}`,
      controls
        ? "the sample is not UTF-8, and has characters that the ISO-8859 encodings do not have"
        : "the sample is not UTF-8",
      controls
        ? "another encoding of Windows, if these characters are not the ones of the document"
        : "iso-8859-1 or iso-8859-15, which differ by a few characters such as the euro sign",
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
