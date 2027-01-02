import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { compileMapping, type Mapping } from "./evaluate.ts";
import { unreadBy } from "./unread.ts";

const INPUT = {
  BGM: { e1: { c1: "220" }, e2: "PO-0001", e3: "1" },
  SG25: [
    {
      LIN: { e1: "1" },
      QTY: [{ e1: { c1: "21", c2: "12" } }, { e1: { c1: "192", c2: "2" } }],
      PRI: { e1: { c1: "AAA", c2: "100.00", c5: "100" } },
    },
    { LIN: { e1: "2" }, QTY: [{ e1: { c1: "21", c2: "5" } }, { e1: { c1: "192", c2: "1" } }] },
  ],
};

const mapping = (fields: Mapping["fields"]): Mapping => ({ fields });

describe("what a mapping does not read", () => {
  it("is every value that no expression looked at, by its place", async () => {
    const found = await unreadBy(
      mapping({
        documentNumber: { expression: "BGM.e2" },
        lines: {
          forEach: "SG25",
          fields: {
            lineNumber: { expression: "$number(LIN.e1)" },
            quantity: { expression: 'QTY.e1[c1 = "21"].c2' },
            price: { expression: "PRI.e1.c2" },
          },
        },
      }),
      INPUT,
    );
    expect(found).toEqual([
      { path: "BGM.e1.c1", count: 1, first: "BGM.e1.c1", value: '"220"' },
      // A cancellation, which the mapping would book as a new order.
      { path: "BGM.e3", count: 1, first: "BGM.e3", value: '"1"' },
      // The free quantity, next to the code that the predicate does not select.
      { path: "SG25[].QTY[].e1.c2", count: 2, first: "SG25[0].QTY[1].e1.c2", value: '"2"' },
      { path: "SG25[].PRI.e1.c1", count: 1, first: "SG25[0].PRI.e1.c1", value: '"AAA"' },
      // The price is per 100.
      { path: "SG25[].PRI.e1.c5", count: 1, first: "SG25[0].PRI.e1.c5", value: '"100"' },
    ]);
  });

  it("is nothing when the whole document is copied or written as text", async () => {
    for (const expression of ["$", "$string($)", "$merge([$, {}])", "**"]) {
      const copied = mapping({ all: { expression } });
      expect(await unreadBy(copied, INPUT), expression).toEqual([]);
    }
    expect(await unreadBy(mapping({ n: { expression: "1" } }), "a text")).toHaveLength(1);
  });

  it("does not take for read what a function passes on, sorts or puts in a list", async () => {
    const input = { lines: [1, 2, 3].map((n) => ({ n: `${n}`, q: "5", free: "x".repeat(900) })) };
    for (const expression of [
      "lines.n",
      "$sort(lines, function($a, $b) { $a.n > $b.n }).n",
      "$reverse(lines).n",
      "$append(lines, []).n",
      "[lines].n",
      "($l := $filter(lines, function($l) { $l.n }); $l.n)",
      "$reduce(lines, function($a, $l) { $append($a, [$l]) }, []).n",
      '$merge([{"a": lines}, {"b": 1}]).a.n',
      '$merge([$merge([{"b": $pad("", 2000)}]), {"a": lines}]).a.n',
      "lines ~> $reverse() ~> $map(function($l) { $l.n })",
    ]) {
      const unread = await unreadBy(mapping({ a: { expression } }), input);
      expect(
        unread.map(({ path, count }) => `${path} ${count}`),
        expression,
      ).toEqual(["lines[].q 3", "lines[].free 3"]);
    }
  });

  it("keeps apart a name with a dot and a name inside another", async () => {
    const input = { "u.v": "1", u: { v: "2" }, "Order No": "3" };
    expect(
      (await unreadBy(mapping({ a: { expression: "u.v" } }), input)).map(({ path }) => path),
    ).toEqual(['["u.v"]', '["Order No"]']);
  });

  it("changes nothing of what the mapping gives, on every example, and leaves the input alone", async () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const files = globSync("examples/flows/**/*.mapping.yaml", { cwd: root });
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const example = parse(readFileSync(`${root}${file}`, "utf8")) as Mapping & {
        fixtures: { input: unknown; expected: unknown }[];
      };
      for (const { input, expected } of example.fixtures) {
        const before = JSON.stringify(input);
        // Fails when the mapping fails on what it is given to read.
        const found = await unreadBy(example, input);
        expect(JSON.stringify(input)).toBe(before);
        expect(await compileMapping(example).run(input), file).toEqual(expected);
        for (const { first, value } of found) expect(`${first}${value}`.length).toBeLessThan(200);
      }
    }
  });
});
