import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalSchemas } from "@libredi/contracts/canonical-schemas";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  type Finding,
  LINT_RULES,
  type LintedMapping,
  type LintRule,
  lintMapping,
} from "./lint.ts";
import type { Schema } from "./shape.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));

const canonical = (documentType: string): [Schema, Schema] | undefined => {
  const schema = (canonicalSchemas.documents as Record<string, Schema>)[documentType];
  return schema === undefined ? undefined : [schema, canonicalSchemas.common as Schema];
};
const lint = (mapping: LintedMapping): Promise<Finding[]> => lintMapping(mapping, { canonical });

/** An inbound EDIFACT mapping to a canonical order, with these fields. */
const inbound = (fields: LintedMapping["fields"], extra: Partial<LintedMapping> = {}) => ({
  flow: {
    direction: "inbound",
    message: { syntax: "edifact" },
    canonical: { documentType: "order" },
  },
  fields,
  ...extra,
});
/** An outbound one, from a canonical order to an EDIFACT message. */
const outbound = (fields: LintedMapping["fields"], extra: Partial<LintedMapping> = {}) => ({
  ...inbound(fields, extra),
  flow: {
    direction: "outbound",
    message: { syntax: "edifact" },
    canonical: { documentType: "order" },
  },
});
/** An inbound CSV mapping, whose columns only its fixtures show. */
const csv = (expression: string) => ({
  flow: { direction: "inbound", message: { syntax: "csv" }, canonical: { documentType: "order" } },
  fields: { documentNumber: { expression } },
  fixtures: [{ input: { rows: [{ order_number: "1", status: "A" }] } }],
});

const number = (expression: string) => inbound({ documentNumber: { expression } });
const date = (expression: string) => inbound({ issueDate: { expression } });
const lookups = { units: { PCE: "PCE", KGM: "KGM" } };
const unit = (expression: string, tables: LintedMapping["lookups"] = lookups) =>
  inbound(
    { lines: { forEach: "SG25", fields: { quantity: { fields: { unit: { expression } } } } } },
    { lookups: tables },
  );

