import { describe, expect, it } from "vitest";
import { growthOf, repeat, tooFast, type Work } from "./growth.ts";

/*
 * The measure itself: it must see what it is there for, and only that.
 */

/** Takes a time of the processor, whatever its speed. */
function spend(ms: number): void {
  const start = process.threadCpuUsage();
  let used = 0;
  while (used < ms) {
    for (let i = 0; i < 20_000; i++) sink = (sink * 31 + i) | 0;
    const { user, system } = process.threadCpuUsage(start);
    used = (user + system) / 1000;
  }
}
/** Something to do that the compiler cannot leave out. */
let sink = 0;

/** Work that costs so many milliseconds for so many thousands. */
const costing =
  (ms: (thousands: number) => number): Work =>
  (size) =>
  () =>
    spend(ms(size / 1000));
const proportional = costing((n) => 10 * n);
const quadratic = costing((n) => 10 * n * n);
/** A square behind work in proportion, which is most of the cost of a small file. */
const hidden = costing((n) => 10 * n + 10 * n * n);
/** Work in proportion that costs twice as much from a size on, as what no longer fits in a cache. */
const step = costing((n) => (n > 4 ? 20 : 10) * n);
/** Work on a table that outgrows the processor's caches: each item costs 1.6 times more, each time. */
const outgrowing = costing((n) => 5 * n ** Math.log2(Math.sqrt(4 * 1.6)));
/** Work that refuses at once what is larger than four thousand. */
const limited =
  (work: Work): Work =>
  (size) =>
    size > 4000 ? () => new RangeError("too large") : work(size);

const sorting: Work = (size) => {
  const values = Array.from({ length: size * 10 }, (_, i) => (i * 7919) % size);
  return () => values.toSorted((a, b) => a - b);
};

describe("the growth of a cost", () => {
  it("is in proportion, or nearly, for work that is", async () => {
    const measured = new Set<string>();
    expect(await tooFast({ proportional, sorting }, { measured })).toEqual([]);
    expect([...measured]).toEqual(["proportional", "sorting"]);
  }, 60_000);

  it("is told when it is the square of the input, or a part of it is", async () => {
    const found = await tooFast({ quadratic, hidden, proportional }, { from: 1000 });
    expect(found).toHaveLength(2);
    expect(found[0]).toMatch(
      /^quadratic: 1000 cost [\d.]+ ms and 4000 [\d.]+ ms, 1\d\.\d times more/,
    );
    expect(found[1]).toMatch(/^hidden: /);
  }, 60_000);

  it("is not a step that comes once, nor what a table costs as it outgrows the caches", async () => {
    expect(await tooFast({ step, outgrowing }, { from: 4000 })).toEqual([]);
  }, 60_000);

  it("is that of the largest inputs the work takes, when it refuses those past a limit", async () => {
    const works = { quadratic: limited(quadratic), proportional: limited(proportional) };
    // More than the work costs at its limit: the next size is asked for, and refused.
    const found = await tooFast(works, { from: 1000, enough: 320 });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^quadratic: 1000 cost [\d.]+ ms and 4000 /);
  }, 60_000);

  it("does not matter for work that costs nothing at the largest input", async () => {
    const growth = await growthOf(() => () => 1, { most: 4000 });
    expect(growth).toMatchObject({ ratio: null, size: 1000 });
  });

  it("makes inputs of numbered parts", () => {
    expect(repeat(3, (n) => `${n};`)).toBe("1;2;3;");
  });
});
