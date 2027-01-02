import fc from "fast-check";
import jsonata from "jsonata";
import { describe, expect, it } from "vitest";
import { compileMapping } from "./evaluate.ts";
import { DEFAULT_LIMITS } from "./limits.ts";
import { rewrite } from "./rewrite.ts";

/** What an expression gives in the runner. */
async function ours(expression: string, input: unknown): Promise<unknown> {
  const fields = { v: { expression } };
  return (await compileMapping({ fields }, { ...DEFAULT_LIMITS, timeoutMs: 20_000 }).run(input))[
    "v"
  ];
}

/** What JSONata gives by itself, as JSON. */
async function builtin(expression: string, input: unknown): Promise<unknown> {
  // A copy: a grouping of an empty list writes into it.
  const document = structuredClone(input);
  const value: unknown = await jsonata(expression).evaluate(document, { root: document });
  return value === undefined || value === null ? undefined : JSON.parse(JSON.stringify(value));
}

/** How many steps of an expression select directly. */
const selections = (expression: string): number =>
  rewrite(jsonata(expression).ast(), () => new WeakMap()).selections;

/** Few names and few values, so that a comparison is often true. */
const name = fc.constantFrom("a", "b", "c");
const scalar = fc.constantFrom<unknown>("x", "y", "", 1, 2, "1", true, null, 0);
const { data } = fc.letrec((tie) => ({
  data: fc.oneof(
    { maxDepth: 3, depthSize: "small" },
    scalar,
    fc.dictionary(name, tie("data"), { maxKeys: 3 }),
    fc.array(tie("data"), { maxLength: 4 }),
  ),
}));
const item = fc.record({ a: data, b: data, c: data }, { requiredKeys: [] });
/** Long enough for an index, or short, or one item that is no list. */
const items = fc.oneof(
  fc.array(item, { minLength: 16, maxLength: 24 }),
  fc.array(fc.oneof(item, data), { maxLength: 20 }),
  item,
);
/** As JSON: a document has no undefined value, and no object of another kind. */
const input = fc
  .record({ list: items, other: items, key: data, a: data }, { requiredKeys: ["list"] })
  .map((document) => JSON.parse(JSON.stringify(document)) as unknown);

const RUNS = 2_000;
const VALUES = [
  '"x"',
  "1",
  "null",
  "true",
  "$key",
  "$root.key",
  "$root.a.b",
  "$k.a",
  "$none",
  "$one",
];

type Form = (value: string) => string;

/** That an expression fails, and where when it is for a key. */
function failed(error: { code?: unknown; reason?: unknown; position?: unknown }): unknown {
  const key = error.reason === "WRONG_KEY" || error.code === "T1003" || error.code === "D1009";
  return { fails: key ? error.position : true };
}

/** Compares what each form gives with JSONata, for any value on any document. */
async function compare(forms: readonly Form[]): Promise<void> {
  const expression = fc
    .tuple(fc.constantFrom(...forms), fc.constantFrom(...VALUES))
    .map(
      ([form, value]) => `($key := key; $k := $root; $one := ["x"]; $list := list; ${form(value)})`,
    );
  let some = 0;
  await fc.assert(
    fc.asyncProperty(expression, input, async (source, document) => {
      const expected = await builtin(source, document).catch(failed);
      expect(await ours(source, document).catch(failed), source).toEqual(expected);
      if (expected !== undefined) some += 1;
    }),
    { numRuns: RUNS, endOnFailure: true },
  );
  // The documents have something to select, or the property says nothing.
  expect(some).toBeGreaterThan(RUNS / 4);
}

