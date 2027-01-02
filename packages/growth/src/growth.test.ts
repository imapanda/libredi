import { describe, expect, it } from "vitest";
import { growthOf, repeat, tooFast, type Work } from "./growth.ts";

/*
 * The measure itself: it must see what it is there for, and only that.
 */

/** Something to do that the compiler cannot leave out. */
let sink = 0;
const spin = (rounds: number) => {
  for (let i = 0; i < rounds; i++) sink = (sink * 31 + i) | 0;
};

const proportional: Work = (size) => () => spin(size * 2000);
const sorting: Work = (size) => {
  const values = Array.from({ length: size * 10 }, (_, i) => (i * 7919) % size);
  return () => values.toSorted((a, b) => a - b);
};
const quadratic: Work = (size) => () => spin(10 * size * size);
/** A square behind work in proportion, which is most of the cost of a small file. */
const hidden: Work = (size) => () => spin(size * 20_000 + 6 * size * size);
/** Work in proportion that costs twice as much from a size on, as what no longer fits in a cache. */
const step: Work = (size) => () => spin(size * (size > 4000 ? 20_000 : 10_000));

describe("the growth of a cost", () => {
  it("is in proportion, or nearly, for work that is", async () => {
    const measured = new Set<string>();
    expect(await tooFast({ proportional, sorting }, { most: 256_000, measured })).toEqual([]);
    expect([...measured]).toEqual(["proportional", "sorting"]);
  }, 60_000);

  it("is told when it is the square of the input, or a part of it is", async () => {
    const found = await tooFast({ quadratic, hidden, proportional }, { from: 1000, enough: 2 });
    expect(found).toHaveLength(2);
    expect(found[0]).toMatch(
      /^quadratic: \d+ cost [\d.]+ ms and \d+ [\d.]+ ms, \d+\.\d times more/,
    );
    expect(found[1]).toMatch(/^hidden: /);
  }, 60_000);

  it("is not a step that comes once", async () => {
    expect(await tooFast({ step }, { from: 4000, enough: 2 })).toEqual([]);
  }, 60_000);

  it("does not matter for work that costs nothing at the largest input", async () => {
    const growth = await growthOf(() => () => 1, { most: 4000 });
    expect(growth).toMatchObject({ ratio: null, size: 1000 });
  });

  it("makes inputs of numbered parts", () => {
    expect(repeat(3, (n) => `${n};`)).toBe("1;2;3;");
  });
});
