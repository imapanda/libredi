import { describe, expect, it } from "vitest";
import { decodeFile, decodeStart, splitSegments } from "./segments.ts";

describe("splitSegments", () => {
  it("splits after each terminator and gives the byte offset of each segment", () => {
    expect(splitSegments("UNB+UNOC:3+A+B'UNH+1+ORDERS:D:96A:UN'\nUNT+2+1'")).toEqual([
      { text: "UNB+UNOC:3+A+B'", offset: 0 },
      { text: "UNH+1+ORDERS:D:96A:UN'", offset: 15 },
      { text: "UNT+2+1'", offset: 38 },
    ]);
  });

  it("follows the service characters of UNA, and the release character", () => {
    const segments = splitSegments("UNA:+.? !UNB+A?!B+C!UNZ+1!");
    expect(segments.map((segment) => segment.text)).toEqual(["UNA:+.? !", "UNB+A?!B+C!", "UNZ+1!"]);
  });

  it("counts offsets in bytes, keeps a last segment without terminator, and stops at the limit", () => {
    const segments = splitSegments("NAD+BY+Été'FTX+AAI+x", 10);
    expect(segments).toEqual([
      { text: "NAD+BY+Été'", offset: 0 },
      { text: "FTX+AAI+x", offset: 13 },
    ]);
    expect(splitSegments("A'B'C'", 2)).toHaveLength(2);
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