/** Each rule: a mistake, what is said of it, and the same mapping without the mistake. */
const RULES: [LintRule, mistake: LintedMapping, says: string, right: LintedMapping][] = [
  [
    "unknown-field",
    inbound({ documentNumberx: { expression: "BGM.e2" } }),
    "There is no documentNumberx in a canonical order. Did you mean documentNumber?",
    inbound({ documentNumber: { expression: "BGM.e2" } }),
  ],
  [
    "unknown-field",
    inbound({ lines: { forEach: "SG25", fields: { gtin: { expression: "LIN.e3.c1" } } } }),
    "There is no gtin in lines of a canonical order.",
    inbound({
      lines: {
        forEach: "SG25",
        fields: { product: { fields: { gtin: { expression: "LIN.e3.c1" } } } },
      },
    }),
  ],
  [
    "unknown-field",
    outbound({ BGM: { fields: { E2: { expression: "documentNumber" } } } }),
    "There is no E2 in the segment BGM. Did you mean e2?",
    outbound({ BGM: { fields: { e2: { expression: "documentNumber" } } } }),
  ],
  // A path of the canonical document, whose schema is known.
  [
    "unknown-path",
    outbound({ BGM: { fields: { e2: { expression: "documentNumbex" } } } }),
    "There is no documentNumbex in a canonical order. Did you mean documentNumber?",
    outbound({ BGM: { fields: { e2: { expression: "documentNumber" } } } }),
  ],
  [
    "unknown-path",
    outbound({
      SG25: {
        forEach: "lines",
        fields: { LIN: { fields: { e1: { expression: "quantity.valuex" } } } },
      },
    }),
    "There is no valuex in quantity of lines of a canonical order. Did you mean value?",
    outbound({
      SG25: {
        forEach: "lines",
        fields: { LIN: { fields: { e1: { expression: "quantity.value" } } } },
      },
    }),
  ],
  // A path of an EDIFACT message, whose names have a form.
  [
    "unknown-path",
    number("BGM.E2"),
    "There is no E2 in the segment BGM. Did you mean e2?",
    number("BGM.e2"),
  ],
  [
    "unknown-path",
    number("BGM.e1.c1.c2"),
    "There is no c2 in component c1 of element e1 of BGM.",
    number("BGM.e1.c1"),
  ],
  [
    "unknown-path",
    number("documentNumber"),
    "There is no documentNumber in an EDIFACT message.",
    number("message.reference"),
  ],
  // Inside a predicate, a function, a variable and a lambda.
  [
    "unknown-path",
    number('SG2[NAD.qualifier = "BY"].NAD.e2.c1'),
    "There is no qualifier in the segment NAD.",
    number('SG2[NAD.e1 = "BY"].NAD.e2.c1'),
  ],
  [
    "unknown-path",
    number("($n := SG2.NAD; $join($n.name))"),
    "There is no name in the segment NAD.",
    number("($n := SG2.NAD; $join($n.e4.c1))"),
  ],
  [
    "unknown-path",
    number("$join($map(SG25, function($l){ $l.LIN.number }))"),
    "There is no number in the segment LIN.",
    number("$join($map(SG25, function($l){ $l.LIN.e1 }))"),
  ],
  // A name that no fixture has is said only when one of them is the same, written in another way.
  [
    "unknown-path",
    csv("rows[0].orderNumber"),
    "There is no orderNumber in rows of the input of the fixtures. Did you mean order_number?",
    csv("rows[0].order_numbers"),
  ],
  [
    "unknown-path",
    csv("rows[0].sattus"),
    "There is no sattus in rows of the input of the fixtures. Did you mean status?",
    csv("rows[0].statut"),
  ],
  // A code without its quotes is a name.
  [
    "unknown-path",
    number("SG2.NAD[e1 = BY].e2.c1"),
    'There is no BY in the segment NAD. A code is a text: write "BY".',
    number('SG2.NAD[e1 = "BY"].e2.c1'),
  ],
  [
    "unknown-variable",
    number("$dat.e2"),
    "Nothing gives $dat a value, so it gives nothing.",
    number("($dat := BGM; $dat.e2)"),
  ],
  [
    "unknown-variable",
    unit("$lookup($lokups.units, QTY.e1.c3)", {}),
    "Nothing gives $lokups a value, so it gives nothing. Did you mean $lookups?",
    unit("$lookup($lookups.units, QTY.e1.c3)"),
  ],
  [
    "unknown-variable",
    number("BGM.e9 ? $uppercases(BGM.e9) : BGM.e2"),
    "There is no function $uppercases(). Did you mean $uppercase()?",
    number("BGM.e9 ? $uppercase(BGM.e9) : BGM.e2"),
  ],
  [
    "unknown-variable",
    number("$$.BGM.e2"),
    "$$ is not available in a mapping: write $root.",
    number("$root.BGM.e2"),
  ],
  [
    "unknown-lookup",
    unit("$lookup($lookups.unit, QTY.e1.c3) ?? $lookup($lookups.units, 'PCE')"),
    "The mapping has no lookup table unit. Did you mean units?",
    unit("$lookup($lookups.units, QTY.e1.c3)"),
  ],
  [
    "unknown-lookup",
    unit('$lookup($lookups.units, "PCS")'),
    'The lookup table units has no key "PCS". Did you mean "PCE"?',
    unit('$lookup($lookups.units, "PCE")'),
  ],
  // What the contract does not allow in a field: a constant, and the values of a lookup table.
  [
    "wrong-value",
    inbound({ documentType: { expression: '"orders"' } }),
    'documentType of a canonical order cannot be "orders": it is one of "order".',
    inbound({ documentType: { expression: '"order"' } }),
  ],
  [
    "wrong-value",
    inbound({ currency: { expression: 'SG7.CUX.e1.c2 ?? "euro"' } }),
    'currency of a canonical order cannot be "euro": it must match ^[A-Z]{3}$.',
    inbound({ currency: { expression: 'SG7.CUX.e1.c2 ?? "EUR"' } }),
  ],
  [
    "wrong-value",
    inbound(
      { documentFunction: { expression: '$lookup($lookups.f, BGM.e3) ?? $error("unknown")' } },
      { lookups: { f: { "9": "original", "1": "cancelled" } } },
    ),
    'documentFunction of a canonical order cannot be "cancelled": it is one of "original", "replacement", "cancellation".',
    inbound(
      { documentFunction: { expression: '$lookup($lookups.f, BGM.e3) ?? $error("unknown")' } },
      { lookups: { f: { "9": "original", "1": "cancellation" } } },
    ),
  ],
  [
    "wrong-kind",
    inbound({ lines: { forEach: "SG25", fields: { lineNumber: { expression: "LIN.e2.c1" } } } }),
    "lineNumber of lines of a canonical order is a number, and this gives a text: put it in $number().",
    inbound({
      lines: { forEach: "SG25", fields: { lineNumber: { expression: "$number(LIN.e2.c1)" } } },
    }),
  ],
  [
    "wrong-kind",
    inbound({ lines: { forEach: "SG25", fields: { lineNumber: { expression: "LIN.e1" } } } }),
    "lineNumber of lines of a canonical order is a number, and this gives a text: put it in $number().",
    inbound({
      lines: { forEach: "SG25", fields: { lineNumber: { expression: "$number(LIN.e1)" } } },
    }),
  ],
  [
    "wrong-kind",
    inbound({
      lines: {
        forEach: "SG25",
        fields: { quantity: { fields: { value: { expression: "$number(QTY.e1.c2)" } } } },
      },
    }),
    "value of quantity of lines of a canonical order is a text, and this gives a number: copy the text of the message, or write it with $string() or $formatNumber().",
    inbound({
      lines: {
        forEach: "SG25",
        fields: { quantity: { fields: { value: { expression: "QTY.e1.c2" } } } },
      },
    }),
  ],
  // A rule that can never match.
  [
    "never-true",
    number("SG2.NAD[e1 = 137].e2.c1"),
    'A text is compared with the number 137, which is never true: write "137" in quotes.',
    number('SG2.NAD[e1 = "137"].e2.c1'),
  ],
  [
    "never-true",
    outbound({ BGM: { fields: { e3: { expression: 'documentFunction = "cancel" ? "1"' } } } }),
    'documentFunction of a canonical order is never "cancel", so this is never true: it is one of "original", "replacement", "cancellation".',
    outbound({
      BGM: { fields: { e3: { expression: 'documentFunction = "cancellation" ? "1"' } } },
    }),
  ],
  [
    "always-true",
    number('SG2.NAD[e1 = "BY" or "OB"].e2.c1'),
    '"OB" alone is always true here: repeat the comparison on each side of "or", or write x in ["a", "b"].',
    number('SG2.NAD[e1 in ["BY", "OB"]].e2.c1'),
  ],
  [
    "date-without-picture",
    date("$fromMillis($toMillis(DTM.e1.c2))"),
    'A date of this message is not written as 2030-10-15, the only form $toMillis() reads without a picture: read it with its format, as in $fromEdiDate(DTM[e1.c1 = "137"].e1).',
    date('$fromMillis($toMillis(DTM.e1.c2, "[Y0001][M01][D01]"), "[Y0001]-[M01]-[D01]")'),
  ],
  [
    "two-digit-year",
    date('$fromMillis($toMillis(DTM.e1.c2, "[Y01][M01][D01]"), "[Y0001]-[M01]-[D01]")'),
    'A year of two digits is read in the 1900s: 30 gives 1930. Put the century before the date, or read it with its format: $fromEdiDate(date, "101") reads 301015.',
    date('$fromMillis($toMillis("20" & DTM.e1.c2, "[Y0001][M01][D01]"), "[Y0001]-[M01]-[D01]")'),
  ],
  // An optional segment read without a guard: JSONata writes the separators all the same.
  [
    "text-without-value",
    date('($d := DTM[e1.c1 = "2"].e1.c2; $substring($d, 0, 4) & "-" & $substring($d, 4, 2))'),
    'When what it reads is missing, this gives "-" rather than nothing: test the value first, as in $d ? $substring($d, 0, 4) & "-" & ...',
    date('($d := DTM[e1.c1 = "2"].e1.c2; $d ? $substring($d, 0, 4) & "-" & $substring($d, 4, 2))'),
  ],
  [
    "two-digit-year",
    date('$fromMillis($toMillis(DTM.e1.c2, "[D01]-[M01]-[Y00]"), "[Y0001]-[M01]-[D01]")'),
    'A year of two digits is read in the 1900s: 30 gives 1930. Put the century before the date, or read it with its format: $fromEdiDate(date, "101") reads 301015.',
    date('$fromEdiDate(DTM.e1.c2, "101")'),
  ],
  [
    "unused-lookup",
    inbound({ documentNumber: { expression: "BGM.e2" } }, { lookups }),
    "No expression reads the lookup table units: remove it, or use it as $lookup($lookups.units, code).",
    unit("$lookup($lookups.units, QTY.e1.c3)"),
  ],
];

