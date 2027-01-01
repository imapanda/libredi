import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Line, linesOf } from "./lines.ts";

async function* chunks(parts: readonly (Buffer | string)[]) {
  yield* parts;
}
async function all(parts: readonly (Buffer | string)[], longest = 100): Promise<Line[]> {
  const lines: Line[] = [];
  for await (const line of linesOf(chunks(parts), longest)) lines.push(line);
  return lines;
}

describe("the lines of a stream", () => {
  it("are the same wherever the stream is cut, in the middle of a character included", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.string({ unit: "grapheme", maxLength: 12 }).filter((l) => !/[\r\n]/.test(l))),
        fc.integer({ min: 1, max: 7 }),
        async (lines, size) => {
          const bytes = Buffer.from(lines.map((line) => `${line}\n`).join(""));
          const parts = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) =>
            bytes.subarray(i * size, (i + 1) * size),
          );
          expect((await all(parts)).map(({ text }) => text)).toEqual(lines);
        },
      ),
    );
  });

  it("end with a line feed, with a carriage return before it or not, and the last with nothing", async () => {
    expect(await all(["a\r\nb\n\nc"])).toEqual([
      { text: "a", length: 1 },
      { text: "b", length: 1 },
      { text: "", length: 0 },
      { text: "c", length: 1 },
    ]);
  });

  it("are cut, and keep their length, when they are too long", async () => {
    const part = "x".repeat(64 * 1024);
    let sent = 0;
    async function* endless() {
      for (; sent < 200; sent++) yield part;
      yield "\nnext\n";
    }
    const lines: Line[] = [];
    for await (const line of linesOf(endless(), 10)) lines.push(line);
    expect(lines).toEqual([
      { text: "x".repeat(10), length: 200 * part.length },
      { text: "next", length: 4 },
    ]);
  });
});
