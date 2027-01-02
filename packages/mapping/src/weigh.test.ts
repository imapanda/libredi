import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "./limits.ts";
import { longerThan, Scale } from "./weigh.ts";

const scale = (maxValueSize: number, maxNesting = 100) =>
  new Scale({ ...DEFAULT_LIMITS, maxValueSize, maxNesting });

/** `n` levels of an object that holds the level under it twice. */
const doubled = (n: number, leaf: unknown): object => {
  let value: unknown = leaf;
  for (let i = 0; i < n; i++) value = { l: value, r: value };
  return value as object;
};

describe("Scale", () => {
  it("counts a shared part each time it appears, without reading it each time", () => {
    // 2^60 leaves: never read one by one.
    expect(() => scale(1e7).check(doubled(60, 1))).toThrow(
      expect.objectContaining({ code: "TOO_LONG", limit: "maxValueSize" }),
    );
    expect(() => scale(1e7).check(doubled(15, 1))).not.toThrow();
  });

  it("refuses a value that nests too deep, a cycle included", () => {
    const nested = (levels: number, leaf: unknown): object =>
      Array.from({ length: levels }).reduce((value) => [value], leaf) as object;
    expect(() => scale(1e7).check(nested(100, 1))).not.toThrow();
    const tooDeep = expect.objectContaining({ code: "TOO_DEEP", limit: "maxNesting" });
    expect(() => scale(1e7).check(nested(101, 1))).toThrow(tooDeep);
    const cycle: unknown[] = [];
    cycle.push(cycle, cycle);
    expect(() => scale(1e7).check(cycle)).toThrow(tooDeep);
  });

  it("knows the levels of a heavy value it has weighed before", () => {
    const one = scale(1e7);
    let value: unknown = "x".repeat(5_000);
    const wrap = () => {
      value = { x: value };
      one.check(value as object);
    };
    for (let i = 0; i < 100; i++) wrap();
    expect(wrap).toThrow(expect.objectContaining({ limit: "maxNesting" }));
  });

  it("never finds a value of JSON lighter than a fraction of its text", () => {
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 6 }), (value) => {
        if (typeof value !== "object" || value === null) return;
        const text = JSON.stringify(value).length;
        if (text < 40) return;
        // A character can take 6 as JSON (\\u0000), a number 24 where 8 are counted.
        expect(() => scale(Math.floor(text / 6) - 1).check(value)).toThrow();
      }),
    );
  });
});

describe("longerThan", () => {
  it("says so only of a text that is longer, whatever the indentation", () => {
    fc.assert(
      fc.property(
        fc.jsonValue({ maxDepth: 5 }),
        fc.nat(400),
        fc.constantFrom(0, 2),
        (value, most, indent) => {
          const { length } = JSON.stringify(value, null, indent);
          if (longerThan(value, most, indent)) expect(length).toBeGreaterThan(most);
          // And it misses by no more than the escapes of the text and the digits of the numbers.
          else expect(length).toBeLessThanOrEqual(most * 8 + 24);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("stops reading a value that shares its parts", () => {
    expect(longerThan(doubled(60, 1), 1_000_000)).toBe(true);
  });
});
