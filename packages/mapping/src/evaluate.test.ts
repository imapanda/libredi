import { mappingSchema } from "@libredi/contracts/mapping-schema";
import { evaluateMapping } from "@libredi/contracts/reference-evaluator";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MappingError } from "./errors.ts";
import { compileMapping, type Mapping } from "./evaluate.ts";
import { UNAVAILABLE_FUNCTIONS } from "./expression.ts";
import { DEFAULT_LIMITS, type Limits } from "./limits.ts";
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

    it("$now in what follows a block, a function or a variable: a predicate, a grouping", () => {
      for (const expression of [
        "false ? (1)[$now() = 1]",
        "false ? (1){$now(): 1}",
        "false ? ($v := [1]; $v[$now() = 1])",
        "false ? (function(){ 1 })[$now() = 1]",
        "false ? rows[(1)[$now() = 1] = 1]",
      ]) {
        expect(() => compileMapping({ fields: { a: { expression } } }), expression).toThrow(
          expect.objectContaining({ code: "UNAVAILABLE_FUNCTION", field: "a" }),
        );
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

  it("counts the time the processor spent, once the time on the clock is over", async () => {
    const limits = { ...DEFAULT_LIMITS, timeoutMs: 5 };
    const long = { fields: { n: { expression: "$count([1..200000].$string($))" } } };
    let spent = 0;
    await expect(compileMapping(long, limits).run({})).rejects.toMatchObject({ code: "TIMEOUT" });
    // A processor that did nothing for this document in all that time.
    expect(await compileMapping(long, limits, () => spent).run({})).toEqual({ n: 200_000 });
    const counting = compileMapping(long, limits, () => (spent += 15));
    await expect(counting.run({})).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("quotes at most 500 characters of what an expression failed on", async () => {
    const long = { v: "x".repeat(100_000) };
    const failed = await compileMapping({ fields: { n: { expression: "$number(v)" } } })
      .run(long)
      .catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: "EXPRESSION_FAILED", field: "n" });
    expect((failed as Error).message.length).toBeLessThan(520);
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

    it("lets a grouping have thousands of groups, which are not one inside the other (#724)", async () => {
      const x = Array.from({ length: 5_000 }, (_, i) => ({ k: `k${i}`, v: i, w: { u: i } }));
      const limits = { ...DEFAULT_LIMITS, timeoutMs: 20_000 };
      for (const [expression, first] of [
        ["x{k: v}", 7],
        ["x{k: true}", true],
        ['x{k: {"a": w.u, "b": [v, $sum([w.u, 1])]}}', { a: 7, b: [7, 8] }],
        ["x@$i{$i.k: $i.w.u}", 7],
        ["(x){k: $string(v) & w.u}", "77"],
      ] as const) {
        const output = await compileMapping({ fields: { a: { expression } } }, limits).run({ x });
        const groups = output["a"] as Record<string, unknown>;
        expect(Object.keys(groups), expression).toHaveLength(5_000);
        expect(groups["k7"], expression).toEqual(first);
      }
    });

    it("stops a recursion that builds an object, a list or a grouping at each level", async () => {
      const wide = Array.from({ length: 60 }, (_, i) => `"k${i}": $n`).join(", ");
      for (const expression of [
        '($f := function($n){ {"a": $f($n + 1)} }; $f(0))',
        '($f := function($n){ {"id": $n, "depth": $n + 1, "children": $f($n + 1)} }; $f(0))',
        "($f := function($n){ [$n, $n + 1, $f($n + 1)] }; $f(0))",
        "($f := function($n){ $n{$string($): $f($n + 1)} }; $f(0))",
        "($f := function($n){ [1..50]{$string($): $f($n + 1)} }; $f(0))",
        `($f := function($n){ {${wide}, "next": $f($n + 1)} }; $f(0))`,
        '($g := x{k: {"a": k}}; $f := function($n){ 1 + $f($n + 1) }; $f(0))',
      ]) {
        const x = Array.from({ length: 2_000 }, (_, i) => ({ k: `k${i}` }));
        const limits = { ...DEFAULT_LIMITS, timeoutMs: 20_000 };
        await expect(
          compileMapping({ fields: { a: { expression } } }, limits).run({ x }),
          expression,
        ).rejects.toMatchObject({ code: "TOO_DEEP", limit: "maxDepth" });
      }
    });

    it("still stops a recursion, in the value of a group and after a grouping", async () => {
      const deep = "($f := function($n){ $n = 0 ? 0 : 1 + $f($n - 1) }; $f(100000))";
      const x = Array.from({ length: 10 }, (_, i) => ({ k: `k${i}` }));
      for (const expression of [`x{k: ${deep}}`, `($g := x{k: 1}; ${deep})`]) {
        await expect(
          compileMapping({ fields: { a: { expression } } }).run({ x }),
          expression,
        ).rejects.toMatchObject({ code: "TOO_DEEP", limit: "maxDepth" });
      }
    });

    it("groups thousands of rows, which are side by side and not nested (#724)", async () => {
      const rows = Array.from({ length: 5_000 }, (_, i) => ({ line: i % 2_500, kind: `K${i}` }));
      const grouped = { a: { expression: "$count($keys(rows{$string(line): kind}))" } };
      expect(await compileMapping({ fields: grouped }).run({ rows })).toEqual({ a: 2_500 });
    });

    it("groups as many rows as there are, with a function beside them too", async () => {
      const rows = Array.from({ length: 60_000 }, (_, i) => ({ line: i }));
      const limits = { ...DEFAULT_LIMITS, timeoutMs: 20_000 };
      for (const expression of [
        "$count($keys(rows{$string(line): line}))",
        "($f := function($n){ $n }; $count($keys(rows{$string(line): $f(line)})))",
      ]) {
        const mapping = compileMapping({ fields: { a: { expression } } }, limits);
        expect(await mapping.run({ rows }), expression).toEqual({ a: 60_000 });
      }
    });

    it.each([
      ["a function that calls itself", "($f := function($n){ $f($n + 1) + 1 }; $f(1))"],
      ["one called by a built-in", "($f := function($n){ $map([$n], $f) + 1 }; $f(1))"],
      ["a transform that applies itself", '($t := |$|{"a": $t($)}|; $t({"b": 1}))'],
      ["a syntax tree deeper than the limit", `${"[".repeat(600)}1${"]".repeat(600)}`],
    ])("still stops %s", async (_name, expression) => {
      // Within the group of an expression too: one function is enough to keep the limit.
      const limits = { ...DEFAULT_LIMITS, maxExpressionLength: 2_000 };
      for (const source of [expression, `{"a": ${expression}}`]) {
        await expect(
          (async () => compileMapping({ fields: { a: { expression: source } } }, limits).run({}))(),
        ).rejects.toMatchObject({ code: "TOO_DEEP", field: "a", limit: "maxDepth" });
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

    /** A tree whose two branches are the same object: `n` levels, 2^n leaves. */
    const shared = (n: number) =>
      `$reduce([1..${n}], function($a, $i){ {"l": $a, "r": $a} }, {"z": 1})`;

    // Each of these took from 11 seconds to for ever, in one step that no limit interrupted.
    it.each([
      ["written as text", `$length($string(${shared(60)}))`, "maxValueSize"],
      ["joined to a text", `$length("" & ${shared(60)})`, "maxValueSize"],
      ["in a template", `$length(«{${shared(60)}}»)`, "maxValueSize"],
      ["compared", `($a := ${shared(60)}; $b := ${shared(60)}; $a = $b)`, "maxValueSize"],
      ["searched for a name", `${shared(60)}.l.r.z`, "maxValueSize"],
      ["copied by a transform", `${shared(60)} ~> |nothing|{"a": 1}|`, "maxValueSize"],
      [
        "of lists only",
        `$boolean($reduce([1..60], function($a, $i){ [[$a], [$a]] }, [0]))`,
        "maxValueSize",
      ],
      [
        "built by $map",
        "$count($reduce([1..60], function($a, $i){ $map([1, 2], function($x){ [$a] }) }, [0]))",
        "maxValueSize",
      ],
      [
        "built by a grouping",
        '$string($reduce([1..60], function($a, $i){ $a{"l": $a, "r": $a} }, {"z": 1}))',
        "maxValueSize",
      ],
      ["a big value many times", "$length($string([1..100000].$root))", "maxStringLength"],
      ["a big value many times, joined", '$length("" & [1..100000].$root)', "maxValueSize"],
    ])("refuses a value that is endless to read: %s", async (_name, expression, limit) => {
      const input = { rows: Array.from({ length: 300 }, (_, i) => ({ v: `row ${i}` })) };
      const started = Date.now();
      const run = compileMapping({ fields: { a: { expression } } }).run(input);
      await expect(run).rejects.toMatchObject({ code: "TOO_LONG", field: "a", limit });
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it("weighs a value that is part of another one with it, however it nests", async () => {
      const deep = (levels: number) =>
        `$reduce([1..${levels}], function($a, $i){ {"x": [$a]} }, "leaf")`;
      const run = (expression: string) => compileMapping({ fields: { a: { expression } } }).run({});
      expect(JSON.stringify(await run(deep(50)))).toContain("leaf");
      await expect(run(deep(51))).rejects.toMatchObject({
        code: "TOO_DEEP",
        field: "a",
        limit: "maxNesting",
      });
    });

    it("refuses an input nested too deep as output, and reads it all the same", async () => {
      const input = JSON.parse(`${'{"x":'.repeat(20_000)}1${"}".repeat(20_000)}`) as unknown;
      await expect(
        compileMapping({ fields: { a: { expression: "x" } } }).run(input),
      ).rejects.toMatchObject({ code: "TOO_DEEP", field: "a", limit: "maxNesting" });
      expect(
        await compileMapping({ fields: { a: { expression: "$exists(x.x.x)" } } }).run(input),
      ).toEqual({ a: true });
    });

    it("finds the distinct values and the pairs of a long list in one pass", async () => {
      const started = Date.now();
      const output = await compileMapping(
        {
          fields: {
            distinct: { expression: "$count($distinct([1..300000]))" },
            pairs: { expression: '$count($spread([1..50000].{"a": 1}))' },
          },
        },
        { ...DEFAULT_LIMITS, timeoutMs: 20_000 },
      ).run({});
      expect(output).toEqual({ distinct: 300_000, pairs: 50_000 });
      // 11 s and more than a minute with the built-in functions.
      expect(Date.now() - started).toBeLessThan(8_000);
    });

    it("counts the time over the fields of a document, each under the limit", async () => {
      const slow = "$count([1..3000].$string())";
      const fields = Object.fromEntries(
        Array.from({ length: 1_000 }, (_, i) => [`f${i}`, { expression: slow }]),
      );
      const started = Date.now();
      await expect(
        compileMapping({ fields }, { ...DEFAULT_LIMITS, timeoutMs: 200 }).run({}),
      ).rejects.toMatchObject({ code: "TIMEOUT", limit: "timeoutMs" });
      expect(Date.now() - started).toBeLessThan(2_000);
    });

    it("leaves nothing of a document that failed running", async () => {
      // JSONata evaluates the members of an object side by side: the second would go on for the
      // whole time limit after the first has failed, and hold the thread.
      const endless = "($f := function($n){ $f($n) }; $f(1))";
      const run = compileMapping(
        { fields: { a: { expression: `{"a": $error("no"), "b": ${endless}}` } } },
        { ...DEFAULT_LIMITS, timeoutMs: 10_000 },
      ).run({});
      await expect(run).rejects.toMatchObject({ code: "EXPRESSION_FAILED" });
      const started = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(Date.now() - started).toBeLessThan(2_000);
    });

    it("keeps two documents mapped side by side apart", async () => {
      const mapping = compileMapping({
        fields: { a: { expression: 'bad ? $error("no") : $count([1..n].$string())' } },
      });
      const runs = await Promise.allSettled([
        mapping.run({ n: 2_000 }),
        mapping.run({ bad: true }),
        mapping.run({ n: 1_000 }),
      ]);
      expect(runs).toMatchObject([
        { status: "fulfilled", value: { a: 2_000 } },
        { status: "rejected", reason: { code: "EXPRESSION_FAILED" } },
        { status: "fulfilled", value: { a: 1_000 } },
      ]);
    });

    describe("of a mapping, before it is parsed", () => {
      const refused = (mapping: unknown, limits: Partial<Limits> = {}) => {
        try {
          compileMapping(mapping as Mapping, { ...DEFAULT_LIMITS, ...limits });
        } catch (error) {
          return (error as MappingError).toData();
        }
        return undefined;
      };
      const many = (n: number, expression = "1") =>
        Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, { expression }]));

      it("the number of its fields, at every depth", () => {
        expect(refused({ fields: many(2_000) })).toBeUndefined();
        expect(
          refused({ fields: { g: { fields: many(1_000) }, h: { fields: many(1_000) } } }),
        ).toMatchObject({ code: "TOO_LONG", field: "h.f998", limit: "maxFields" });
      });

      it("the length of an expression, which is that of the contract, and of all of them", () => {
        const { text } = mappingSchema["$defs"] as { text: { maxLength: number } };
        expect(DEFAULT_LIMITS.maxExpressionLength).toBe(text.maxLength);
        const long = { maxExpressionLength: 10, maxMappingLength: 15 };
        expect(refused({ fields: many(1, "1234567890") }, long)).toBeUndefined();
        expect(refused({ fields: many(1, "12345678901") }, long)).toMatchObject({
          code: "TOO_LONG",
          field: "f0",
          limit: "maxExpressionLength",
        });
        const list = { forEach: "1234567890", fields: many(6) };
        expect(refused({ fields: { list } }, long)).toMatchObject({
          code: "TOO_LONG",
          field: "list.f5",
          limit: "maxMappingLength",
        });
      });

      it("the nesting of its fields, which would overflow the call stack", () => {
        let fields: Mapping["fields"] = { a: { expression: "1" } };
        for (let i = 0; i < 20_000; i++) fields = { a: { fields } };
        expect(refused({ fields })).toMatchObject({ code: "TOO_DEEP", limit: "maxNesting" });
      });

      it("an expression that nests too deep to parse", () => {
        const expression = `${"(".repeat(9_000)}1${")".repeat(9_000)}`;
        const long = { maxExpressionLength: 20_000 };
        expect(refused({ fields: { a: { expression } } }, long)).toMatchObject({
          code: "TOO_DEEP",
          field: "a",
        });
      });
    });

    it("reads a list as large as the largest input, sorted, filtered or added to itself", async () => {
      // 8 MiB, the most the translator reads (TRANSLATOR_MAX_INPUT_BYTES).
      const lines = Array.from({ length: 1_700 }, (_, i) => ({
        n: 1_700 - i,
        text: "x".repeat(5_200),
      }));
      expect(JSON.stringify(lines).length).toBeGreaterThan(8 * 1024 * 1024);
      const count = {
        expression: "$count($append(lines, lines)) + $count(lines^(n)) + $count([lines, 1])",
      };
      const limits = { ...DEFAULT_LIMITS, timeoutMs: 20_000 };
      expect(await compileMapping({ fields: { count } }, limits).run({ lines })).toEqual({
        count: 3_400 + 1_700 + 1_701,
      });
    });

    it("says the limit of JSONata's own on a range, when the setting is above it", async () => {
      await expect(
        compileMapping(
          { fields: { a: { expression: "$count([1..20000000])" } } },
          { ...DEFAULT_LIMITS, maxSequence: 50_000_000 },
        ).run({}),
      ).rejects.toThrow("A list may have at most 10000000 items");
    });

    it("names the limit in the message, for whoever only sees the text", async () => {
      await expect(compileMapping(recursion(100_000)).run({})).rejects.toThrow(
        "The expression nests more than 500 evaluations: a function calls itself too many times (limit maxDepth)",
      );
      await expect(
        compileMapping({ fields: { a: { expression: "[1..2000000]" } } }).run({}),
      ).rejects.toThrow("A list may have at most 1000000 items (limit maxSequence)");
    });
  });
});