describe("the lint of a mapping", () => {
  it.each(RULES.map((rule) => [`${rule[0]}: ${rule[2]}`, rule] as const))(
    "%s",
    async (_name, [rule, mistake, says, right]) => {
      const found = await lint(mistake);
      expect(found.map((finding) => [finding.rule, finding.message])).toContainEqual([rule, says]);
      // And nothing else is said of it: one mistake, one finding.
      expect(found).toHaveLength(1);
      expect(await lint(right)).toEqual([]);
    },
  );

  it("has a mistake in this file for every rule", () => {
    expect([...new Set(RULES.map(([rule]) => rule))].sort()).toEqual([...LINT_RULES].sort());
  });

  it("says where: the field, the expression and the position in it", async () => {
    const [finding] = await lint(number('SG2.NAD[e1 = "BY"].e2.C1'));
    expect(finding).toMatchObject({
      field: "documentNumber",
      expression: 'SG2.NAD[e1 = "BY"].e2.C1',
      position: 24,
    });
  });

  it("finds nothing in any mapping of the repository", async () => {
    const files = globSync(
      ["examples/flows/**/*.mapping.yaml", "contracts/mapping/examples/*.mapping.yaml"],
      { cwd: root },
    );
    expect(files.length).toBeGreaterThanOrEqual(15);
    for (const file of files) {
      const mapping = parse(readFileSync(`${root}${file}`, "utf8")) as LintedMapping;
      expect(await lint(mapping), file).toEqual([]);
    }
  });

  it("finds a name broken in any path of them, wherever it is", async () => {
    // Each `e1`, `c2`... of an inbound mapping, and each canonical name of an outbound one, one at a
    // time: written with another letter, none is read in silence, but behind a wildcard, whose names
    // the lint does not know.
    let broken = 0;
    const wildcards: string[] = [];
    for (const [file, name, wrong] of [
      ["orders-to-csv/orders", /\b([ec])(\d)\b/g, "$1x$2"],
      ["csv-to-invoic/invoic", /\b(documentNumber|issueDate|currency|lineAmount)\b/g, "$1x"],
    ] as const) {
      const text = readFileSync(`${root}examples/flows/${file}.mapping.yaml`, "utf8");
      const mapping = parse(text) as LintedMapping;
      const visit = async (fields: LintedMapping["fields"]): Promise<void> => {
        for (const node of Object.values(fields)) {
          const mutable = node as { expression?: string };
          const source = mutable.expression;
          if (source?.includes(".*")) wildcards.push(source);
          else if (source !== undefined) {
            for (const match of source.matchAll(name)) {
              // Not in a text, nor the name of a property of an object.
              const before = source.slice(0, match.index);
              if ((before.match(/"/g) ?? []).length % 2 === 1) continue;
              const word = match[0].replace(new RegExp(name.source), wrong);
              mutable.expression = `${before}${word}${source.slice(match.index + match[0].length)}`;
              const found = await lint(mapping);
              expect(found.length, mutable.expression).toBeGreaterThan(0);
              broken++;
            }
            mutable.expression = source;
          }
          if (node.fields !== undefined) await visit(node.fields);
        }
      };
      await visit(mapping.fields);
    }
    expect(broken).toBeGreaterThan(60);
    expect(wildcards).toEqual(['PIA.*[c2 = "SA"].c1']);
  }, 60_000);

  it("follows a value behind what refuses the document", async () => {
    const lines = (forEach: string, expression: string) =>
      inbound({ lines: { forEach, fields: { lineNumber: { expression } } } });
    for (const forEach of [
      '$count(SG25) > 99 ? $error("too long") : SG25',
      '($n := $count(SG25); $n = 0 ? $error("none") : $n > 99 ? $error("too long") : SG25)',
      '$count(SG25) < 99 ? SG25 : $error("too long")',
    ]) {
      const found = await lint(lines(forEach, "$number(LIN.E1)"));
      expect(
        found.map(({ rule, field }) => [rule, field]),
        forEach,
      ).toEqual([["unknown-path", "lines.lineNumber"]]);
      expect(await lint(lines(forEach, "$number(LIN.e1)")), forEach).toEqual([]);
    }
    // Two values, and which of them is not known.
    expect(await lint(lines("BGM.e3 = '9' ? SG25 : SG1", "$number(LIN.E1)"))).toEqual([]);
  });

  it("is silent where it does not know: another syntax, no schema, no fixture", async () => {
    const fields = { a: { expression: "x.y[z = 1].w" }, b: { expression: "$toMillis(x.date)" } };
    for (const syntax of ["csv", "xml", "json", "x12", "fixed-width"]) {
      const flow = { direction: "inbound", message: { syntax }, canonical: { documentType: "?" } };
      expect(await lint({ flow, fields }), syntax).toEqual([]);
    }
    expect(await lintMapping({ fields })).toEqual([]);
  });

  it("is silent on a text that says something without its value, and on a date that is not a DTM", async () => {
    for (const expression of [
      '"ORD-" & BGM.e2',
      '$count(SG25) & " lines"',
      "$string($toMillis(FTX.e4.c1))",
      "«Order {BGM.e2}»",
    ]) {
      expect(await lint(number(expression)), expression).toEqual([]);
    }
  });

  it("is silent on a lookup table read in another way, and on one that several fields share", async () => {
    for (const expression of [
      '$lookup($lookup($lookups, "units"), BGM.e2)',
      '($t := $lookups; $lookup($t.units, "PCE"))',
      '$lookups ~> $lookup("units") ~> $lookup("PCE")',
      "$lookups.*.PCE",
      "$keys($lookups.units)[0]",
    ]) {
      expect(
        await lint(inbound({ documentNumber: { expression } }, { lookups })),
        expression,
      ).toEqual([]);
    }
    const codes = { EUR: "EUR", PCE: "PCE", "9": "original" };
    const read = (key: string) => ({ expression: `$lookup($lookups.codes, ${key})` });
    const shared = { currency: read("SG7.CUX.e1.c2"), documentFunction: read("BGM.e3") };
    expect(await lint(inbound(shared, { lookups: { codes } }))).toEqual([]);
    // Alone, the same table has values that the field never accepts.
    const alone = await lint(inbound({ documentFunction: read("BGM.e3") }, { lookups: { codes } }));
    expect(alone.map(({ rule }) => rule)).toEqual(["wrong-value", "wrong-value"]);
  });

  it("is silent on a name that only looks like one of the fixtures", async () => {
    const flow = { direction: "inbound", message: { syntax: "json" }, canonical: {} };
    const fixtures = [
      { input: { payeeGln: "1", address1: "a", line12: "b", note: "c", unitPrice: "2" } },
    ];
    for (const name of ["payeeIban", "address2", "line21", "notes", "unitPrices", "nota"]) {
      const fields = { a: { expression: name } };
      expect(await lint({ flow, fixtures, fields }), name).toEqual([]);
    }
  });

  it("is silent on what it does not follow", async () => {
    for (const expression of [
      "SG2.*.e1",
      "**.c1",
      "SG2.(NAD.e1 = 'BY' ? NAD : RFF).e2",
      "$merge([BGM, {'x': 1}]).x",
      "SG2{NAD.e1: NAD.e2.c1}.BY",
      "$reduce(SG25, function($a, $l){ $a & $l.anything }, '')",
      "(BGM ~> |$|{'n': 1}|).n",
      "$lookup(BGM, 'anything')",
      "SG2@$s.(SG2.NAD[e1 = $s.NAD.e1])",
      "SG25#$i[$i = 0].LIN.e1",
      "SG25^(>LIN.e1)[0].LIN.e1",
      "`BGM`.e2",
      "interchange.sender.id & message.anything",
      "($f := function($n){ $n < 1 ? 'x' : $f($n - 1) }; $f(3))",
      "($f := function($l){ $map($l.SG25, $f) }; $f($))",
      "($twice := function($g, $x){ $g($g($x)) }; $twice($trim, BGM.e2))",
      "$decimalSum(SG25.MOA.e1.c2)",
    ]) {
      const found = await lint(number(expression));
      expect(
        found.filter((finding) => finding.rule !== "text-without-value"),
        expression,
      ).toEqual([]);
    }
  });

  it("is silent on a whole number that an EDIFACT message takes, and on what is always there", async () => {
    const outbound = (fields: LintedMapping["fields"]) => ({
      flow: {
        direction: "outbound",
        message: { syntax: "edifact" },
        canonical: { documentType: "order" },
      },
      fields,
    });
    const e1 = (expression: string) => ({ BGM: { fields: { e1: { expression } } } });
    const c2 = { fields: { c2: { expression: "$count(lines)" } } };
    expect(await lint(outbound({ CNT: { fields: { e1: c2 } } }))).toEqual([]);
    expect(await lint(outbound(e1('documentNumber & "/" & issueDate')))).toEqual([]);
    expect(await lint(outbound(e1("lines[0].lineNumber & '-'")))).toEqual([]);
    // Neither is required of an order.
    const found = await lint(outbound(e1('currency & "/" & requestedDeliveryDate')));
    expect(found.map(({ rule }) => rule)).toEqual(["text-without-value"]);
    // In a message, only a qualifier that no segment has is certain to leave nothing.
    expect(await lint(number('BGM.e2 & "/" & BGM.e3'))).toEqual([]);
    expect(await lint(number('SG2@$p{$p.NAD.e1: $p.NAD.e2.c1}.BY & "/"'))).toEqual([]);
  });

  it("finds a number compared with a text", async () => {
    const flow = {
      direction: "outbound",
      message: { syntax: "edifact" },
      canonical: { documentType: "order" },
    };
    const of = (expression: string) =>
      lint({ flow, fields: { BGM: { fields: { e2: { expression } } } } });
    expect(
      (await of('lines[lineNumber = "1"].product.gtin')).map(({ message }) => message),
    ).toEqual([
      'A number is compared with the text "1", which is never true: write 1 without quotes.',
    ]);
    expect((await of('$count(lines) != "none" ? "x"')).map(({ message }) => message)).toEqual([
      'A number is compared with the text "none", which is always true.',
    ]);
    expect(await of("lines[lineNumber = 1].product.gtin")).toEqual([]);
  });

  it("runs no regular expression, whose search nothing could stop", async () => {
    const slow = `$replace("${"a".repeat(40)}!", /(a+)+$/, "") & DTM[e1.c1 = "2"].e1.c2`;
    expect(await lint(number(slow))).toEqual([]);
  });

  it("refuses an expression that does not parse, as the runner does", async () => {
    await expect(lint(number("BGM.e2 &"))).rejects.toMatchObject({ code: "INVALID_EXPRESSION" });
  });
});
