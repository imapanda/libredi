import { evaluateMapping } from "@libredi/contracts/reference-evaluator";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MappingError } from "./errors.ts";
import { compileMapping, DEFAULT_LIMITS, type Mapping, UNAVAILABLE_FUNCTIONS } from "./evaluate.ts";
import { example, exampleNames } from "./testing.ts";

/** The runner's result, or the code of its error. */
async function outcome(mapping: Mapping, input: unknown): Promise<unknown> {
  try {
    return await compileMapping(mapping).run(input);
  } catch (error) {
    return { error: (error as MappingError).code };
  }
}

/** The reference evaluator's result, or the fact that it threw. */
async function reference(mapping: Mapping, input: unknown): Promise<unknown> {
  try {
    return await evaluateMapping(mapping as Parameters<typeof evaluateMapping>[0], input);
  } catch {
    return { error: true };
  }
}

const lookups = { t: { x: "X" } };

/** Small mappings, one rule of contracts/mapping/README.md each, with an input. */
const RULES: [string, Mapping, unknown][] = [
  ["leaves out a property that gives nothing", { fields: { a: { expression: "missing" } } }, {}],
  ["leaves out null", { fields: { a: { expression: "null" } } }, {}],
  [
    "leaves out an empty group",
    { fields: { g: { fields: { a: { expression: "missing" } } }, b: { expression: "1" } } },
    {},
  ],
  [
    "takes one value as a list of one",
    { fields: { l: { forEach: "row", fields: { v: { expression: "v" } } } } },
    { row: { v: "a" } },
  ],
  [
    "leaves out a forEach with no item and empty items",
    {
      fields: {
        l: { forEach: "rows", fields: { v: { expression: "v" } } },
        m: { forEach: "none", fields: { v: { expression: "v" } } },
      },
    },
    { rows: [{}, { v: "b" }, {}] },
  ],
  [
    "numbers the items from 0 and reads $root",
    {
      fields: {
        l: {
          forEach: "rows",
          fields: { i: { expression: "$index" }, t: { expression: "$root.top" } },
        },
      },
    },
    { top: "T", rows: [{}, {}] },
  ],
  [
    "nests forEach, with $index of the innermost",
    {
      fields: {
        l: {
          forEach: "rows",
          fields: { m: { forEach: "items", fields: { i: { expression: "$index" } } } },
        },
      },
    },
    { rows: [{ items: [1, 2] }, { items: 3 }] },
  ],
  [
    "always gives an array with []",
    { fields: { n: { expression: "rows.note[]" } } },
    { rows: { note: "a" } },
  ],
  [
    "reads a lookup",
    { lookups, fields: { u: { expression: "$lookup($lookups.t, k)" } } },
    { k: "x" },
  ],
  [
    "misses a lookup",
    { lookups, fields: { u: { expression: "$lookup($lookups.t, k)" } } },
    { k: "y" },
  ],
  ["drops a function", { fields: { f: { expression: "function($x){ $x }" } } }, {}],
  ["reads an array input", { fields: { n: { expression: "$count($)" } } }, [1, 2, 3]],
  [
    "pads as JSONata does",
    {
      fields: {
        right: { expression: '$pad(s, 6, "-+")' },
        left: { expression: "$pad(s, -6)" },
        short: { expression: "$pad(s, 2)" },
        unicode: { expression: '$pad("é😀", 4, "😀a")' },
        context: { expression: 's.$pad(5, "#")' },
        missing: { expression: "$pad(none, 5)" },
      },
    },
    { s: "ab" },
  ],
  [
    "joins as JSONata does",
    {
      fields: {
        a: { expression: '$join(rows.v, ", ")' },
        b: { expression: "$join(rows.v)" },
        c: { expression: "$join(none)" },
      },
    },
    { rows: [{ v: "x" }, { v: "y" }] },
  ],
  [
    "lets a parameter be named $now",
    { fields: { v: { expression: "function($now){ $now + 1 }(1)" } } },
    {},
  ],
  [
    "lets a variable be named $shuffle",
    { fields: { v: { expression: "($shuffle := 1; $shuffle)" } } },
    {},
  ],
  [
    "lets a path bind $random",
    { fields: { v: { expression: "rows@$random.v" } } },
    { rows: [{ v: 1 }] },
  ],
  ["fails on $error", { fields: { a: { expression: '$error("no")' } } }, {}],
  ["fails on a bad number", { fields: { a: { expression: '$number("x")' } } }, {}],
];

