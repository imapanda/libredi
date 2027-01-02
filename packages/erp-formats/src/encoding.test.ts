import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  charactersBetween,
  decode,
  encode,
  firstUnencodable,
  refuseBomLike,
  type TextEncoding,
} from "./encoding.ts";
import { FormatError } from "./errors.ts";
import { bytes } from "./test-support.ts";

const message = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof FormatError) return error.message;
    throw error;
  }
  throw new Error("did not fail");
};

const SINGLE: readonly TextEncoding[] = ["windows-1252", "iso-8859-1", "iso-8859-15"];

describe("encodings", () => {
  it("decodes every byte as the encoding defines it, or refuses it", () => {
    for (const encoding of SINGLE) {
      const reference = new TextDecoder(encoding === "iso-8859-15" ? encoding : "windows-1252");
      for (let byte = 1; byte < 256; byte++) {
        const file = new Uint8Array([0x41, byte, 0x42]);
        // The ISO encodings have control characters at 0x80 to 0x9F, and windows-1252 five holes.
        const refused =
          encoding === "windows-1252"
            ? [0x81, 0x8d, 0x8f, 0x90, 0x9d].includes(byte)
            : byte >= 0x80 && byte < 0xa0;
        if (refused) {
          const hex = byte.toString(16).toUpperCase();
          expect(message(() => decode(file, encoding))).toContain(
            `byte 1: byte 0x${hex} is not a character in ${encoding}`,
          );
        } else {
          const { text } = decode(file, encoding);
          expect(text).toBe(reference.decode(file));
          expect(encode(text, encoding)).toEqual(file);
        }
      }
    }
  });

  it("says which encoding a file with a byte of windows-1252 may be in", () => {
    const euro = new Uint8Array([...bytes("12 "), 0x80]);
    expect(decode(euro, "windows-1252").text).toBe("12 €");
    expect(message(() => decode(euro, "iso-8859-1", "f.csv"))).toBe(
      "file f.csv, byte 3: byte 0x80 is not a character in iso-8859-1: the file may be in windows-1252 or utf-8",
    );
    expect(message(() => decode(euro, "utf-8", "f.csv"))).toBe(
      "file f.csv, byte 3: is not valid UTF-8",
    );
  });

  it("writes the euro sign where the encoding has one", () => {
    expect([...encode("€", "windows-1252")]).toEqual([0x80]);
    expect([...encode("€", "iso-8859-15")]).toEqual([0xa4]);
    expect(firstUnencodable("1 €", "iso-8859-1")).toBe(2);
    // The character that the euro sign took the place of.
    expect(firstUnencodable("¤", "iso-8859-15")).toBe(0);
    expect(firstUnencodable("\u0080", "iso-8859-1")).toBe(0);
    expect(firstUnencodable("\u0080", "windows-1252")).toBe(0);
  });

  it("refuses UTF-16, with or without its byte order mark, in an encoding of one byte or UTF-8", () => {
    for (const encoding of ["utf-8", ...SINGLE] as const) {
      const utf16 = new Uint8Array([0xff, 0xfe, 0x41, 0x00]);
      expect(message(() => decode(utf16, encoding, "f.csv"))).toContain(
        `file f.csv, byte 0: starts with the byte order mark of UTF-16, but the format says ${encoding}: it may be in utf-16le`,
      );
      expect(message(() => decode(utf16.subarray(2), encoding, "f.csv"))).toBe(
        "file f.csv, byte 1: holds a NUL character, which no text file has: it may be in utf-16le",
      );
      expect(firstUnencodable("é\0", encoding)).toBe(1);
      expect(message(() => encode("\0", encoding))).toContain("U+0000 (NUL) cannot be written");
    }
    expect(message(() => decode(bytes("é\0"), "utf-8"))).toContain("byte 2: holds a NUL");
    expect(message(() => refuseBomLike("\u00ff\u00feA", "iso-8859-1", {}))).toContain(
      "would start with a byte order mark",
    );
  });

  it("finds the byte of a character, and reads back what it wrote", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: "binary", maxLength: 40 }),
        fc.constantFrom<TextEncoding>("utf-8", "windows-1252", "iso-8859-1", "iso-8859-15"),
        (text, encoding) => {
          const bad = firstUnencodable(text, encoding);
          if (bad >= 0) {
            expect(message(() => encode(text, encoding))).toContain("cannot be written");
            expect(firstUnencodable(text.slice(0, bad), encoding)).toBe(-1);
            return;
          }
          fc.pre(!/^(\u00EF\u00BB\u00BF|\u00FF\u00FE|\u00FE\u00FF|\uFEFF)/.test(text));
          const written = encode(text, encoding);
          const read = decode(written, encoding);
          expect(read.text).toBe(text);
          expect(read.offsetOf(text.length)).toBe(written.length);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("charactersBetween", () => {
  it("counts characters as people do, in a part of a text", () => {
    expect(charactersBetween("a😀é", 0, 4)).toBe(3);
    expect(charactersBetween("a😀é", 1, 3)).toBe(1);
    expect(charactersBetween("a😀é", 4, 4)).toBe(0);
    fc.assert(
      fc.property(fc.string({ unit: "grapheme" }), (text) => {
        expect(charactersBetween(text, 0, text.length)).toBe([...text].length);
      }),
    );
  });
});
