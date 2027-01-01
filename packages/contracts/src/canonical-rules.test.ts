import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CANONICAL_DOCUMENTS, loadCanonicalExample } from "./canonical.ts";
import { CanonicalChecker } from "./canonical-check.ts";
import { edit } from "./edit.ts";
import { canonicalSchemas } from "./generated/canonical-schemas.ts";
import { canonicalDocuments } from "./testing/arbitrary.ts";

type Json = Record<string, unknown>;

const checker = new CanonicalChecker();
const invoice = loadCanonicalExample("invoice");
const despatch = loadCanonicalExample("despatch-advice");
const check = (document: unknown) => checker.check("invoice", 1, document);

describe("the schemas as a contract", () => {
  /** Every schema of an object's property, with the way to it. */
  function* properties(schema: unknown, path: string): Generator<[string, Json]> {
    if (typeof schema !== "object" || schema === null) return;
    for (const [keyword, value] of Object.entries(schema)) {
      if (keyword === "properties" && !path.includes("/if") && !path.includes("/then")) {
        for (const [name, child] of Object.entries(value as Json)) {
          if (typeof child === "object") yield [`${path}/${name}`, child as Json];
        }
      }
      yield* properties(value, `${path}/${keyword}`);
    }
  }
  const files: [string, unknown][] = [
    ["common", canonicalSchemas.common],
    ...Object.entries(canonicalSchemas.documents),
  ];

  it.each(files)(
    "%s: describes every property, or refers to a definition that does",
    (_, schema) => {
      const described = (child: Json): boolean => {
        if (typeof child["description"] === "string") return true;
        const ref = child["$ref"];
        if (typeof ref !== "string") return false;
        const [file, name] = ref.split("#/$defs/") as [string, string];
        const from = file === "" ? (schema as Json) : canonicalSchemas.common;
        return described((from["$defs"] as Json)[name] as Json);
      };
      const bare = [...properties(schema, "")].filter(([, child]) => !described(child));
      expect(bare.map(([path]) => path)).toEqual([]);
    },
  );

  it.each(CANONICAL_DOCUMENTS)(
    "$type: the check takes any document its schema describes",
    ({ type }) => {
      fc.assert(
        fc.property(canonicalDocuments(type), (document) => {
          expect(checker.check(type, 1, document)).toBeNull();
        }),
        { numRuns: 200 },
      );
    },
  );

  it("bounds the decimals, and with them the arithmetic", () => {
    const amount = (value: string) => check(edit(invoice, "lines.0.lineAmount", value));
    expect(amount("9".repeat(33))).toMatchObject({
      rule: "maxLength",
      path: "lines[0].lineAmount",
    });
    expect(amount("9".repeat(32))).toMatchObject({ rule: "netTotal" });
  });
});