describe("a step that selects items by a value", () => {
  it("gives what JSONata gives, on any document", async () => {
    const forms = [
      (v: string) => `list[a = ${v}]`,
      (v: string) => `list[${v} = a]`,
      (v: string) => `list[a.b = ${v}]`,
      (v: string) => `list[a.b.c = ${v}].b`,
      (v: string) => `list[${v} in a]`,
      (v: string) => `list[${v} in a.b].c`,
      (v: string) => `$list[${v} in b.c][0]`,
      () => `$map(list, function($i) { $root.other[$i.b in a].c })`,
      () => `other.($b := b; [$root.list[$b in a], $root.list[$b in a.c], $root.list[a = $b]])`,
      (v: string) => `list[a = ${v}].b.c`,
      (v: string) => `list[a = ${v}][0]`,
      (v: string) => `list[a = ${v}][-1].b`,
      (v: string) => `list.a[b = ${v}]`,
      (v: string) => `list.a[b = ${v}].c[a = ${v}]`,
      (v: string) => `$root.list[a = ${v}].b`,
      (v: string) => `$list[b = ${v}]`,
      (v: string) => `$list[b = ${v}][1].a`,
      (v: string) => `$list[a = ${v}]{$string(b): $count(c)}`,
      (v: string) => `[list[a = ${v}]]`,
      (v: string) => `{"n": $count(list[a = ${v}]), "is": $exists(list[a = ${v}])}`,
      (v: string) => `list[a = ${v}]{$string(b): c}`,
      () => `$map(list, function($i) { $root.other[a = $i.b].c })`,
      () => `other.($b := b; [$root.list[a = $b], $root.list[a = $b].c])`,
      (v: string) => `$distinct(list.a).($n := $; {"rows": [$root.list[a = $n]], "n": ${v}})`,
      (v: string) => `($l := {"rows": list.a}; $l.rows[b = ${v}])`,
      (v: string) => `($l := [list, other]; $l[a = ${v}].b)`,
      (v: string) => `$append(list, other)[a = ${v}]`,
      // Lists that the expression makes, which JSONata marks.
      (v: string) => `($l := list.{"a": a[], "b": b}; [$l[a = ${v}].b])`,
      (v: string) => `($l := list.{"a": [b], "c": c}; [$l[a = ${v}], $l[a.a = ${v}].c])`,
      (v: string) => `($l := list.{"a": {"b": [b]}}; [$l[a.b = ${v}], $l[a.b.c = ${v}]])`,
      (v: string) => `($l := list.{"a": {"b": c[]}}; [$l[a.b = ${v}], $l[a.b.c = ${v}]])`,
      (v: string) => `($l := list.{"a": b.c, "b": a}; [$l[a = ${v}]])`,
      (v: string) => `($l := list.{"a": b.[c]}; [$l[a = ${v}], $l[a.b = ${v}], $l[a.b.c = ${v}]])`,
      (v: string) => `($l := {"rows": list.[$]}; [$l.rows[a = ${v}], $l.rows[a = ${v}][0]])`,
      (v: string) => `($l := {"rows": list.[a, b]}; [$l.rows[a = ${v}], $l.rows[b.c = ${v}]])`,
      (v: string) => `[list, other][a = ${v}]`,
      (v: string) => `list[a = ${v} and b = ${v}]`,
      (v: string) => `list[a != ${v}]`,
    ];
    await compare(forms);
  });

  it("is replaced where the value cannot depend on the item, and nowhere else", () => {
    for (const expression of [
      'DTM[e1.c1 = "137"].e1.c2',
      'QTY.e1[c1 = "21"].c2',
      "$root.lines[number = $n].product.gtin",
      "$lines[$n.line = number][0]",
      "$root.packages[$n in contents.lineNumber].sscc",
      '$rows["x" = a.b]{b: c}',
    ]) {
      expect(selections(expression), expression).toBe(1);
    }
    for (const expression of [
      "lines[number = other]",
      "lines[number = $.other]",
      "lines[number = $$.n]",
      "lines[number = $f(1)]",
      "lines[number = $n.list[a = 1].b and b]",
      "lines[number != $n]",
      "lines[number in $n]",
      "lines[number in other]",
      "lines[$n in [number]]",
      "lines[$number(number) = $n]",
      "lines[number[0] = $n]",
      "lines[number = $n][other]",
      "lines@$l[number = $n]",
      "lines#$i[number = $n]",
      "lines@$l.parts[number = $n]",
      "lines[number = $n].parts@$p.$p.name",
      "lines[][number = $n]",
      "lines.parts[number = $n].%.other",
      "lines[0]",
      "(lines)[number = $n]",
    ]) {
      expect(selections(expression), expression).toBe(expression.includes("[a = 1]") ? 1 : 0);
    }
  });

  it("takes two paths for two, whatever their names hold", async () => {
    const list = Array.from({ length: 20 }, (_, n) => ({
      id: n,
      a: { b: n % 2 },
      "a\0b": 1 - (n % 2),
    }));
    const found = await ours("[list[a.b = 1].id, list[`a\0b` = 1].id, list[a.b = 1].id]", { list });
    const odd = list.map(({ id }) => id).filter((id) => id % 2 === 1);
    expect(found).toEqual([...odd, ...odd.map((id) => id - 1), ...odd]);
  });

  it("stops at the time limit between two comparisons of a large value", async () => {
    let reads = 0;
    const part = {
      get i() {
        reads += 1;
        return 1;
      },
    };
    const large = () => Array.from({ length: 200 }, () => part);
    const shared = large().map((one) => ({ ...one }));
    const list = Array.from({ length: 50_000 }, () => ({ a: shared }));
    const limits = { ...DEFAULT_LIMITS, timeoutMs: 50 };
    const fields = { v: { expression: "$count(list[a = $root.key])" } };
    await expect(
      compileMapping({ fields }, limits).run({ list, key: large() }),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    // Ten million, had it compared them all.
    expect(reads).toBeLessThan(5_000_000);
  });

  it("finds what a list holds in this document, whatever it held in the one before", async () => {
    const lines = Array.from({ length: 20 }, (_, n) => ({ number: n, gtin: `${n}` }));
    const expression = "[1..3].($n := $; $root.lines[number = $n].gtin)";
    const mapping = compileMapping({ fields: { v: { expression } } });
    expect(await mapping.run({ lines })).toEqual({ v: ["1", "2", "3"] });
    for (const line of lines) line.number = 19 - line.number;
    expect(await mapping.run({ lines })).toEqual({ v: ["18", "17", "16"] });
    // Several items with one value, in their order, and a value that none has.
    for (const [n, line] of lines.entries()) line.number = n % 5;
    expect(await mapping.run({ lines })).toEqual({
      v: [1, 2, 3].flatMap((n) => [n, n + 5, n + 10, n + 15].map(String)),
    });
    for (const line of lines) line.number = 3;
    expect(await mapping.run({ lines })).toEqual({ v: lines.map(({ gtin }) => gtin) });
  });

  it("reads each item of a list once or twice, however many times the list is searched", async () => {
    let reads = 0;
    const line = (n: number) =>
      Object.defineProperty({ gtin: `${n}` }, "number", {
        enumerable: true,
        get: () => {
          reads += 1;
          return n;
        },
      });
    const lines = Array.from({ length: 1_000 }, (_, n) => line(n));
    const expression = "$map([0..999], function($n) { $root.lines[number = $n].gtin })";
    expect(await ours(expression, { lines })).toEqual(lines.map(({ gtin }) => gtin));
    expect(reads).toBeLessThan(3_000);
  });
});

describe("a grouping", () => {
  it("gives what JSONata gives, on any document", async () => {
    await compare([
      (v: string) => `list{$string(a): [b, ${v}]}`,
      () => `list.a{$string(b): $count(c)}`,
      (v: string) => `$list{$string(a): ${v}}`,
      () => `(list){$string(a): $count($)}`,
      (v: string) => `(${v}; list.a){$string(b): c}`,
      () => "$root{$string(a): list.b}",
      (v) => `list{$string(a): [b, ${v}], $string(c) & "-": $count($)}`,
      (v) => `list[a = ${v}]{$string(b): $}`,
      (v) => `list.{"a": a, "b": ${v}}{$string(a): b}`,
      () => `list[]{$string(a): b}`,
      () => `list.[a, b]{$string($): $count($)}`,
      () => `[list, other]{$string(a): b}`,
      () => `$append(list, other){$string(a): $count($)}`,
      () => `$filter(list, function($i) { $exists($i.a) }){$string(a): $}`,
      (v) => `none{"a": ${v}}`,
      () => `list{a: b}`,
      () => `list@$i{$string($i.a): $i.b}`,
      () => `list@$i.a@$j{$string($j): [$i.b, $j]}`,
      () => `list#$n{$string(a): $n}`,
      () => `list#$n{$string($n): a}`,
      () => `list@$i#$n.b{$string($n % 2): [$i.a, $n, $]}`,
      () => `list^(>$string(a))#$n{$string($n): a}`,
      () => `list.b{$string(%.a): $}`,
      () => `list@$i{$string($i.a): $i.b{$string($): $count($i)}}`,
      () => `other.(list{$string(a): b})`,
      () => `$map(list, function($i) { $i{$string(a): b} })`,
      () => `list{$string(a): b{$string(c): $}}.*`,
      () => `list{$string(a): function($x) { $x }}.$type($)`,
    ]);
  });

  it("gives what JSONata gives where a list of one is not its item", async () => {
    for (const [expression, document] of [
      // What `[...]` makes at the end of a path is an item, and not items.
      ['($l := list.{"a": b.[c]}; [$l[a.b = 1]])', { list: [{ b: { c: { b: [1] } } }] }],
      ['($l := list.{"a": b.[c]}; [$l[a.b = 1]])', { list: [{ b: { c: { b: [1, 2] } } }] }],
      ["list@$i.none@$j{'x': 1}", { list: [{ a: 1 }] }],
      ["$string([1]{'k': 1}.k) & '.'", {}],
      ["list@$i.a@$j{'x': $j}", { list: [{ a: 1 }, { b: 1 }] }],
      [
        "($r := list.[a, b]; $filter($r, function($v, $i) { $i = 0 }){$string($count($)): $})",
        { list: [{ a: 1, b: 2 }, { a: 3 }] },
      ],
      ["list.[a, b]{$string($): $count($)}", { list: [{ a: 1, b: 2 }] }],
      ["list{$string(a): $}", { list: [[{ a: 1 }, { a: 1 }]] }],
      [
        "list{k: $sum(v)}",
        {
          list: [
            { k: "2", v: 1 },
            { k: "1", v: 2 },
            { k: "__proto__", v: 3 },
          ],
        },
      ],
    ] as const) {
      const expected = await builtin(expression, document);
      expect(expected, expression).toBeDefined();
      expect(await ours(expression, document), expression).toEqual(expected);
    }
  });

  it("fails as JSONata fails, on a key that is no text and on one that two pairs give", async () => {
    const code = async (run: () => Promise<unknown>): Promise<unknown> =>
      run().then(
        () => undefined,
        (error: { code?: unknown; reason?: unknown }) => error,
      );
    const document = { list: [{ a: 1, b: "x" }] };
    for (const [expression, failure, position] of [
      ["list{a: b}", "T1003", 5],
      ["list{b: a, b: 1}", "D1009", 5],
      ['list{"_jsonata_lambda": 1}', "D1013", 5],
      ["list@$i{$i.a: 1}", "T1003", 8],
    ] as const) {
      expect(await code(() => builtin(expression, document)), expression).toMatchObject({
        code: failure,
        position,
      });
      expect(await code(() => ours(expression, document)), expression).toMatchObject({
        code: "EXPRESSION_FAILED",
        reason: failure === "D1013" ? "OTHER" : "WRONG_KEY",
        position,
      });
    }
    // What fails in a group is blamed where it is.
    expect(await code(() => ours("list{b: $number(b)}", document))).toMatchObject({
      reason: "NOT_A_NUMBER",
      reads: "b",
      position: 16,
    });
  });

  it("gives each property for one item too, after a path with a variable", async () => {
    const list = [{ a: 1 }];
    expect(await ours("list#$i{'x': a, 'y': $i}", { list })).toEqual({ x: 1, y: 0 });
    expect(await ours("list@$l{'x': $l.a, 'n': $count($)}", { list })).toEqual({ x: 1, n: 1 });
  });

  it("leaves an empty list of the document empty, when it is grouped", async () => {
    for (const grouping of [
      "lines{code: $sum(amount)}",
      "$root.lines{code: amount}",
      "($l := lines; $l{code: amount})",
      "(lines){code: amount}",
      "order.lines{code: amount}",
    ]) {
      const fields = {
        grouped: { expression: grouping },
        count: { expression: "$count(lines) + $count(order.lines)" },
        rows: { forEach: "lines", fields: { code: { expression: "code" } } },
      };
      const document = { lines: [], order: { lines: [] } };
      expect(await compileMapping({ fields }).run(document), grouping).toEqual({
        grouped: {},
        count: 0,
      });
      expect(document).toEqual({ lines: [], order: { lines: [] } });
    }
  });
});

describe("the two forms, nested in one another", () => {
  it("gives a value selected from a variable once for a group of several items", async () => {
    const lines = [{ code: "A" }, { code: "A" }, { code: "B" }];
    const products = [
      { code: "A", name: "Bolt" },
      { code: "B", name: "Nut" },
    ];
    for (const [expression, expected] of [
      ["lines{code: ($c := $distinct(code); $p[code = $c].name)}", { A: "Bolt", B: "Nut" }],
      ["lines{code: $p{'x': name}.x}", { A: ["Bolt", "Nut"], B: ["Bolt", "Nut"] }],
      ["lines{code: $p[code = 'A']{'x': name}.x}", { A: "Bolt", B: "Bolt" }],
      ["lines{code: $p[code = 'A'].name{$: $}}", { A: { Bolt: "Bolt" }, B: { Bolt: "Bolt" } }],
      ["lines{code: $p[code = 'A'].name@$q.$q}", { A: "Bolt", B: "Bolt" }],
      ["lines{code: $count($p[code = 'A'].name)}", { A: 1, B: 1 }],
    ] as const) {
      const source = `($p := products; ${expression})`;
      expect(await builtin(source, { lines, products }), source).toEqual(expected);
      expect(await ours(source, { lines, products }), source).toEqual(expected);
    }
  });

  /** An expression and a document, from a number: the forms in functions, in groupings, in predicates. */
  function nested(seed: number): { expression: string; document: unknown } {
    let state = seed | 0;
    const random = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
    const times = <T>(most: number, make: () => T): T[] =>
      Array.from({ length: Math.floor(random() * most) }, make);
    const value = (depth: number): unknown => {
      const kind = random();
      if (depth <= 0 || kind < 0.4) return pick(["x", "y", "", 1, 2, "1", true, null, 0, 1.5]);
      return kind < 0.7 ? record(depth, 0.6) : times(4, () => value(depth - 1));
    };
    const record = (depth: number, often: number): unknown =>
      Object.fromEntries(
        ["a", "b", "c"].filter(() => random() < often).map((name) => [name, value(depth - 1)]),
      );
    const records = (): unknown => {
      if (random() < 0.15) return record(3, 0.8);
      const some = times(8, () => (random() < 0.9 ? record(3, 0.8) : value(2)));
      return random() < 0.5 ? some : [...some, ...Array.from({ length: 16 }, () => record(3, 0.8))];
    };

    const path = (): string => pick(["a", "b", "c", "a.b", "b.c", "c.a", "a.b.c"]);
    const fixed = (known: readonly string[]): string =>
      pick(['"x"', '"1"', "1", "null", "true", "$key", "$root.key", "$k.a.b", "$one", ...known]);
    const predicate = (known: readonly string[]): string =>
      pick([
        () => `[${path()} = ${fixed(known)}]`,
        () => `[${fixed(known)} = ${path()}]`,
        () => `[${fixed(known)} in ${path()}]`,
        () => `[${path()} = ${fixed(known)} or ${path()} = ${fixed(known)}]`,
      ])();
    const source = (): string =>
      pick(
        [
          "list",
          "other",
          "$root.list",
          "$list",
          "list.a",
          "$list.a",
          "$pair",
          "$made",
          "$made.r",
        ].concat([
          "(list)",
          "[list, other]",
          "$append(list, other)",
          "$reverse(list)",
          "$root",
          "list.*",
        ]),
      );
    const grouping = (depth: number, known: readonly string[]): string => {
      const key = pick(["a", `$string(${path()})`, "$string($)", '"k"', `$type(${path()})`]);
      return `{${key}: ${expression(depth, known)}}`;
    };
    const expression = (depth: number, known: readonly string[]): string => {
      if (depth <= 0) {
        return pick([
          "a",
          "$",
          "$count($)",
          "a.b",
          "$string(a)",
          `list${predicate(known)}`,
          ...known,
        ]);
      }
      const inner = (...more: string[]): string => expression(depth - 1, [...known, ...more]);
      return pick([
        () => `${source()}${predicate(known)}${pick(["", "[0]", "[-1]", "[]"])}`,
        () => `${source()}${predicate(known)}.${pick(["a", "a.b", `a${predicate(known)}`])}`,
        () => `${source()}${predicate(known)}.{"q": ${inner()}}`,
        () => `${source()}${predicate(known)}.($w := $; ${inner("$w.a", "$w")})`,
        () => `${source()}${grouping(depth - 1, known)}`,
        () =>
          `${source()}${predicate(known)}${grouping(depth - 1, known)}${pick(["", ".*", ".k"])}`,
        () => `list@$i.a@$j{$string($i.a): ${inner("$i.b")}}`,
        () => `other#$n{$string($n % 2): ${inner()}}`,
        () => `$map(${source()}, function($m) { ${inner("$m.a", "$m.b.c")} })`,
        () => `[${inner()}, ${inner()}]`,
        () => `{"p": ${inner()}, "q": ${inner()}}`,
        () => `(${inner()})${predicate(known)}`,
        () => `($q := ${inner()}; $q${predicate(known)}.a)`,
      ])();
    };
    const made = '$made := list.{"r": a, "a": b, "b": [c]}';
    const before = `$key := key; $k := $root; $one := ["x"]; $list := list; $pair := [list, other]; ${made}`;
    return {
      expression: `(${before}; ${expression(3, [])})`,
      document: { list: records(), other: records(), key: value(1) },
    };
  }

  it("give what JSONata gives, on any document", async () => {
    let some = 0;
    await fc.assert(
      fc.asyncProperty(fc.integer(), async (seed) => {
        const { expression, document } = nested(seed);
        const copy = structuredClone(document);
        // Only the limit on the output is left: three functions, one in another, can give the whole
        // document thousands of times, which the runner refuses and JSONata does not.
        const limits = {
          ...DEFAULT_LIMITS,
          timeoutMs: 20_000,
          maxExpressionLength: 20_000,
          maxValueSize: Number.POSITIVE_INFINITY,
        };
        const expected: unknown = await jsonata(expression)
          .evaluate(copy, { root: copy })
          .then((value: unknown) => {
            if (value == null) return undefined;
            const text = JSON.stringify(value);
            return text.length > limits.maxOutputSize ? { fails: true } : JSON.parse(text);
          })
          .catch(failed);
        // Where JSONata wrote into the document, what it gives after is not to be followed.
        if (JSON.stringify(copy) !== JSON.stringify(document)) return;
        const mapping = compileMapping({ fields: { v: { expression } } }, limits);
        const found = await mapping.run(document).then(({ v }) => v, failed);
        expect(found, `${expression}\n${JSON.stringify(document)}`).toEqual(expected);
        if (expected !== undefined) some += 1;
      }),
      { numRuns: RUNS, endOnFailure: true },
    );
    expect(some).toBeGreaterThan(RUNS / 4);
  });
});