describe("compileMapping", () => {
  describe("gives what the reference evaluator gives", () => {
    describe.each(exampleNames)("%s", (name) => {
      const mapping = example(name);
      it.each(mapping.fixtures.map((fixture) => [fixture.name, fixture] as const))(
        "fixture %s",
        async (_name, fixture) => {
          const output = await compileMapping(mapping).run(fixture.input);
          expect(output).toEqual(fixture.expected);
          expect(output).toEqual(await evaluateMapping(mapping, fixture.input));
          // Same JSON, property order included.
          expect(JSON.stringify(output)).toBe(
            JSON.stringify(await evaluateMapping(mapping, fixture.input)),
          );
        },
      );
    });

    it.each(RULES)("%s", async (_label, mapping, input) => {
      const ours = await outcome(mapping, input);
      const theirs = await reference(mapping, input);
      expect("error" in (ours as object)).toBe("error" in (theirs as object));
      if (!("error" in (theirs as object))) expect(ours).toEqual(theirs);
    });

    // 200 inputs through every example, twice each: under 3 s on CI, but more than the default 5 s
    // in a quarter of the runs of main, while the pool tests fill the heaps of processes next to it.
    it("on random inputs to the examples", { timeout: 60_000 }, async () => {
      const value = fc.oneof(fc.string({ maxLength: 4 }), fc.integer(), fc.constant(null));
      const row = fc.dictionary(
        fc.constantFrom(
          "confirmation_number",
          "status_code",
          "line",
          "gtin",
          "unit",
          "ordered_qty",
          "unit_price",
        ),
        fc.oneof(value, fc.constantFrom("A", "C", "R", "ST", "KG", "1")),
      );
      const csv = fc.record({ rows: fc.array(row, { maxLength: 4 }) });
      const order = fc.record({
        documentNumber: value,
        issueDate: fc.string({ maxLength: 12 }),
        lines: fc.array(
          fc.record({
            lineNumber: fc.integer(),
            quantity: fc.record({ value, unit: fc.constantFrom("PCE", "KGM", "X") }),
          }),
          { maxLength: 4 },
        ),
      });
      const mappings = exampleNames.map(example);
      await fc.assert(
        fc.asyncProperty(fc.oneof(csv, order), async (input) => {
          for (const mapping of mappings) {
            const ours = await outcome(mapping, input);
            const theirs = await reference(mapping, input);
            expect("error" in (ours as object)).toBe("error" in (theirs as object));
            if (!("error" in (theirs as object))) expect(ours).toEqual(theirs);
          }
        }),
        { numRuns: 200 },
      );
    });
  });

  // jsonata 2.3 changed how dates, numbers, predicates and prototypes are evaluated (#409): what
  // the mapping reference promises, and what the sandbox refuses, still hold.
  describe("on the jsonata of the catalog", () => {
    const value = async (expression: string, input: unknown = {}) =>
      (await compileMapping({ fields: { v: { expression } } }).run(input))["v"];

    it("gives the dates, padding and joins of the cheat sheet of docs/mapping-reference.md", async () => {
      expect(
        await value('$fromMillis($toMillis(d, "[Y0001][M01][D01]"), "[Y0001]-[M01]-[D01]")', {
          d: "20301015",
        }),
      ).toBe("2030-10-15");
      expect(await value('$pad("12", -6, "0")')).toBe("000012");
      expect(await value('$join(["BY", "SU"], ",")')).toBe("BY,SU");
      expect(await value('$trim("  A  B ")')).toBe("A B");
      // A timestamp without an offset is read as UTC (our $toMillis), whatever the host's zone.
      expect(await value('$toMillis("2030-10-15T08:30:00")')).toBe(Date.UTC(2030, 9, 15, 8, 30));
    });

    it("never reaches the prototype of the input", async () => {
      for (const path of [
        "constructor",
        "__proto__",
        "prototype",
        "x.constructor",
        "$.__proto__",
      ]) {
        expect(await value(`$exists(${path})`, { x: {} })).toBe(false);
      }
    });

    it("cannot change the prototype through a transform", async () => {
      for (const expression of [
        '{"a": 1} ~> |__proto__|{"polluted": true}|',
        '{"a": {}} ~> |a.constructor.prototype|{"polluted": true}|',
      ]) {
        await value(expression).catch(() => undefined);
        expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
      }
    });

    it("applies a predicate after a filter to what the filter kept", async () => {
      // The first buyer, as mappings pick a party by its role: 2.3 changed chained predicates.
      const SG2 = [
        { NAD: { e1: "SU", e2: "S" } },
        { NAD: { e1: "BY", e2: "A" } },
        { NAD: { e1: "BY", e2: "B" } },
      ];
      expect(await value('SG2[NAD.e1 = "BY"][0].NAD.e2', { SG2 })).toBe("A");
      expect(await value('SG2[NAD.e1 = "BY"][-1].NAD.e2', { SG2 })).toBe("B");
    });

    it("evaluates template strings, which a mapping may use, as the cheat sheet shows", async () => {
      expect(await value("«Order {BGM.e2}»", { BGM: { e2: "PO-0001" } })).toBe("Order PO-0001");
    });
  });

  it("keeps a field named __proto__ as a field", async () => {
    const output = await compileMapping({ fields: { ["__proto__"]: { expression: '"x"' } } }).run(
      {},
    );
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(Object.keys(output)).toEqual(["__proto__"]);
  });

  describe("refuses a mapping of the wrong shape with a message", () => {
    it("instead of a TypeError", () => {
      const cases: [unknown, string, string | null][] = [
        [null, "A mapping is an object.", null],
        [{}, "fields is an object of at least one field.", null],
        [{ fields: null }, "fields is an object of at least one field.", null],
        [{ fields: { a: 5 } }, "A field is an object.", "a"],
        [{ fields: { a: { expression: 5 } } }, "An expression is text.", "a"],
        [{ fields: { a: {} } }, "A field has either an expression or fields.", "a"],
        [
          { fields: { a: { forEach: "x", expression: "1" } } },
          "forEach is text, in a field that has fields.",
          "a",
        ],
        [
          { fields: { a: { fields: { b: { fields: {} } } } } },
          "fields is an object of at least one field.",
          "a.b",
        ],
        [
          { lookups: { units: { PCE: 1 } }, fields: { a: { expression: "1" } } },
          "lookups holds tables of string keys to string values.",
          null,
        ],
      ];
      for (const [mapping, message, field] of cases) {
        expect(() => compileMapping(mapping as never), JSON.stringify(mapping)).toThrow(
          expect.objectContaining({ code: "INVALID_MAPPING", message, field }),
        );
      }
    });
  });

  describe("refuses the unavailable functions", () => {
    it.each(UNAVAILABLE_FUNCTIONS)("$%s, when the mapping is compiled", (name) => {
      const compile = () =>
        compileMapping({
          fields: { g: { fields: { a: { expression: `false ? $${name}() : 1` } } } },
        });
      expect(compile).toThrow(MappingError);
      expect(compile).toThrow(`$${name}() is not available in a mapping`);
      try {
        compile();
      } catch (error) {
        expect((error as MappingError).toData()).toMatchObject({
          code: "UNAVAILABLE_FUNCTION",
          field: "g.a",
        });
      }
    });

    it("$now bound in one place and called in another, when it is written", () => {
      for (const expression of [
        "(function($now){ $now }(1); $now())",
        "($now := 1; 0) & $now()",
        "false ? $now() : ($now := 1)",
        "($x := $now(); $now := 1; $x)",
        "(rows@$now.v; $now())",
      ]) {
        expect(() => compileMapping({ fields: { a: { expression } } }), expression).toThrow(
          expect.objectContaining({ code: "UNAVAILABLE_FUNCTION", field: "a" }),
        );
      }
    });

    it("follows the scopes of names it may bind: blocks, parameters, paths, recursion", async () => {
      const allowed: [string, unknown][] = [
        ["($shuffle := 1; $shuffle + 1)", 2],
        ["function($now){ $now + 1 }(1)", 2],
        ["($f := function($n){ $n = 0 ? 0 : $f($n - 1) + 1 }; $f(3))", 3],
        ["rows@$random.($random.v)", [1, 2]],
      ];
      for (const [expression, value] of allowed) {
        expect(
          await compileMapping({ fields: { a: { expression } } }).run({
            rows: [{ v: 1 }, { v: 2 }],
          }),
          expression,
        ).toEqual({ a: value });
      }
    });

    it("$eval given another name, and in a forEach", () => {
      expect(() =>
        compileMapping({ fields: { a: { expression: '($e := $eval; $e("1"))' } } }),
      ).toThrow("$eval() is not available");
      expect(() =>
        compileMapping({
          fields: { l: { forEach: '$eval("rows")', fields: { a: { expression: "1" } } } },
        }),
      ).toThrow("$eval() is not available");
    });
  });

  it("says which field of which item failed, and keeps nothing", async () => {
    const mapping: Mapping = {
      fields: {
        a: { expression: "1" },
        lines: { forEach: "rows", fields: { n: { expression: "$number(v)" } } },
      },
    };
    const run = compileMapping(mapping).run({ rows: [{ v: "1" }, { v: "x" }, { v: "y" }] });
    await expect(run).rejects.toMatchObject({ code: "EXPRESSION_FAILED", field: "lines[1].n" });
  });

  it("reports an expression that does not parse, with its field", () => {
    expect(() => compileMapping({ fields: { a: { expression: "(" } } })).toThrow(
      expect.objectContaining({ code: "INVALID_EXPRESSION", field: "a" }),
    );
  });

  describe("depends on the input alone", () => {
    it("gives the same output whatever the documents before it tried on the lookups (#539)", async () => {
      const mapping = {
        lookups: { units: { PCE: "PCE" } },
        fields: {
          a: {
            expression:
              'poke ? ($clone := function($o){ $o }; $x := $lookups ~> | units | {"PCE": "XXX"} |; "poked")',
          },
          unit: { expression: '$lookup($lookups.units, "PCE")' },
        },
      };
      const compiled = compileMapping(mapping);
      expect(await compiled.run({})).toEqual({ unit: "PCE" });
      // Refused (a frozen table), or written to a copy (jsonata 2.3): never to the table.
      const poked = await compiled.run({ poke: true }).catch((error: unknown) => error);
      expect(poked).toSatisfy(
        (value) =>
          (value as { code?: string }).code === "EXPRESSION_FAILED" ||
          (value as { unit?: string }).unit === "PCE",
      );
      expect(await compiled.run({})).toEqual({ unit: "PCE" });
      // The caller's tables are neither changed nor frozen.
      expect(mapping.lookups).toEqual({ units: { PCE: "PCE" } });
      expect(Object.isFrozen(mapping.lookups.units)).toBe(false);
    });

    it("compiles a lookup table of hundreds of thousands of keys", async () => {
      const table = Object.fromEntries(
        Array.from({ length: 300_000 }, (_, i) => [`k${i}`, `v${i}`]),
      );
      const compiled = compileMapping({
        lookups: { codes: table },
        fields: { a: { expression: '$lookup($lookups.codes, "k299999")' } },
      });
      expect(await compiled.run({})).toEqual({ a: "v299999" });
    });

    it("reads a timestamp without an offset as UTC, whatever the time zone of the machine", async () => {
      const mapping = {
        fields: {
          a: { expression: '$toMillis("2020-01-01T00:00:00")' },
          b: { expression: '$toMillis("2020-06-01T12:00:00.000")' },
          c: { expression: '$toMillis("2020-01-01")' },
          d: { expression: '$toMillis("2020-01-01T02:00:00+02:00")' },
          e: { expression: '$toMillis("2020-01-01 10:30", "[Y0001]-[M01]-[D01] [H01]:[m01]")' },
          f: { expression: "$fromMillis($toMillis(timestamp))" },
        },
      };
      const zone = process.env["TZ"];
      const outputs: unknown[] = [];
      try {
        for (const tz of ["UTC", "Asia/Tokyo", "America/New_York"]) {
          process.env["TZ"] = tz;
          outputs.push(await compileMapping(mapping).run({ timestamp: "2030-10-15T08:30:00" }));
        }
      } finally {
        if (zone === undefined) delete process.env["TZ"];
        else process.env["TZ"] = zone;
      }
      expect(outputs[0]).toEqual({
        a: 1577836800000,
        b: 1591012800000,
        c: 1577836800000,
        d: 1577836800000,
        e: 1577874600000,
        f: "2030-10-15T08:30:00.000Z",
      });
      expect(outputs[1]).toEqual(outputs[0]);
      expect(outputs[2]).toEqual(outputs[0]);
      await expect(
        compileMapping({ fields: { a: { expression: '$toMillis("15/10/2030")' } } }).run({}),
      ).rejects.toMatchObject({ code: "EXPRESSION_FAILED", field: "a" });
    });
  });

  describe("refuses a date or a time that does not exist (#538)", () => {
    /** The value of one field, or the error of the document. */
    const one = (expression: string, input: Record<string, unknown> = {}) =>
      compileMapping({ fields: { v: { expression } } })
        .run(input)
        .then((output) => output["v"]);
    const recipe = '$fromMillis($toMillis(d, "[Y0001][M01][D01]"), "[Y0001]-[M01]-[D01]")';

    it.each([
      ["20300231", "a 31 February"],
      ["20301315", "a 13th month"],
      ["20300229", "a 29 February out of a leap year"],
      ["20300100", "a day 0"],
      ["15102030", "a date written DDMMCCYY where the picture says CCYYMMDD"],
    ])("with a picture: %s, %s", async (d) => {
      await expect(one(recipe, { d })).rejects.toMatchObject({ code: "EXPRESSION_FAILED" });
    });

    it("with a picture, reads every date that exists as before", async () => {
      expect(await one(recipe, { d: "20300215" })).toBe("2030-02-15");
      expect(await one(recipe, { d: "20320229" })).toBe("2032-02-29");
      expect(await one(recipe, { d: "20301231" })).toBe("2030-12-31");
      // Not the picture: nothing, as JSONata gives it, and the field is left out.
      expect(await one(recipe, { d: "2030-02-15" })).toBeUndefined();
      // Leading zeros where the picture has none, and a month by its name, as JSONata reads them.
      expect(await one('$toMillis("2030-02-05", "[Y0001]-[M1]-[D1]")')).toBe(1896480000000);
      expect(await one('$toMillis("15 February 2030", "[D1] [MNn] [Y0001]")')).toBe(1897344000000);
      expect(await one('$toMillis("2030-046", "[Y0001]-[d001]")')).toBe(1897344000000);
    });

    it("with a picture, refuses a time that does not exist", async () => {
      const picture = "[Y0001][M01][D01][H01][m01]";
      expect(await one(`$toMillis("203002151230", "${picture}")`)).toBe(1897389000000);
      for (const d of ["203002152530", "203002151260", "203002152400"]) {
        await expect(one(`$toMillis("${d}", "${picture}")`)).rejects.toMatchObject({
          code: "EXPRESSION_FAILED",
        });
      }
    });

    it("with a time zone in the picture, checks the date in the offset it was given in", async () => {
      const picture = "[Y0001]-[M01]-[D01]T[H01]:[m01][Z]";
      expect(await one(`$toMillis("2030-02-15T10:00+01:00", "${picture}")`)).toBe(1897376400000);
      expect(await one(`$toMillis("2030-02-15T10:00-05:00", "${picture}")`)).toBe(1897398000000);
      expect(await one(`$toMillis("2030-02-15T10:00+05:30", "${picture}")`)).toBe(1897360200000);
      await expect(one(`$toMillis("2030-02-30T10:00+01:00", "${picture}")`)).rejects.toMatchObject({
        code: "EXPRESSION_FAILED",
      });
      // A negative offset with minutes, which jsonata 2.2 read an hour off (#502), and an impossible
      // date in it.
      expect(await one(`$toMillis("2030-02-15T10:00-03:30", "${picture}")`)).toBe(1897392600000);
      await expect(one(`$toMillis("2030-02-30T10:00-03:30", "${picture}")`)).rejects.toMatchObject({
        code: "EXPRESSION_FAILED",
      });
    });

    it.each([
      "2030-02-31",
      "2030-13-01",
      "2030-00-10",
      "2030-01-00",
      "2030-04-31",
      "2030-02-29",
      "2030-25",
      "2030-02-15+01:00",
      "2030-02-15.5",
      "2030-02-15T24:30:00",
      "2030-02-15T24:00:00.5Z",
      "2030-02-15T10:00:00+24:00",
    ])("without a picture: %s, the same way in every engine", async (timestamp) => {
      await expect(one(`$toMillis("${timestamp}")`)).rejects.toMatchObject({
        code: "EXPRESSION_FAILED",
      });
    });

    it("without a picture, gives what Date.parse gives for every timestamp that exists", async () => {
      expect(await one('$toMillis("2032-02-29")')).toBe(Date.parse("2032-02-29"));
      expect(await one('$toMillis("2000-02-29T12:00:00")')).toBe(
        Date.parse("2000-02-29T12:00:00Z"),
      );
      expect(await one('$toMillis("0050-02-15")')).toBe(Date.parse("0050-02-15"));
      expect(await one('$toMillis("2030-02-15T24:00:00Z")')).toBe(Date.parse("2030-02-16"));
      expect(await one('$toMillis("2030-02-15T10:00:00.1239Z")')).toBe(1897380000123);
      expect(await one('$toMillis("2030-02-15T10:00:00+0130")')).toBe(
        Date.parse("2030-02-15T10:00:00+01:30"),
      );
      await fc.assert(
        fc.asyncProperty(
          fc.date({
            min: new Date("0000-01-01T00:00:00Z"),
            max: new Date("9999-12-31T23:59:59.999Z"),
            noInvalidDate: true,
          }),
          fc.constantFrom("", "+02:00", "-0545"),
          async (date, offset) => {
            const iso = date.toISOString();
            const timestamp = offset === "" ? iso : iso.replace("Z", offset);
            expect(await one("$toMillis(t)", { t: timestamp })).toBe(Date.parse(timestamp));
            const day = iso.slice(0, 10);
            expect(await one("$toMillis(t)", { t: day })).toBe(Date.parse(day));
          },
        ),
      );
    });

    it("says at most 100 characters of a timestamp it cannot read (review)", async () => {
      const error = await one("$toMillis(t)", { t: "x".repeat(10_000) }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "EXPRESSION_FAILED" });
      expect((error as Error).message.length).toBeLessThan(400);
    });

    it("refuses a number that JSON cannot hold, rather than giving null", async () => {
      await expect(one("n", { n: Number.NaN })).rejects.toMatchObject({
        code: "EXPRESSION_FAILED",
        field: "v",
      });
      await expect(one("x", { x: { deep: [1, Number.POSITIVE_INFINITY] } })).rejects.toMatchObject({
        code: "EXPRESSION_FAILED",
        field: "v",
      });
    });
  });

  describe("limits", () => {
    const recursion = (depth: number): Mapping => ({
      fields: {
        a: { expression: `($f := function($n){ $n = 0 ? 0 : 1 + $f($n - 1) }; $f(${depth}))` },
      },
    });

    it("lets a recursion of 50 levels run, and stops one of 100,000 as too deep", async () => {
      expect(await compileMapping(recursion(50)).run({})).toEqual({ a: 50 });
      await expect(compileMapping(recursion(100_000)).run({})).rejects.toMatchObject({
        code: "TOO_DEEP",
        field: "a",
      });
    });

    it("groups thousands of rows, which are side by side and not nested (#724)", async () => {
      const rows = Array.from({ length: 5_000 }, (_, i) => ({ line: i % 2_500, kind: `K${i}` }));
      const grouped = { a: { expression: "$count($keys(rows{$string(line): kind}))" } };
      expect(await compileMapping({ fields: grouped }).run({ rows })).toEqual({ a: 2_500 });
    });

    it("does not start any number of groups at once", async () => {
      const rows = Array.from({ length: 60_000 }, (_, i) => ({ line: i }));
      const fields = { a: { expression: "$count($keys(rows{$string(line): line}))" } };
      await expect(
        compileMapping({ fields }, { ...DEFAULT_LIMITS, timeoutMs: 60_000 }).run({ rows }),
      ).rejects.toMatchObject({ code: "TOO_DEEP", field: "a" });
    });

    it.each([
      ["a function that calls itself", "($f := function($n){ $f($n + 1) + 1 }; $f(1))"],
      ["one called by a built-in", "($f := function($n){ $map([$n], $f) + 1 }; $f(1))"],
      ["a transform that applies itself", '($t := |$|{"a": $t($)}|; $t({"b": 1}))'],
      ["a syntax tree deeper than the limit", `${"[".repeat(600)}1${"]".repeat(600)}`],
    ])("still stops %s", async (_name, expression) => {
      // Within the group of an expression too: one function is enough to keep the limit.
      for (const source of [expression, `{"a": ${expression}}`]) {
        await expect(
          (async () => compileMapping({ fields: { a: { expression: source } } }).run({}))(),
        ).rejects.toMatchObject({ code: "TOO_DEEP", field: "a" });
      }
    });

    it("stops a runaway expression after the time limit", async () => {
      const mapping = { fields: { a: { expression: "($f := function($n){ $f($n) }; $f(1))" } } };
      const started = Date.now();
      await expect(
        compileMapping(mapping, { ...DEFAULT_LIMITS, timeoutMs: 100 }).run({}),
      ).rejects.toMatchObject({ code: "TIMEOUT", field: "a" });
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it("counts the time limit for the whole document, not each field", async () => {
      const slow = "$count([1..20000].$string())";
      const fields = Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [`f${i}`, { expression: slow }]),
      );
      await expect(
        compileMapping({ fields }, { ...DEFAULT_LIMITS, timeoutMs: 50 }).run({}),
      ).rejects.toMatchObject({ code: "TIMEOUT" });
    });

    it("refuses a padding longer than the limit, which would be allocated in one step", async () => {
      await expect(
        compileMapping({ fields: { a: { expression: '$pad("", 500000000)' } } }).run({}),
      ).rejects.toMatchObject({ code: "TOO_LONG", field: "a" });
    });

    it("stops a string that doubles, before it is hundreds of megabytes", async () => {
      const doubling =
        '($f := function($s, $n){ $n = 0 ? $s : $f($s & $s, $n - 1) }; $length($f("aaaa", 26)))';
      await expect(
        compileMapping({ fields: { a: { expression: doubling } } }).run({}),
      ).rejects.toMatchObject({
        code: "TOO_LONG",
        field: "a",
      });
    });

    it("refuses to join a string longer than the limit, before building it", async () => {
      const join = '($s := $join([1..1000].("x")); $length($join([1..2000].($s))))';
      await expect(
        compileMapping({ fields: { a: { expression: join } } }).run({}),
      ).rejects.toMatchObject({
        code: "TOO_LONG",
      });
    });

    it("refuses an output too large as JSON, even when its parts are shared in memory", async () => {
      // Small in memory, 2^22 leaves as JSON: serializing it at once would abort the process.
      const tree = '$reduce([1..22], function($a, $i){ {"l": $a, "r": $a} }, 1)';
      await expect(
        compileMapping({ fields: { a: { expression: "1" }, b: { expression: tree } } }).run({}),
      ).rejects.toMatchObject({ code: "TOO_LONG", field: "b" });
      const strings = '($x := $pad("", -90000, "y"); $map([1..2000], function($i){ $x }))';
      await expect(
        compileMapping({ fields: { a: { expression: strings } } }).run({}),
      ).rejects.toMatchObject({ code: "TOO_LONG", field: "a" });
      // The budget is for the whole document, fields and items of a forEach together.
      const items = { forEach: "[1..30]", fields: { x: { expression: '$pad("", -1000, "z")' } } };
      await expect(
        compileMapping(
          { fields: { lines: items } },
          { ...DEFAULT_LIMITS, maxOutputSize: 20_000 },
        ).run({}),
      ).rejects.toMatchObject({ code: "TOO_LONG", field: "lines[19].x" });
      expect(
        await compileMapping({
          fields: { a: { expression: '{"b": [1, "two", true, null]}' } },
        }).run({}),
      ).toEqual({ a: { b: [1, "two", true, null] } });
    });

    it("refuses a function as output, with a message that says so", async () => {
      for (const expression of [
        "$string",
        '{"f": $uppercase}',
        "function($x){ $x }",
        "[function(){ 1 }]",
      ]) {
        await expect(
          compileMapping({ fields: { a: { expression } } }).run({}),
          expression,
        ).rejects.toMatchObject({
          code: "EXPRESSION_FAILED",
          field: "a",
          message: expect.stringContaining("a function cannot be part of the output"),
        });
      }
    });

    it("stops a sequence longer than the limit", async () => {
      await expect(
        compileMapping(
          { fields: { a: { expression: "$count([1..1000].$string())" } } },
          { ...DEFAULT_LIMITS, maxSequence: 100 },
        ).run({}),
      ).rejects.toMatchObject({ code: "TOO_LONG" });
    });
  });
});
