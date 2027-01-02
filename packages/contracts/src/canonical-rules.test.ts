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
      // A condition says more of a property that is described where the object declares it.
      if (["if", "then", "else", "contains"].includes(keyword)) continue;
      if (keyword === "properties") {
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
        message:
          "it is 174.36, and the gross total, less what was prepaid, with its rounding, makes 74.36",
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

  // One test for each thousand: together, they take longer than a test may on a busy machine.
  it.each([
    ["any", 1],
    ["any", 2],
    ["ordinary", 1],
    ["ordinary", 2],
  ] as const)(
    "takes a thousand random invoices of %s values, in every currency they are drawn in (gate, %i)",
    (values) => {
      fc.assert(
        fc.property(canonicalDocuments("invoice", { values }), (document) => {
          expect(check(document)).toBeNull();
        }),
        { numRuns: 1000 },
      );
    },
  );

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

  /** An amount with `more` of its last decimal. */
  const moved = (amount: string, more: bigint): string => {
    const decimals = amount.length - amount.indexOf(".") - 1;
    const units = BigInt(amount.replace(".", "")) + more;
    const digits = (units < 0n ? -units : units).toString().padStart(decimals + 1, "0");
    return `${units < 0n ? "-" : ""}${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
  };

  /** An invoice of lines of one rate, with the given base and tax. */
  const ofLines = (
    amounts: string[],
    net: string,
    tax: string,
    gross: string,
    rate = "20",
    currency = "EUR",
  ) => {
    const { adjustments: _, ...rest } = invoice;
    const bare = { ...rest, currency };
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

  it("rounds to the unit in a currency without decimals, and in no other (review)", () => {
    // 13 % of 1013 is 131.69.
    expect(check(ofLines(["1013"], "1013", "132", "1145", "13", "XPF"))).toBeNull();
    expect(check(ofLines(["1013"], "1013", "134", "1147", "13", "XPF"))).toMatchObject({
      rule: "taxAmount",
    });
    expect(check(ofLines(["1013"], "1013", "132", "1145", "13"))).toMatchObject({
      rule: "taxAmount",
    });
    // Round amounts of euros are as exact as others: 20 % of 100.00 is not 21.00.
    expect(check(ofLines(["100.00"], "100.00", "20.00", "120.00"))).toBeNull();
    expect(check(ofLines(["100.00"], "100.00", "21.00", "121.00"))).toMatchObject({
      rule: "taxAmount",
      message: "it is 21.00, and standard at 20 % of 100.00 is 20.00",
    });
    // An ERP that keeps two decimals for every currency: 5.5 % of 38761.76 is 2131.8968 (gate).
    const dinars = (tax: string, gross: string) =>
      check(ofLines(["38761.76"], "38761.76", tax, gross, "5.5", "LYD"));
    expect(dinars("2131.90", "40893.66")).toBeNull();
    expect(dinars("2131.89", "40893.65")).toBeNull();
    expect(dinars("2131.85", "40893.61")).toMatchObject({ rule: "taxAmount" });
    // One that keeps three: 19 % of 10.555 is 2.00545.
    expect(check(ofLines(["10.555"], "10.555", "2.005", "12.560", "19", "TND"))).toBeNull();
    expect(check(ofLines(["10.555"], "10.556", "2.005", "12.561", "19", "TND"))).toMatchObject({
      rule: "netTotal",
    });
    // The thousandths are in what was paid, and the other totals happen to end in zeros (gate).
    const paid = (payableAmount: string) => {
      const document = ofLines(["1000.000"], "1000.000", "190.000", "1190.000", "19", "TND");
      const totals = { ...document.totals, prepaidAmount: "10.005", payableAmount };
      return check({ ...document, totals });
    };
    expect(paid("1179.995")).toBeNull();
    expect(paid("1179.996")).toMatchObject({ rule: "payableAmount" });
  });

  it("takes the taxes of the lines rounded one by one, however many, and nothing else (review)", () => {
    // 20 % of 0.33 is 0.066: 0.07 rounded, 0.06 cut, and 66.00 for a thousand at once.
    const lines = Array.from({ length: 1000 }, () => "0.33");
    const taxOf = (tax: string, gross: string) => check(ofLines(lines, "330.00", tax, gross));
    expect(taxOf("66.00", "396.00")).toBeNull();
    expect(taxOf("70.00", "400.00")).toBeNull();
    expect(taxOf("60.00", "390.00")).toBeNull();
    // Within what a thousand roundings could make, and made by none.
    for (const [tax, gross] of [
      ["68.00", "398.00"],
      ["67.00", "397.00"],
      ["65.00", "395.00"],
      ["71.00", "401.00"],
    ] as const) {
      expect(taxOf(tax, gross), tax).toMatchObject({ rule: "taxAmount" });
    }
  });

  it("refuses a credit note of a negative amount, which its kind would take off twice (#692)", () => {
    const kind = { invoiceKind: "creditNote" };
    const back = ofLines(["-24.00"], "-24.00", "-4.80", "-28.80");
    expect(check({ ...back, ...kind })).toMatchObject({
      path: "totals.grossTotal",
      rule: "creditNote",
      message:
        "it is -28.80, and the amounts of a credit note are positive: its kind says which way they go",
    });
    // Goods taken back can make an invoice negative.
    expect(check(back)).toBeNull();
    expect(check({ ...ofLines(["24.00"], "24.00", "4.80", "28.80"), ...kind })).toBeNull();
  });

  it("lets nothing be taxed at a rate of zero", () => {
    const { adjustments: _, ...bare } = invoice;
    const exempt = { category: "exempt" };
    const document = {
      ...bare,
      lines: [{ ...(invoice["lines"] as Json[])[0], lineAmount: "100.00", tax: exempt }],
      taxSubtotals: [{ ...exempt, taxableAmount: "100.00", taxAmount: "0.01" }],
      totals: {
        netTotal: "100.00",
        taxTotal: "0.01",
        grossTotal: "100.01",
        payableAmount: "100.01",
      },
    };
    expect(check(document)).toMatchObject({
      rule: "taxAmount",
      message: "it is 0.01, and nothing is due in the category exempt",
    });
  });

  it("taxes the standard category only, whatever rate the others write (audit)", () => {
    const { adjustments: _, ...bare } = invoice;
    const of = (tax: Json, taxAmount: string, grossTotal: string) =>
      check({
        ...bare,
        lines: [{ ...(invoice["lines"] as Json[])[0], lineAmount: "100.00", tax }],
        taxSubtotals: [{ ...tax, taxableAmount: "100.00", taxAmount }],
        totals: { netTotal: "100.00", taxTotal: taxAmount, grossTotal, payableAmount: grossTotal },
      });
    // The rate the goods would have had, written for information.
    expect(of({ category: "reverseCharge", rate: "20" }, "0.00", "100.00")).toBeNull();
    expect(of({ category: "exempt", rate: "20" }, "20.00", "120.00")).toMatchObject({
      path: "taxSubtotals[0].taxAmount",
      message: "it is 20.00, and nothing is due in the category exempt",
    });
  });

  it("asks no entry for a rate whose amounts make nothing (audit)", () => {
    const lines = invoice["lines"] as Json[];
    const at = (lineAmount: string, tax: Json) => ({ ...lines[0], lineAmount, tax });
    const ten = { category: "standard", rate: "10" };
    for (const more of [
      [at("0.00", { category: "zero" })],
      [at("0.00", ten)],
      [at("12.00", ten), at("-12.00", ten)],
    ]) {
      expect(check({ ...invoice, lines: [...lines, ...more] })).toBeNull();
    }
  });

  it("takes a tax rounded for each delivery note, or computed on prices with tax (audit)", () => {
    // Numbers that look random and are the same at each run.
    let seed = 7;
    const next = (most: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % most;
    };
    const cents = (units: number) => (units / 100).toFixed(2);
    for (const notes of [50, 100, 200]) {
      for (let run = 0; run < 100; run++) {
        const amounts: number[] = [];
        let tax = 0;
        for (let note = 0; note < notes; note++) {
          const lines = Array.from({ length: 3 }, () => 100 + next(20_000));
          amounts.push(...lines);
          tax += Math.round(lines.reduce((sum, line) => sum + line, 0) * 0.055);
        }
        const net = amounts.reduce((sum, amount) => sum + amount, 0);
        const document = ofLines(
          amounts.map(cents),
          cents(net),
          cents(tax),
          cents(net + tax),
          "5.5",
        );
        expect(check(document), `${notes} delivery notes`).toBeNull();
      }
      for (let run = 0; run < 100; run++) {
        // The price with its tax is the one agreed: the net is what is left of it.
        const gross = Array.from({ length: notes / 2 }, () => 100 + next(20_000));
        const nets = gross.map((amount) => Math.round(amount / 1.2));
        const [total, net] = [gross, nets].map((all) => all.reduce((sum, one) => sum + one, 0)) as [
          number,
          number,
        ];
        const document = ofLines(nets.map(cents), cents(net), cents(total - net), cents(total));
        expect(check(document), `${notes / 2} prices with tax`).toBeNull();
      }
    }
  });

  it("holds a net total to less than 1.00, however many lines are finer than a cent (audit)", () => {
    const lines = Array.from({ length: 1000 }, () => "1.001");
    const of = (net: string, tax: string, gross: string) => check(ofLines(lines, net, tax, gross));
    expect(of("1001.00", "200.20", "1201.20")).toBeNull();
    expect(of("1001.99", "200.40", "1202.39")).toBeNull();
    expect(of("1002.00", "200.40", "1202.40")).toMatchObject({ rule: "netTotal" });
    expect(of("1006.00", "201.20", "1207.20")).toMatchObject({ rule: "netTotal" });
  });

  it("rounds to the unit where invoices have no hundredths, whatever the standard says (audit)", () => {
    // 5 % of 1013 is 50.65.
    for (const currency of ["TWD", "HUF"]) {
      expect(check(ofLines(["1013"], "1013", "51", "1064", "5", currency))).toBeNull();
      expect(check(ofLines(["1013"], "1013", "53", "1066", "5", currency))).toMatchObject({
        rule: "taxAmount",
      });
      // With hundredths in its totals, it is a currency like the others.
      expect(check(ofLines(["10.13"], "10.13", "0.51", "10.64", "5", currency))).toBeNull();
      expect(check(ofLines(["10.13"], "10.13", "0.53", "10.66", "5", currency))).toMatchObject({
        rule: "taxAmount",
      });
    }
  });

  it("takes an entry of nothing for a rate that no line has, and refuses one of something", () => {
    const subtotals = invoice["taxSubtotals"] as Json[];
    const unused = { category: "standard", rate: "10", taxableAmount: "0.00", taxAmount: "0.00" };
    expect(check({ ...invoice, taxSubtotals: [...subtotals, unused] })).toBeNull();
    const made = { ...unused, taxableAmount: "5.00", taxAmount: "0.50" };
    expect(check({ ...invoice, taxSubtotals: [...subtotals, made] })).toMatchObject({
      path: "taxSubtotals[2].taxableAmount",
      message: "it is 5.00, and no line and no adjustment is standard at 10 %",
    });
  });

  it("gives the same answer whatever the order of the entries (review)", () => {
    const [first, second] = invoice["taxSubtotals"] as [Json, Json];
    const { rate: _, ...unsaid } = second;
    const wrong = { ...first, taxableAmount: "71.00", taxAmount: "3.91" };
    const answers = [
      [wrong, unsaid],
      [unsaid, wrong],
    ].map((taxSubtotals) => check({ ...invoice, taxSubtotals })?.rule);
    expect(answers[0]).toBe(answers[1]);
  });

  it("takes an amount due rounded for its payment, when the invoice says by how much", () => {
    const totals = { ...(invoice["totals"] as Json), payableAmount: "174.35" };
    expect(check({ ...invoice, totals })).toMatchObject({ rule: "payableAmount" });
    expect(check({ ...invoice, totals: { ...totals, roundingAmount: "-0.01" } })).toBeNull();
  });

  it("does not guess the base of a rate when an amount does not say its rate", () => {
    // The charge of the example, without its tax: 10.00 of the 82.00 at 20 % is not explained.
    expect(check(edit(invoice, "adjustments.0.tax"))).toBeNull();
    const standard = edit(invoice, "lines.0.tax", { category: "standard" });
    expect(check(standard)).toBeNull();
  });

  it.each([200, 1000, 10_000])(
    "holds the tax of %i lines to less than 1.00 when a charge does not say its rate (gate, audit)",
    (n) => {
      // Lines of 100.00 at 20 %, and a charge of 10.00 that is in the base and gives no tax.
      const net = n * 100 + 10;
      const of = (cents: number) => {
        const tax = (net * 20 + cents) / 100;
        const lines = Array.from({ length: n }, () => "100.00");
        const document = ofLines(lines, net.toFixed(2), tax.toFixed(2), (net + tax).toFixed(2));
        return check({ ...document, adjustments: [{ kind: "charge", amount: "10.00" }] });
      };
      expect(of(0)).toBeNull();
      expect(of(99)).toBeNull();
      expect(of(100)).toMatchObject({ path: "taxSubtotals[0].taxAmount", rule: "taxAmount" });
      expect(of(-100)).toMatchObject({ rule: "taxAmount" });
    },
  );

  it("still takes the taxes of the lines rounded one by one beside such a charge", () => {
    // A thousand times 0.07, and 2.00 for the charge.
    const lines = Array.from({ length: 1000 }, () => "0.33");
    const document = ofLines(lines, "340.00", "72.00", "412.00");
    const adjustments = [{ kind: "charge", amount: "10.00" }];
    expect(check({ ...document, adjustments })).toBeNull();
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

  it("refuses an invoice with a tax that no rounding explains, whatever the invoice (review)", () => {
    fc.assert(
      fc.property(canonicalDocuments("invoice"), fc.nat(), (document, which) => {
        const subtotals = document["taxSubtotals"] as Record<string, string>[];
        const at = which % subtotals.length;
        // 1.00 more, or 100 francs: past what any number of roundings may make.
        const more = document["currency"] === "XPF" ? 100n : 1n;
        const changed = subtotals.map((subtotal, i) => {
          if (i !== at) return subtotal;
          const before = subtotal["taxAmount"] as string;
          const decimals = before.length - before.indexOf(".") - 1;
          const taxAmount = moved(before, more * 10n ** BigInt(decimals));
          return { ...subtotal, taxAmount };
        });
        expect(check({ ...document, taxSubtotals: changed })).toMatchObject({
          path: `taxSubtotals[${at}].taxAmount`,
          rule: "taxAmount",
        });
      }),
      { numRuns: 200 },
    );
  });

  it("refuses an invoice whose net, tax or gross total is a cent off, whatever the invoice", () => {
    fc.assert(
      fc.property(
        canonicalDocuments("invoice"),
        fc.constantFrom("netTotal", "taxTotal", "grossTotal", "payableAmount"),
        (document, name) => {
          const totals = document["totals"] as Record<string, string>;
          const wrong = { ...totals, [name]: moved(totals[name] as string, 1n) };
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
