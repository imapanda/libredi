import { describe, expect, it } from "vitest";
import { compileMapping } from "./evaluate.ts";
import { assertJson } from "./json-input.ts";

const refusal = (input: unknown, mostValues?: number): string => {
  try {
    assertJson(input, mostValues);
  } catch (error) {
    expect(error).toMatchObject({
      name: "MappingError",
      code: "INVALID_INPUT",
      field: null,
      position: null,
    });
    return (error as Error).message;
  }
  throw new Error("the input was accepted");
};

describe("assertJson", () => {
  it("accepts what JSON can hold", () => {
    const parsed: unknown = JSON.parse(
      '{"a":[1,2.5,-3e10,"x",true,false,null,{"b":{}}],"__proto__":{"own":1},"c":[],"d":"é"}',
    );
    for (const input of [parsed, null, "text", 12, true, [], {}, [[], [{}]], Object.create(null)]) {
      expect(() => assertJson(input)).not.toThrow();
    }
  });

  it("accepts a property that is undefined, which JSON leaves out, and a value that is shared", () => {
    const shared = { n: 1 };
    expect(() =>
      assertJson({ gone: undefined, a: shared, b: shared, c: [shared, shared] }),
    ).not.toThrow();
    expect(() => assertJson(undefined)).not.toThrow();
  });

  it("accepts nesting as deep as JSON.parse reads, without running out of stack", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i += 1) deep = [deep];
    expect(() => assertJson(deep)).not.toThrow();
  });

  it("refuses what the browser preview could never see, and says what and where", () => {
    expect(refusal({ lines: [{}, {}, { unit: () => 1 }] })).toBe(
      "The input has a function at lines[2].unit, which is not JSON.",
    );
    expect(refusal({ a: { b: 10n } })).toBe("The input has a BigInt at a.b, which is not JSON.");
    expect(refusal({ s: Symbol("x") })).toBe("The input has a symbol at s, which is not JSON.");
    expect(refusal({ d: new Date(0) })).toBe("The input has a Date at d, which is not JSON.");
    expect(refusal([new Map()])).toBe("The input has a Map at [0], which is not JSON.");
    expect(refusal({ s: new Set() })).toBe("The input has a Set at s, which is not JSON.");
    expect(refusal(new (class Order {})())).toBe(
      "The input has a Order at the root, which is not JSON.",
    );
    expect(refusal(() => 1)).toBe("The input has a function at the root, which is not JSON.");
    expect(refusal({ n: Number.NaN })).toBe("The input has NaN at n, which is not JSON.");
    expect(refusal([Number.POSITIVE_INFINITY])).toBe(
      "The input has Infinity at [0], which is not JSON.",
    );
    expect(refusal({ n: Number.NEGATIVE_INFINITY })).toBe(
      "The input has -Infinity at n, which is not JSON.",
    );
  });

  it("refuses a circular input, however the circle is closed, but not a value that is only shared", () => {
    const own: Record<string, unknown> = {};
    own["self"] = own;
    expect(refusal(own)).toBe("The input is circular at self.");
    const a: Record<string, unknown> = {};
    const b: Record<string, unknown> = { a };
    a["b"] = b;
    expect(refusal(a)).toBe("The input is circular at b.a.");
    const list: unknown[] = [];
    list.push({ list });
    expect(refusal(list)).toBe("The input is circular at [0].list.");
  });

  it("refuses a tree that shares its branches until it is a bomb, without looking at all of it", () => {
    let bomb: unknown = [1, 1];
    for (let i = 0; i < 60; i += 1) bomb = [bomb, bomb];
    expect(refusal(bomb, 10_000)).toBe(
      "The input has more than 10000 values, counting a shared one each time.",
    );
  });
});

describe("a compiled mapping", () => {
  const mapping = compileMapping({ fields: { a: { expression: "n" } } });

  it("refuses an input that is not JSON, with INVALID_INPUT", async () => {
    await expect(mapping.run({ n: 1, d: new Date(0) })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "The input has a Date at d, which is not JSON.",
    });
    expect(await mapping.run({ n: 1 })).toEqual({ a: 1 });
  });
});
