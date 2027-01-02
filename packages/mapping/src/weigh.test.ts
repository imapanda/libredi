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

  describe("of a value built step by step", () => {
    /** The weight of a value read whole, and its levels. */
    const whole = (value: unknown): [size: number, levels: number] => {
      if (typeof value === "string") return [value.length + 2, 0];
      if (typeof value !== "object" || value === null) return [8, 0];
      const parts = Object.entries(value).map(([key, child]) => {
        const [size, levels] = whole(child);
        return [size + (Array.isArray(value) ? 1 : key.length + 4), levels] as const;
      });
      return [
        parts.reduce((sum, [size]) => sum + size, 2),
        1 + Math.max(0, ...parts.map(([, levels]) => levels)),
      ];
    };
    const expectWhole = (one: Scale, value: object): void => {
      const [size, levels] = whole(value);
      expect(one.check(value)).toBe(size);
      // As many lists around it as the limit of 20 levels leaves, and not one more.
      const wrapped = (times: number): object =>
        Array.from({ length: times }).reduce<object>((inner) => [inner], value);
      expect(() => one.check(wrapped(20 - levels))).not.toThrow();
      expect(() => one.check(wrapped(21 - levels))).toThrow();
    };
    const part: fc.Arbitrary<unknown> = fc.oneof(
      fc.integer(),
      fc.constant("x".repeat(600)),
      fc.record({ n: fc.integer(), code: fc.string({ maxLength: 4 }) }),
      fc.constant([[["deep"]]]),
    );

    it("is that of the value read whole, for a list", () => {
      const step = fc.tuple(fc.constantFrom("end", "start", "middle", "drop", "other"), part);
      const start = fc.array(part, { minLength: 30, maxLength: 40 });
      fc.assert(
        fc.property(start, fc.array(step, { maxLength: 12 }), (first, steps) => {
          const one = scale(1e9, 20);
          const before = [first];
          for (const [how, item] of steps) {
            const list = before.at(-1) as unknown[];
            const half = list.length >> 1;
            if (how === "end") before.push([...list, item]);
            else if (how === "start") before.push([item, ...list]);
            else if (how === "middle")
              before.push([...list.slice(0, half), item, ...list.slice(half)]);
            else if (how === "drop") before.push(list.slice(1));
            else before.push([...(before[0] as unknown[]), item, ...list]);
            expectWhole(one, before.at(-1) as unknown[]);
          }
        }),
      );
    });

    it("is that of the value read whole, for the objects of $merge", () => {
      const key = fc.constantFrom("a", "b", "c", "dd", "__proto__", "constructor");
      const object = fc
        .dictionary(key, part, { maxKeys: 3 })
        .map((entries) => Object.assign(Object.create(null) as object, entries));
      fc.assert(
        fc.property(fc.array(fc.array(object, { maxLength: 3 }), { maxLength: 8 }), (steps) => {
          const one = scale(1e9, 20);
          let value: Record<string, unknown> = { heavy: "x".repeat(2_000) };
          for (const others of steps) {
            one.check(value);
            const objects = [value, ...others] as Record<string, unknown>[];
            value = one.merge(objects);
            expect(Object.entries(value)).toEqual(
              Object.entries(Object.assign(Object.create(null) as object, ...objects)),
            );
            expectWhole(one, value);
          }
        }),
      );
    });

    it("refuses a merge that is too large, or nests too deep", () => {
      const half = { a: "x".repeat(600) };
      const one = scale(1_500, 3);
      one.check(half);
      const heavy = { b: "x".repeat(1_100) };
      one.check(heavy);
      expect(() => one.merge([heavy, half])).toThrow(
        expect.objectContaining({ code: "TOO_LONG", limit: "maxValueSize" }),
      );
      expect(() => one.merge([heavy, { c: [[[1]]] }])).toThrow(
        expect.objectContaining({ code: "TOO_DEEP", limit: "maxNesting" }),
      );
    });

    it("reads each item once or so, not at each step", () => {
      let reads = 0;
      const line = () =>
        Object.defineProperty({}, "n", {
          enumerable: true,
          get: () => {
            reads++;
            return 1;
          },
        });
      for (const add of [
        (one: Scale, { rows }: { rows: unknown[] }) => {
          const next = { total: 1, rows: [...rows, line()] };
          one.check(next);
          return next;
        },
        (one: Scale, { rows }: { rows: unknown[] }) => {
          const next = { total: 1, rows: [line(), ...rows] };
          one.check(next);
          return next;
        },
      ]) {
        reads = 0;
        const one = scale(1e9);
        let value: { rows: unknown[] } = { rows: [] };
        for (let i = 0; i < 2_000; i++) value = add(one, value);
        // The lists too light to be remembered are read whole: 100 items of 10 characters or so.
        expect(reads).toBeLessThan(12_000);
      }
      reads = 0;
      const one = scale(1e9);
      let table: Record<string, unknown> = {};
      for (let i = 0; i < 2_000; i++) {
        table = one.merge([table, { [`key ${i}`]: line() }]);
        one.check(table);
      }
      expect(reads).toBeLessThan(12_000);
    });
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