describe("the rules between the fields of an invoice", () => {
  const broken: [string, Json, { path: string; rule: string; message: string | RegExp }][] = [
    [
      "a net total that is not that of the lines",
      edit(invoice, "totals.netTotal", "144.00") as Json,
      {
        path: "totals.netTotal",
        rule: "netTotal",
        message: "it is 144.00, and the lines, less the discounts, plus the charges, make 154.00",
      },
    ],
    [
      "a charge that the totals do not count",
      edit(invoice, "adjustments.0.amount", "10.01") as Json,
      { path: "totals.netTotal", rule: "netTotal", message: /make 154\.01$/ },
    ],
    [
      "a discount counted as a charge",
      edit(invoice, "adjustments.0.kind", "allowance") as Json,
      { path: "totals.netTotal", rule: "netTotal", message: /make 134\.00$/ },
    ],
    [
      "a base that is not that of the lines of the rate",
      edit(invoice, "lines.0.tax.rate", "20") as Json,
      {
        path: "taxSubtotals[0].taxableAmount",
        rule: "taxableAmount",
        message: "it is 72.00, and the lines and adjustments standard at 5.5 % make 60.00",
      },
    ],
    [
      "a rate without its subtotal",
      edit(invoice, "lines.0.tax", { category: "exempt" }) as Json,
      { path: "taxSubtotals[0].taxableAmount", rule: "taxableAmount", message: /make 60\.00$/ },
    ],
    [
      "a rate of which no subtotal speaks",
      edit(
        edit(
          edit(edit(invoice, "lines.0.tax", { category: "exempt" }), "taxSubtotals.0", {
            category: "standard",
            rate: "5.5",
            taxableAmount: "60.00",
            taxAmount: "3.30",
          }),
          "totals.taxTotal",
          "19.70",
        ),
        "totals.grossTotal",
        "173.70",
      ) as Json,
      {
        path: "lines[0].tax",
        rule: "subtotalOfEachRate",
        message: "it is exempt, and no entry of taxSubtotals is",
      },
    ],
    [
      "a tax that is not that of its base",
      edit(invoice, "taxSubtotals.1.taxAmount", "16.80") as Json,
      {
        path: "taxSubtotals[1].taxAmount",
        rule: "taxAmount",
        message: "it is 16.80, and standard at 20 % of 82.00 is 16.40",
      },
    ],
    [
      "a rate twice, written in two ways",
      edit(invoice, "taxSubtotals.1", {
        category: "standard",
        rate: "5.50",
        taxableAmount: "72.00",
        taxAmount: "3.96",
      }) as Json,
      {
        path: "taxSubtotals[1]",
        rule: "oneSubtotalPerRate",
        message:
          "it is standard at 5.50 %, as taxSubtotals[0] is: there is one entry per category and rate",
      },
    ],
    [
      "a tax total that is not that of the rates",
      edit(invoice, "totals.taxTotal", "20.37") as Json,
      {
        path: "totals.taxTotal",
        rule: "taxTotal",
        message: "it is 20.37, and the taxes per rate make 20.36",
      },
    ],
    [
      "a gross total that forgets the tax",
      edit(invoice, "totals.grossTotal", "154.00") as Json,
      {
        path: "totals.grossTotal",
        rule: "grossTotal",
        message: "it is 154.00, and the net total and the tax make 174.36",
      },
    ],
    [
      "an amount due that forgets what was paid",
      edit(invoice, "totals.prepaidAmount", "100.00") as Json,
      {
        path: "totals.payableAmount",
        rule: "payableAmount",
        message: "it is 174.36, and the gross total less what was prepaid makes 74.36",
      },
    ],
  ];
  it.each(broken)("refuses %s", (_, document, { path, rule, message }) => {
    const problem = check(document);
    expect(problem).toMatchObject({
      schema: "contracts/canonical/v1/invoice.schema.json",
      path,
      rule,
    });
    if (typeof message === "string") expect(problem?.message).toBe(message);
    else expect(problem?.message).toMatch(message);
  });

  const withTotals = (document: Json, totals: Json): Json => ({ ...document, totals });

  it("adds amounts exactly, where binary floats would not", () => {
    // 0.1 + 0.2 is 0.30000000000000004 in floats.
    const lines = ["0.10", "0.20"].map((lineAmount, i) => ({
      ...(invoice["lines"] as Json[])[0],
      lineNumber: i + 1,
      lineAmount,
      tax: { category: "exempt" },
    }));
    const { adjustments: _, ...bare } = invoice;
    const totals = { netTotal: "0.3", taxTotal: "0", grossTotal: "0.300", payableAmount: "0.30" };
    const taxSubtotals = [{ category: "exempt", taxableAmount: "0.30", taxAmount: "0.00" }];
    expect(check(withTotals({ ...bare, lines, taxSubtotals }, totals))).toBeNull();
  });

  /** An invoice of lines of one rate, with the given base and tax. */
  const ofLines = (amounts: string[], net: string, tax: string, gross: string, rate = "20") => {
    const { adjustments: _, ...bare } = invoice;
    const at = { category: "standard", rate };
    return {
      ...bare,
      lines: amounts.map((lineAmount, i) => ({
        ...(invoice["lines"] as Json[])[0],
        lineNumber: i + 1,
        lineAmount,
        tax: at,
      })),
      taxSubtotals: [{ ...at, taxableAmount: net, taxAmount: tax }],
      totals: { netTotal: net, taxTotal: tax, grossTotal: gross, payableAmount: gross },
    };
  };

  it("lets a tax differ by the rounding of each line, and no more", () => {
    // Three lines of 0.33: 0.066 each, rounded to 0.07 and added is 0.21; 20 % of 0.99 is 0.198.
    const lines = ["0.33", "0.33", "0.33"];
    expect(check(ofLines(lines, "0.99", "0.20", "1.19"))).toBeNull();
    expect(check(ofLines(lines, "0.99", "0.21", "1.20"))).toBeNull();
    expect(check(ofLines(lines, "0.99", "0.22", "1.21"))).toMatchObject({ rule: "taxAmount" });
    // Two lines have no such excuse for 2 cents.
    expect(check(ofLines(["0.50", "0.49"], "0.99", "0.22", "1.21"))).toMatchObject({
      rule: "taxAmount",
    });
  });

  it("lets a total round lines finer than a cent, and only those", () => {
    expect(check(ofLines(["0.335", "0.335"], "0.67", "0.13", "0.80"))).toBeNull();
    expect(check(ofLines(["0.335", "0.335"], "0.68", "0.14", "0.82"))).toBeNull();
    expect(check(ofLines(["0.335", "0.335"], "0.69", "0.14", "0.83"))).toMatchObject({
      rule: "netTotal",
    });
    expect(check(ofLines(["0.33", "0.34"], "0.68", "0.14", "0.82"))).toMatchObject({
      rule: "netTotal",
    });
  });

  it("rounds to the unit in a currency without decimals", () => {
    expect(check(ofLines(["1013"], "1013", "132", "1145", "13"))).toBeNull();
    expect(check(ofLines(["1013"], "1013", "134", "1147", "13"))).toMatchObject({
      rule: "taxAmount",
    });
  });

  it("does not guess the base of a rate when an amount does not say its rate", () => {
    // The charge of the example, without its tax: 10.00 of the 82.00 at 20 % is not explained.
    expect(check(edit(invoice, "adjustments.0.tax"))).toBeNull();
    const standard = edit(invoice, "lines.0.tax", { category: "standard" });
    expect(check(standard)).toBeNull();
  });

  it("takes a category without tax with a rate of 0 or without one", () => {
    const lines = (invoice["lines"] as Json[]).map((line, i) =>
      i === 2 ? { ...line, tax: { category: "reverseCharge" } } : line,
    );
    const { adjustments: _, ...bare } = invoice;
    const document = (subtotal: Json) => ({
      ...bare,
      lines,
      taxSubtotals: [(invoice["taxSubtotals"] as Json[])[0], subtotal],
      totals: {
        netTotal: "144.00",
        taxTotal: "3.96",
        grossTotal: "147.96",
        payableAmount: "147.96",
      },
    });
    const zero = { category: "reverseCharge", taxableAmount: "72.00", taxAmount: "0.00" };
    expect(check(document(zero))).toBeNull();
    expect(check(document({ ...zero, rate: "0.00" }))).toBeNull();
  });

  it("refuses an invoice whose net, tax or gross total is a cent off, whatever the invoice", () => {
    const off = (amount: string) => {
      const units = BigInt(amount.replace(".", "")) + 1n;
      const digits = (units < 0n ? -units : units).toString().padStart(3, "0");
      return `${units < 0n ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`;
    };
    fc.assert(
      fc.property(
        canonicalDocuments("invoice"),
        fc.constantFrom("netTotal", "taxTotal", "grossTotal", "payableAmount"),
        (document, name) => {
          const totals = document["totals"] as Record<string, string>;
          const wrong = { ...totals, [name]: off(totals[name] as string) };
          expect(check({ ...document, totals: wrong })).not.toBeNull();
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("the packages of a despatch advice", () => {
  const checkAdvice = (document: unknown) => checker.check("despatchAdvice", 1, document);
  const unit = (lineNumber: number) => ({
    type: "carton",
    contents: [{ lineNumber, quantity: { value: "1" } }],
  });

  it("hold lines that the advice has, however deep", () => {
    const packages = [unit(1), { type: "pallet", packages: [unit(1), { packages: [unit(77)] }] }];
    expect(checkAdvice({ ...despatch, packages })).toEqual({
      schema: "contracts/canonical/v1/despatch-advice.schema.json",
      path: "packages[1].packages[1].packages[0].contents[0].lineNumber",
      rule: "packedLine",
      message: "it is 77, and no line has that number",
    });
  });

  it("need lines that each have their number", () => {
    const [line] = despatch["lines"] as Json[];
    const lines = [line, { ...line }];
    expect(checkAdvice({ ...despatch, lines, packages: [unit(1)] })).toMatchObject({
      path: "lines[1].lineNumber",
      rule: "lineNumber",
    });
    // Without packages, nothing names a line by its number.
    const { packages: _, ...loose } = despatch;
    expect(checkAdvice({ ...loose, lines })).toBeNull();
  });
});
