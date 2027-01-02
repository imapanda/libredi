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
  const values = Array.from({ length: size }, (_, i) => (i * 7919) % size);
  return () => values.toSorted((a, b) => a - b);
};
const quadratic: Work = (size) => () => spin(size * size);
/** A list copied for each item added to it, the way this happens in real code. */
const copying: Work = (size) => () => {
  let list: readonly number[] = [];
  for (let i = 0; i < size; i++) list = [...list, i];
  return list;
};

describe("the growth of a cost", () => {
  it("is in proportion, or nearly, for work that is", async () => {
    const measured = new Set<string>();
    expect(await tooFast({ proportional, sorting }, { most: 256_000, measured })).toEqual([]);
    expect([...measured]).toEqual(["proportional", "sorting"]);
  }, 60_000);

  it("is told when it is the square of the input", async () => {
    const found = await tooFast({ quadratic, proportional, copying });
    expect(found).toHaveLength(2);
    expect(found[0]).toMatch(
      /^quadratic: \d+ cost [\d.]+ ms and \d+ [\d.]+ ms, \d+\.\d times more/,
    );
    expect(found[1]).toMatch(/^copying: /);
  }, 60_000);

  it("does not matter for work that costs nothing at the largest input", async () => {
    const growth = await growthOf(() => () => 1, { most: 4000 });
    expect(growth).toMatchObject({ ratio: null, size: 1000 });
  });

  it("makes inputs of numbered parts", () => {
    expect(repeat(3, (n) => `${n};`)).toBe("1;2;3;");
  });
});
