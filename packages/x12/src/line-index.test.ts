import { describe, expect, it } from "vitest";
import { type LineColumn, LineIndex } from "./line-index.ts";
import { bytesOf } from "./testing/helpers.ts";

/** What a lookup must give, by the definition of a line. */
function plain(text: string, offset: number): LineColumn {
  const lines = text.slice(0, offset).split(/\r\n|\n|\r/);
  // A CR LF that the offset cuts in two has not ended its line yet.
  return text[offset - 1] === "\r" && text[offset] === "\n"
    ? { line: lines.length - 1, column: (lines.at(-2)?.length ?? 0) + 2 }
    : { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

/** The bytes, and how many were read one by one. */
function counted(bytes: Uint8Array): { bytes: Uint8Array; reads: () => number } {
  let reads = 0;
  const proxy = new Proxy(bytes, {
    get(target, key) {
      if (typeof key === "string" && /^[0-9]+$/.test(key)) {
        reads++;
      }
      return Reflect.get(target, key, target);
    },
  });
  return { bytes: proxy, reads: () => reads };
}

describe("LineIndex", () => {
  it("counts LF, CR LF and a lone CR as the end of a line, at every offset", () => {
    const text = "AB\nC\r\n\r\nD\rE\r\r\n\n";
    const index = new LineIndex(bytesOf(text));
    for (let offset = 0; offset <= text.length; offset++) {
      expect(index.locate(offset), `offset ${offset}`).toEqual(plain(text, offset));
    }
  });

  it("gives the same answer in any order, in files of several blocks of 64 KiB", () => {
    const text = Array.from({ length: 30_000 }, (_none, i) => `LINE ${i}`).join("\n");
    const index = new LineIndex(bytesOf(text));
    for (const offset of [200_000, 5, 65_535, 65_536, 65_537, 131_072, 70_000, 70_001, 69_999]) {
      expect(index.locate(offset), `offset ${offset}`).toEqual(plain(text, offset));
    }
  });

  it("reads the file to make the index, and then no byte twice for lookups in order", () => {
    // One line of 100 KB: nothing but the last lookup says where to go on from.
    const length = 100_000;
    const { bytes, reads } = counted(new Uint8Array(length).fill(0x41));
    const index = new LineIndex(bytes);
    for (let offset = 0; offset < length; offset += 10) {
      expect(index.locate(offset).column).toBe(offset + 1);
    }
    expect(reads()).toBeLessThanOrEqual(2 * length);
  });
});
