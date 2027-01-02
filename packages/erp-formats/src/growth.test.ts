import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { type CsvFormat, loadCsvFormat, readCsv, renderCsv } from "./csv.ts";
import { loadFixedWidthFormat, readFixedWidth, renderFixedWidth } from "./fixed-width.ts";
import { characterInLine, runningTotal } from "./positions.ts";

/*
 * The cost of reading a file grows with its size, not faster. Counted, not timed: a loaded machine
 * cannot fail these tests, and a reader that goes over the same characters again for each line, or
 * for each column, does.
 */

/** Characters that `work` takes out of strings: what a reader walks to find values and positions. */
function charactersWalked(work: () => unknown): number {
  let walked = 0;
  const slice = String.prototype.slice;
  const spy = vi.spyOn(String.prototype, "slice").mockImplementation(function (
    this: string,
    from?: number,
    to?: number,
  ) {
    const part = slice.call(this, from, to);
    walked += part.length;
    return part;
  });
  try {
    work();
  } finally {
    spy.mockRestore();
  }
  return walked;
}

const columns = (count: number, extra: object = {}) =>
  Array.from({ length: count }, (_, i) => ({ name: `C${i}`, field: `c${i}`, ...extra }));

const csv = (count: number, settings: object = {}): CsvFormat =>
  loadCsvFormat({
    formatVersion: 1,
    format: "csv",
    ...settings,
    files: [{ name: "f", records: [{ name: "l", columns: columns(count) }] }],
  });

const fixedWidth = (count: number) =>
  loadFixedWidthFormat({
    formatVersion: 1,
    format: "fixed-width",
    files: [{ name: "f", records: [{ name: "l", columns: columns(count, { width: 12 }) }] }],
  });

/** `rows` documents of `count` values, some of them of more than one byte a character. */
const documents = (rows: number, count: number) =>
  Array.from({ length: rows }, (_, row) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`c${i}`, `é${row % 1000}-${i % 10}x`]),
    ),
  );

const readers = {
  "CSV with quoted values": (rows: number, count: number) => {
    const format = csv(count, { quoting: "all" });
    const bytes = renderCsv(format, documents(rows, count))[0]?.bytes as Uint8Array;
    return { bytes, read: () => readCsv(format, { f: bytes }) };
  },
  "CSV without quotes": (rows: number, count: number) => {
    const format = csv(count);
    const bytes = renderCsv(format, documents(rows, count))[0]?.bytes as Uint8Array;
    return { bytes, read: () => readCsv(format, { f: bytes }) };
  },
  "fixed width": (rows: number, count: number) => {
    const format = fixedWidth(count);
    const bytes = renderFixedWidth(format, documents(rows, count))[0]?.bytes as Uint8Array;
    return { bytes, read: () => readFixedWidth(format, { f: bytes }) };
  },
};

describe.each(Object.entries(readers))("reading %s", (_name, prepare) => {
  const walkedPerByte = (rows: number, count: number) => {
    const { bytes, read } = prepare(rows, count);
    let result: unknown[] = [];
    const walked = charactersWalked(() => {
      result = read();
    });
    expect(result).toEqual(documents(rows, count));
    return walked / bytes.length;
  };

  it("walks each character a few times, however many lines the file has", () => {
    const small = walkedPerByte(300, 4);
    const large = walkedPerByte(3000, 4);
    expect(large).toBeLessThan(small * 1.5);
    expect(large).toBeLessThan(12);
  });

  it("walks each character a few times, however many columns a line has", () => {
    const narrow = walkedPerByte(20, 10);
    const wide = walkedPerByte(20, 100);
    expect(wide).toBeLessThan(narrow * 1.5);
    expect(wide).toBeLessThan(12);
  });
});

describe("the positions of a reader", () => {
  const text = "é😀a\nñ;€\n\n😀😀;z".repeat(3);
  /** Where a character starts: an index between the two halves of 😀 is not one. */
  const starts = [...text].reduce<number[]>(
    (all, character) => [...all, (all.at(-1) as number) + character.length],
    [0],
  );

  it("are the same in any order as counted from the beginning", () => {
    const offsetOf = runningTotal(text, (part) => Buffer.byteLength(part, "utf8"));
    const character = characterInLine(text);
    for (const step of [1, 7, 11, starts.length - 1]) {
      for (let i = 0, at = 0; i < starts.length; i++, at = (at + step) % starts.length) {
        const index = starts[at] as number;
        const lineStart = text.lastIndexOf("\n", index - 1) + 1;
        expect(offsetOf(index)).toBe(Buffer.byteLength(text.slice(0, index)));
        expect(character(index === 0 ? 0 : lineStart, index)).toBe(
          [...text.slice(index === 0 ? 0 : lineStart, index)].length + 1,
        );
      }
    }
  });

  it("cost the distance from the last one, in both directions", () => {
    const long = "x".repeat(100_000);
    const offsetOf = runningTotal(long, (part) => part.length);
    offsetOf(90_000);
    expect(charactersWalked(() => offsetOf(90_010))).toBe(10);
    expect(charactersWalked(() => offsetOf(90_000))).toBe(10);
    // Back to the beginning, from the beginning.
    expect(charactersWalked(() => offsetOf(5))).toBe(5);
  });
});

describe("decoding a file of a single-byte encoding", () => {
  it.each([
    ["windows-1252, one sign at the end", "windows-1252", 0x41, 0x80, "€"],
    ["windows-1252, nothing but signs", "windows-1252", 0x80, 0x80, "€"],
    ["windows-1253, nothing but Greek letters", "windows-1253", 0xe1, 0xe2, "β"],
    ["cp850, nothing but accented letters", "cp850", 0x82, 0x8a, "è"],
  ])(
    "takes a few times its size in memory, 20 MB in a heap of 96 MiB: %s",
    async (...given) => {
      const [, encoding, most, last, letter] = given;
      // As numbers, the codes of the whole file would take 160 MB.
      const script = `
      import { decode } from "./src/encoding.ts";
      const bytes = new Uint8Array(20_000_000).fill(${most});
      bytes[bytes.length - 1] = ${last};
      const { text } = decode(bytes, "${encoding}");
      console.log(text.length, text.at(-1));
    `;
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--max-old-space-size=96", "--input-type=module", "-e", script],
        { cwd: new URL("../", import.meta.url), timeout: 50_000, killSignal: "SIGKILL" },
      );
      expect(stdout.trim()).toBe(`20000000 ${letter}`);
    },
    60_000,
  );
});
