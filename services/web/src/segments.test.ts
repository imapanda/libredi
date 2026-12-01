import { describe, expect, it } from "vitest";
import { decodeFile, splitSegments } from "./segments.ts";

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
