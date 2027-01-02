import Ajv2020 from "ajv/dist/2020.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { workingTree } from "./baseline.ts";
import { type CompareOptions, compareSchemas } from "./json-schema.ts";
import { type Schema, SchemaSet } from "./schema.ts";

/** What breaks from one schema to the other, both in files of their own. */
function compare(before: Schema, after: Schema, options: CompareOptions): string[] {
  const side = (schema: Schema) => {
    const set = new SchemaSet(new Map([["a.json", schema]]));
    return { set, schema: set.root("a.json") };
  };
  return compareSchemas(side(before), side(after), "a:", options);
}
const accepts = (before: Schema, after: Schema) => compare(before, after, { side: "accepts" });
const gives = (before: Schema, after: Schema) => compare(before, after, { side: "gives" });

const closed = (properties: Record<string, Schema>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const text = { type: "string" };

describe("what users write (accepts)", () => {
  it.each<[string, Schema, Schema, string[]]>([
    [
      "a removed property",
      closed({ a: text, b: text }),
      closed({ a: text }),
      ["a: b: is no longer accepted"],
    ],
    [
      "a renamed property",
      closed({ gln: text }, ["gln"]),
      closed({ glnCode: text }, ["glnCode"]),
      ["a: glnCode: is now required", "a: gln: is no longer accepted"],
    ],
    [
      "a removed property of an open object",
      { properties: { a: text } },
      { properties: {} },
      ["a: a: is no longer read"],
    ],
    [
      "a property that becomes required",
      closed({ a: text }),
      closed({ a: text }, ["a"]),
      ["a: a: is now required"],
    ],
    [
      "an object that closes",
      { type: "object" },
      { type: "object", additionalProperties: false },
      ["a: unknown properties are no longer accepted"],
    ],
    [
      "a narrowed type",
      { type: ["string", "null"] },
      text,
      ["a: type null or string becomes string"],
    ],
    [
      "a number that must be whole",
      { type: "number" },
      { type: "integer" },
      ["a: type number becomes integer"],
    ],
    ["a type on what had none", {}, { type: "object" }, ["a: type any becomes object"]],
    [
      "a value taken out of an enumeration",
      { enum: ["x", "y"] },
      { enum: ["y", "z"] },
      ['a: the value "x" is no longer accepted'],
    ],
    [
      "a text that becomes an enumeration",
      text,
      { enum: ["x"] },
      ['a: any value becomes one of ["x"]'],
    ],
    [
      "an enumeration that gets a pattern",
      { enum: ["x", "Y"] },
      { type: "string", pattern: "^[a-z]$" },
      ['a: the value "Y" is no longer accepted'],
    ],
    [
      "a shorter limit",
      { ...text, maxLength: 35 },
      { ...text, maxLength: 17 },
      ["a: maxLength 35 becomes 17"],
    ],
    [
      "a limit where there was none",
      text,
      { ...text, minLength: 1 },
      ["a: minLength none becomes 1"],
    ],
    [
      "a smaller range",
      { type: "integer" },
      { type: "integer", minimum: 0 },
      ["a: minimum none becomes 0"],
    ],
    [
      "a coarser step",
      { type: "integer" },
      { type: "integer", multipleOf: 5 },
      ["a: multipleOf none becomes 5"],
    ],
    [
      "another pattern",
      { ...text, pattern: "^a" },
      { ...text, pattern: "^ab" },
      ['a: pattern "^a" becomes "^ab"'],
    ],
    ["a format", text, { ...text, format: "date" }, ['a: format none becomes "date"']],
    [
      "fewer items",
      { type: "array", items: text },
      { type: "array", items: text, maxItems: 3 },
      ["a: maxItems none becomes 3"],
    ],
    [
      "items that must be unique",
      { type: "array" },
      { type: "array", uniqueItems: true },
      ["a: items must now be unique"],
    ],
    [
      "narrower items",
      { type: "array", items: {} },
      { type: "array", items: text },
      ["a: []: type any becomes string"],
    ],
    [
      "another default",
      { ...text, default: "," },
      { ...text, default: ";" },
      ['a: default "," becomes ";"'],
    ],
    ["a default that is gone", { ...text, default: "," }, text, ['a: default "," becomes none']],
    [
      "a map whose values narrow",
      { type: "object", additionalProperties: {} },
      { type: "object", additionalProperties: text },
      ["a: .*: type any becomes string"],
    ],
    [
      "names that get a rule",
      { type: "object" },
      { type: "object", propertyNames: { maxLength: 3 } },
      ["a: (names): maxLength none becomes 3"],
    ],
    [
      "a property that needs another",
      closed({ a: text, b: text }),
      { ...closed({ a: text, b: text }), dependentRequired: { a: ["b"] } },
      ["a: a: now needs b beside it"],
    ],
    ["an exclusion", text, { ...text, not: { enum: ["x"] } }, ['a: now refuses {"enum":["x"]}']],
    [
      "an alternative that is gone",
      { oneOf: [text, { type: "null" }] },
      { oneOf: [text] },
      ["a: [alternative 2]: type null becomes string"],
    ],
    [
      "two alternatives that now overlap",
      { oneOf: [{ enum: ["x"] }, { enum: ["y"] }] },
      { oneOf: [{ enum: ["x"] }, { enum: ["x", "y"] }] },
      ["a: [alternative 1]: may now match two alternatives (1 and 2), which is refused"],
    ],
    [
      "a condition",
      { type: "object" },
      // biome-ignore lint/suspicious/noThenProperty: a keyword of JSON Schema
      { type: "object", if: { required: ["a"] }, then: { required: ["b"] } },
      ['a: if, then, else change: [{"required":["a"]},{"required":["b"]},null]'],
    ],
    [
      "what a condition asks for",
      // biome-ignore lint/suspicious/noThenProperty: a keyword of JSON Schema
      { type: "object", if: { required: ["a"] }, then: { required: ["b"] } },
      // biome-ignore lint/suspicious/noThenProperty: a keyword of JSON Schema
      { type: "object", if: { required: ["a"] }, then: { required: ["b", "c"] } },
      ["a: [then].c: is now required"],
    ],
    [
      "a bound that leaves its number out",
      { type: "number", minimum: 0 },
      { type: "number", exclusiveMinimum: 0 },
      ["a: exclusiveMinimum minimum 0 becomes 0"],
    ],
    [
      "fewer of what an array must contain",
      { type: "array", contains: text },
      { type: "array", contains: text, maxContains: 1 },
      ["a: maxContains changes: 1"],
    ],
  ])("%s", (_, before, after, expected) => {
    expect(accepts(before, after)).toEqual(expected);
  });

  it.each<[string, Schema, Schema]>([
    ["a new optional property", closed({ a: text }), closed({ a: text, b: text })],
    ["a property that is no longer required", closed({ a: text }, ["a"]), closed({ a: text })],
    ["a wider type", { type: "integer" }, { type: ["number", "null"] }],
    ["a new value", { enum: ["x"] }, { enum: ["x", "y"] }],
    ["an enumeration that opens", { enum: ["x"] }, text],
    ["a longer limit", { ...text, minLength: 2, maxLength: 3 }, { ...text, minLength: 1 }],
    [
      "a length that the pattern asked for already",
      { ...text, pattern: "^[a-z]+$" },
      { ...text, pattern: "^[a-z]+$", minLength: 1 },
    ],
    ["a pattern that is gone", { ...text, pattern: "^a" }, text],
    [
      "a new alternative",
      { oneOf: [text, { type: "null" }] },
      { oneOf: [text, { type: "null" }, { type: "integer" }] },
    ],
    [
      "an alternative written as a type",
      { anyOf: [text, { type: "null" }] },
      { type: ["string", "null"] },
    ],
    [
      "a type written as alternatives",
      { type: ["string", "null"] },
      { anyOf: [{ type: "null" }, text] },
    ],
    ["a constant that becomes an enumeration", { const: 1 }, { enum: [1, 2] }],
    ["other words", { ...text, description: "a" }, { ...text, description: "b", title: "c" }],
    ["a new default", text, { ...text, default: "x" }],
    [
      "a name moved to a definition",
      closed({ a: text }),
      { ...closed({ a: { $ref: "#/$defs/t" } }), $defs: { t: text } },
    ],
    [
      "a new property that a condition refuses",
      // biome-ignore lint/suspicious/noThenProperty: a keyword of JSON Schema
      { ...closed({ a: text }), if: { required: ["a"] }, then: { properties: { a: true } } },
      {
        ...closed({ a: text, b: text }),
        if: { required: ["a"] },
        // biome-ignore lint/suspicious/noThenProperty: a keyword of JSON Schema
        then: { properties: { a: true, b: false } },
      },
    ],
    [
      "a bound further away, whichever keyword says it",
      { type: "number", minimum: 0, exclusiveMaximum: 5 },
      { type: "number", exclusiveMinimum: -1, maximum: 5 },
    ],
  ])("lets through %s", (_, before, after) => {
    expect(accepts(before, after)).toEqual([]);
  });

  it("counts a new value of an enumeration that the readers of the document list", () => {
    const options = { side: "accepts", closedEnums: true } as const;
    expect(compare({ enum: ["x"] }, { enum: ["x", "y"] }, options)).toEqual([
      'a: the value "y" is added, which a reader does not expect',
    ]);
  });
});

describe("what Libredi writes (gives)", () => {
  it.each<[string, Schema, Schema, string[]]>([
    [
      "a removed property",
      closed({ a: text, b: text }, ["a", "b"]),
      closed({ a: text }, ["a"]),
      ["a: b: is no longer given"],
    ],
    [
      "a property that becomes optional",
      closed({ a: text }, ["a"]),
      closed({ a: text }),
      ["a: a: may now be missing"],
    ],
    [
      "a value that may now be null",
      text,
      { type: ["string", "null"] },
      ["a: type string becomes null or string"],
    ],
    ["another type", { type: "integer" }, text, ["a: type integer becomes string"]],
    ["another constant", { const: 1 }, { const: 2 }, ["a: the value [1] becomes [2]"]],
    ["an enumeration that opens", { enum: ["x"] }, text, ['a: one of ["x"] becomes any value']],
    [
      "another form",
      { ...text, pattern: "^[0-9]+$" },
      text,
      ['a: pattern "^[0-9]+$" becomes none'],
    ],
    [
      "an alternative that is gone",
      { oneOf: [closed({ k: { const: "a" } }, ["k"]), closed({ k: { const: "b" } }, ["k"])] },
      { oneOf: [closed({ k: { const: "a" } }, ["k"])] },
      ['a: [alternative 2].k: the value ["b"] becomes ["a"]'],
    ],
    [
      "a new alternative of another type",
      { oneOf: [text, { type: "integer" }] },
      { oneOf: [text, { type: "integer" }, { type: "null" }] },
      ["a: type integer or string becomes null or integer or string"],
    ],
  ])("%s", (_, before, after, expected) => {
    expect(gives(before, after)).toEqual(expected);
  });

  it.each<[string, Schema, Schema]>([
    [
      "a new property, of a closed object too",
      closed({ a: text }),
      closed({ a: text, b: text }, ["b"]),
    ],
    ["a property that is now always there", closed({ a: text }), closed({ a: text }, ["a"])],
    ["a new value of an enumeration", { enum: ["x"] }, { enum: ["x", "y"] }],
    ["a value that is no longer null", { type: ["string", "null"] }, text],
    ["another limit", { ...text, maxLength: 35 }, { ...text, maxLength: 70 }],
    [
      "a new alternative",
      { oneOf: [closed({ k: { const: "a" } }, ["k"])] },
      { oneOf: [closed({ k: { const: "a" } }, ["k"]), closed({ k: { const: "b" } }, ["k"])] },
    ],
  ])("lets through %s", (_, before, after) => {
    expect(gives(before, after)).toEqual([]);
  });
});

describe("the comparison", () => {
  it("names a definition once, whatever refers to it, and ends on a schema that holds itself", () => {
    const tree = (name: Schema) => ({
      $ref: "#/$defs/node",
      $defs: {
        node: {
          ...closed({ name, left: { $ref: "#/$defs/node" }, right: { $ref: "#/$defs/node" } }),
        },
      },
    });
    expect(accepts(tree(text), tree(text))).toEqual([]);
    expect(accepts(tree(text), tree({ ...text, maxLength: 3 }))).toEqual([
      "a.json: node.name: maxLength none becomes 3",
    ]);
  });

  it("cuts a long value and tells two of them apart", () => {
    const long = (end: string) => ({ ...text, pattern: `^${"[a-z]".repeat(30)}${end}$` });
    const [one] = accepts(text, long("a"));
    const [other] = accepts(text, long("b"));
    expect(one).toMatch(/^a: pattern none becomes "\^(\[a-z\])+.*\.\.\. \(hash \d{8}\)$/);
    expect(one).not.toBe(other);
  });

  it("lists a keyword it does not know when it changes, and only then", () => {
    const odd = { ...text, minimumLength: 2 };
    const found = ["a: minimumLength changes, which the comparison cannot read"];
    expect(accepts(text, odd)).toEqual(found);
    expect(gives(odd, text)).toEqual(found);
    expect(accepts({ ...odd, maxLength: 1 }, { ...odd, maxLength: 2 })).toEqual([]);
    expect(accepts(text, { ...text, externalDocs: { url: "https://example.com" } })).toEqual([]);
  });

  it("follows a reference by the path of a file, or by its $id", () => {
    const set = (maxLength: number) => {
      const common = { $id: "https://example.com/v1/b.json", $defs: { t: { ...text, maxLength } } };
      const both = { type: "array", items: { $ref: `${common.$id}#/$defs/t` } };
      const near = { type: "array", items: { $ref: "b.json#/$defs/t" } };
      const files = { "x/a.json": both, "x/c.json": near, "x/b.json": common };
      return new SchemaSet(new Map(Object.entries(files)));
    };
    for (const file of ["x/a.json", "x/c.json"]) {
      const [before, after] = [set(5), set(3)].map((one) => ({ set: one, schema: one.root(file) }));
      expect(
        compareSchemas(before as never, after as never, `${file}:`, { side: "accepts" }),
      ).toEqual(["x/b.json: t: maxLength 5 becomes 3"]);
    }
  });

  it("refuses a reference it cannot follow", () => {
    expect(() => accepts(text, { $ref: "#name" })).toThrow(/no anchor/);
  });

  it("finds no difference between a contract of this repository and itself", () => {
    const tree = workingTree();
    const files = tree.paths.filter((path) => /^contracts\/.*\.schema\.json$/.test(path));
    expect(files.length).toBeGreaterThan(15);
    const load = () => new SchemaSet(new Map(files.map((f) => [f, JSON.parse(tree.text(f))])));
    const [one, other] = [load(), load()];
    for (const file of files) {
      for (const side of ["accepts", "gives"] as const) {
        const [a, b] = [one, other].map((set) => ({ set, schema: set.root(file) }));
        expect(compareSchemas(a as never, b as never, file, { side, closedEnums: true })).toEqual(
          [],
        );
      }
    }
  });
});

/*
 * The comparison is a proof: when it lists nothing, every document of the earlier schema is one of
 * the later. Checked on random pairs of schemas with documents made for them, against Ajv.
 */
describe("when nothing is listed, every document accepted before is accepted after", () => {
  const RUNS = Number(process.env["LIBREDI_FUZZ_RUNS"] ?? 500);
  const word = fc.constantFrom("a", "b", "ab", "abc", "", "1");
  const size = fc.integer({ min: 0, max: 3 });
  const leaf: fc.Arbitrary<Schema> = fc.oneof(
    fc.constant<Schema>({}),
    fc.constant<Schema>({ type: "null" }),
    fc.record(
      {
        type: fc.constant("string"),
        minLength: size,
        maxLength: size,
        pattern: fc.constantFrom("^a", "b$"),
      },
      { requiredKeys: ["type"] },
    ),
    fc.record(
      {
        type: fc.constantFrom("integer", "number"),
        minimum: size,
        maximum: size,
        multipleOf: fc.constantFrom(1, 2),
      },
      { requiredKeys: ["type"] },
    ),
    fc
      .uniqueArray(fc.oneof(word, size, fc.constant(null)), { minLength: 1, maxLength: 3 })
      .map((values) => ({ enum: values })),
    word.map((value) => ({ const: value })),
  );
  const { schema } = fc.letrec<{ schema: Schema }>((tie) => ({
    schema: fc.oneof(
      { maxDepth: 2, depthIdentifier: "schema" },
      leaf,
      fc.record(
        {
          type: fc.constant("object"),
          properties: fc.dictionary(fc.constantFrom("p", "q"), tie("schema"), {
            maxKeys: 2,
            noNullPrototype: true,
          }),
          required: fc.uniqueArray(fc.constantFrom("p", "q"), { maxLength: 2 }),
          additionalProperties: fc.oneof(fc.constant(false), tie("schema")),
        },
        { requiredKeys: ["type", "additionalProperties"] },
      ),
      fc.record(
        {
          type: fc.constant("array"),
          items: tie("schema"),
          minItems: size,
          maxItems: size,
          uniqueItems: fc.constant(true),
        },
        { requiredKeys: ["type"] },
      ),
      fc.array(tie("schema"), { minLength: 1, maxLength: 2 }).map((list) => ({ anyOf: list })),
      fc.array(tie("schema"), { minLength: 1, maxLength: 2 }).map((list) => ({ oneOf: list })),
      fc.array(tie("schema"), { minLength: 1, maxLength: 2 }).map((list) => ({ allOf: list })),
      fc
        .record(
          // biome-ignore lint/suspicious/noThenProperty: a keyword of JSON Schema
          { if: tie("schema"), then: tie("schema"), else: tie("schema") },
          { requiredKeys: ["if"] },
        )
        .map((one) => one as Schema),
      tie("schema").map((inner) => ({ not: inner })),
    ),
  }));
  const document = fc.letrec<{ value: unknown }>((tie) => ({
    value: fc.oneof(
      { maxDepth: 2, depthIdentifier: "value" },
      word,
      size,
      fc.constantFrom(null, true, 1.5),
      fc.dictionary(fc.constantFrom("p", "q", "r"), tie("value"), {
        maxKeys: 3,
        noNullPrototype: true,
      }),
      fc.array(tie("value"), { maxLength: 3 }),
    ),
  })).value;

  const check = (before: Schema, after: Schema, documents: readonly unknown[]): boolean => {
    if (accepts(before, after).length > 0) return false;
    const ajv = new Ajv2020({ strict: false });
    const [old, now] = [ajv.compile(before), ajv.compile(after)];
    for (const value of documents) {
      if (old(value)) expect(now(value), JSON.stringify({ before, after, value })).toBe(true);
    }
    return true;
  };

  it("for any two schemas", () => {
    let proved = 0;
    fc.assert(
      fc.property(
        schema,
        schema,
        fc.array(document, { minLength: 20, maxLength: 20 }),
        (a, b, documents) => {
          if (check(a, b, documents)) proved++;
        },
      ),
      { numRuns: RUNS, seed: 20270101 },
    );
    expect(proved).toBeGreaterThan(20);
  }, 60_000);

  it("for a schema and a small change of it", () => {
    let proved = 0;
    const change = fc.record({ keyword: fc.nat(), value: fc.oneof(schema, size) });
    fc.assert(
      fc.property(
        schema,
        change,
        fc.array(document, { minLength: 20, maxLength: 20 }),
        (a, { keyword, value }, documents) => {
          const b = structuredClone(a) as Record<string, unknown>;
          const keywords = Object.keys(b);
          const changed = keywords[keyword % Math.max(1, keywords.length)];
          if (changed === undefined) return;
          if (
            ["minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems"].includes(
              changed,
            )
          ) {
            b[changed] = typeof value === "number" ? value : 1;
          } else if (["items", "additionalProperties", "not", "then", "else"].includes(changed)) {
            b[changed] = typeof value === "number" ? false : value;
          } else if (["anyOf", "oneOf", "allOf"].includes(changed)) {
            (b[changed] as unknown[]).push(typeof value === "number" ? {} : value);
          } else delete b[changed];
          if (check(a, b as Schema, documents)) proved++;
        },
      ),
      { numRuns: RUNS, seed: 20270102 },
    );
    expect(proved).toBeGreaterThan(50);
  }, 60_000);
});
