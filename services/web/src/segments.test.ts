import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { rowOf } from "./features/errors/check.ts";
import { decodeFile, decodeStart, splitSegments } from "./segments.ts";

const utf8 = (text: string) => new TextEncoder().encode(text);
/** The bytes of a UNOC file: one per character. */
const latin1 = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));

describe("splitSegments", () => {
  it("splits after each terminator and gives the byte offset of each segment", () => {
    expect(splitSegments(utf8("UNB+UNOC:3+A+B'UNH+1+ORDERS:D:96A:UN'\nUNT+2+1'"))).toEqual([
      { text: "UNB+UNOC:3+A+B'", offset: 0 },
      { text: "UNH+1+ORDERS:D:96A:UN'", offset: 15 },
      { text: "UNT+2+1'", offset: 38 },
    ]);
  });

  it("follows the service characters of UNA, and the release character", () => {
    const segments = splitSegments(utf8("UNA:+.? !UNB+A?!B+C!UNZ+1!"));
    expect(segments.map((segment) => segment.text)).toEqual(["UNA:+.? !", "UNB+A?!B+C!", "UNZ+1!"]);
  });

  it("follows the service characters of each interchange, as the tokenizer does", () => {
    const file = "UNA:+.? !UNB+A'A!UNZ+1!\r\nUNA:+.# ~UNB+B#~!~UNZ+1~\nUNB+C!C'UNZ+1'";
    const segments = splitSegments(utf8(file));
    expect(segments.map((segment) => segment.text)).toEqual([
      "UNA:+.? !",
      "UNB+A'A!",
      "UNZ+1!",
      "UNA:+.# ~",
      "UNB+B#~!~",
      "UNZ+1~",
      // Without a UNA, the default ones again.
      "UNB+C!C'",
      "UNZ+1'",
    ]);
    for (const { text, offset } of segments) {
      expect(file.slice(offset, offset + text.length)).toBe(text);
    }
  });

  it("counts offsets in bytes, keeps a last segment without terminator, and stops at the limit", () => {
    const segments = splitSegments(utf8("NAD+BY+Été'FTX+AAI+x"), 10);
    expect(segments).toEqual([
      { text: "NAD+BY+Été'", offset: 0 },
      { text: "FTX+AAI+x", offset: 13 },
    ]);
    expect(splitSegments(utf8("A'B'C'"), 2)).toHaveLength(2);
  });

  it("counts one byte for an accented character of a Latin-1 file (#588)", () => {
    const bytes = latin1("UNB+UNOC:3+A+B'NAD+BY++SOCI\u00c9T\u00c9'UNT+2+1'");
    const segments = splitSegments(bytes);
    expect(segments).toEqual([
      { text: "UNB+UNOC:3+A+B'", offset: 0 },
      { text: "NAD+BY++SOCI\u00c9T\u00c9'", offset: 15 },
      { text: "UNT+2+1'", offset: 31 },
    ]);
    // A problem at the first byte of UNT is on its row, not on the one of NAD.
    const starts = segments.map((segment) => segment.offset);
    expect(rowOf(starts, 31)).toBe(2);
  });

  it("counts the byte order mark and the line breaks that are not shown", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("UNB+A'\r\nUNZ+1")]);
    expect(splitSegments(bytes)).toEqual([
      { text: "UNB+A'", offset: 3 },
      { text: "UNZ+1", offset: 11 },
    ]);
    expect(splitSegments(utf8("UNB+A'\r\n"))).toEqual([{ text: "UNB+A'", offset: 0 }]);
  });

  it("finds the service characters of UNA after a byte order mark or line breaks, as the parser does", () => {
    const expected = ["UNA:+.? ~", "UNB+A'B~", "UNZ+1~"];
    const body = "UNA:+.? ~\r\nUNB+A'B~UNZ+1~";
    const files: [Uint8Array, number][] = [
      [utf8(`\r\n${body}`), 2],
      [new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(body)]), 3],
      // A mark before a file that is not UTF-8 is still one.
      [new Uint8Array([0xef, 0xbb, 0xbf, ...latin1(`${body}FTX+\u00e9~`)]), 3],
    ];
    for (const [bytes, first] of files) {
      const segments = splitSegments(bytes);
      expect(segments.slice(0, 3).map((segment) => segment.text)).toEqual(expected);
      expect(segments.slice(0, 2).map((segment) => segment.offset)).toEqual([first, first + 11]);
    }
  });

  it("reads only the beginning of a large file, and cuts a segment that is no segment", () => {
    const segment = "FTX+AAI+++SOCI\u00c9T\u00c9'";
    const large = latin1(segment.repeat(1_000_000));
    const decoded = vi.spyOn(TextDecoder.prototype, "decode");
    const shown = splitSegments(large, 2_001);
    const read = decoded.mock.calls.map(([bytes]) => (bytes as Uint8Array).byteLength);
    decoded.mockRestore();
    expect(shown).toHaveLength(2_001);
    expect(shown.at(-1)).toEqual({ text: segment, offset: 2_000 * segment.length });
    expect(Math.max(...read)).toBeLessThanOrEqual(1024 * 1024);

    // Rows past the first read are found all the same, a character split by a cut included.
    const wide = utf8(`${"\u00e9".repeat(600_000)}'`.repeat(3));
    const rows = splitSegments(wide, 10);
    expect(rows.map(({ offset }) => offset)).toEqual([0, 1_200_001, 2_400_002]);
    expect(rows[0]?.text).toHaveLength(10_001);
  });

  it("gives offsets where the bytes of the file are the segment, in either character set", () => {
    const text = fc
      .array(fc.constantFrom("A", "+", "?", "'", "\n", "\r", "\u00e9", "\u00c9", "\u00fc"))
      .map((chars) => chars.join(""));
    const file = fc.oneof(
      text.map((value) => ({ encode: utf8, value })),
      text.map((value) => ({ encode: latin1, value: `${value}\u00e9'` })),
    );
    fc.assert(
      fc.property(file, ({ encode, value }) => {
        const bytes = encode(value);
        for (const segment of splitSegments(bytes)) {
          const own = encode(segment.text);
          expect(bytes.subarray(segment.offset, segment.offset + own.length)).toEqual(own);
        }
      }),
    );
  });
});

describe("decodeFile", () => {
  it("reads UTF-8, and Latin-1 when the bytes are not UTF-8", () => {
    expect(decodeFile(new TextEncoder().encode("Été"))).toBe("Été");
    expect(decodeFile(new Uint8Array([0x45, 0xe9]))).toBe("Eé");
  });
});

describe("the beginning of a large file", () => {
  it("decodes only the bytes the first characters can take, and drops a character the cut splits", () => {
    const text = `${"é".repeat(10)}${"x".repeat(100)}`;
    const bytes = new TextEncoder().encode(text);
    expect(decodeStart(bytes, 1000)).toEqual({ text, truncated: false });
    // Two characters: at most 8 bytes read, of which "éééé" fit, and only two are kept.
    expect(decodeStart(bytes, 2)).toEqual({ text: "éé", truncated: true });
    // 8 bytes of "aééééé" end in the middle of the fourth "é": it is left out, not read as
    // another character, and the whole file is not taken for Latin-1.
    expect(decodeStart(new TextEncoder().encode(`a${"é".repeat(5)}`), 2)).toEqual({
      text: "aé",
      truncated: true,
    });
  });

  it("reads a file that is not UTF-8 as Latin-1, as the whole file is", () => {
    expect(decodeStart(new Uint8Array([0x41, 0xe9, 0x42]), 10)).toEqual({
      text: "AéB",
      truncated: false,
    });
  });
});
