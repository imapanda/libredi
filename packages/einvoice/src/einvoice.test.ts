import { readdirSync, readFileSync } from "node:fs";
import type { Invoice } from "@libredi/contracts/canonical/v1";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isCountry, isCurrency } from "./codes.ts";
import {
  checkEn16931,
  checkInvoice,
  describeProblems,
  EInvoiceError,
  type EInvoiceProblem,
  Problems,
  toCii,
  toUbl,
} from "./index.ts";
import { isBlank } from "./model.ts";
import { mostBytes } from "./size.ts";
import { BROKEN } from "./testing/broken.ts";

const canonical = new URL("../../../contracts/canonical/v1/", import.meta.url);
const read = (url: URL) => JSON.parse(readFileSync(url, "utf8"));
const example = read(new URL("examples/invoice.json", canonical)) as Invoice;
const fixtures = new URL("../fixtures/", import.meta.url);
const all: [string, Invoice][] = [
  ["contract-example", example],
  ...readdirSync(fixtures)
    .filter((name) => name.endsWith(".json"))
    .map((name): [string, Invoice] => [name, read(new URL(name, fixtures))]),
];

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(read(new URL("common.schema.json", canonical)));
const validInvoice = ajv.compile(read(new URL("invoice.schema.json", canonical)));

const clone = (): Invoice => structuredClone(example);
const problemsOf = (invoice: Invoice) => {
  const problems = new Problems();
  checkEn16931(invoice, problems);
  return problems.kept;
};
const failure = (invoice: Invoice): { code: string; path: string; rule: string | undefined } => {
  try {
    checkInvoice(invoice);
  } catch (error) {
    if (error instanceof EInvoiceError)
      return { code: error.code, path: error.path, rule: error.rule };
    throw error;
  }
  return { code: "none", path: "", rule: undefined };
};

describe("the fixtures", () => {
  it.each(all)("%s is a canonical invoice that adds up", (_name, invoice) => {
    expect(validInvoice(invoice), JSON.stringify(validInvoice.errors)).toBe(true);
    expect(() => checkInvoice(invoice)).not.toThrow();
  });
});

describe("UBL", () => {
  it("writes an EN 16931 invoice with the facts of the canonical one", () => {
    const xml = toUbl(example);
    expect(xml).toMatch(
      /^<\?xml version="1.0" encoding="UTF-8"\?>\n<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"/,
    );
    for (const part of [
      "<cbc:CustomizationID>urn:cen.eu:en16931:2017</cbc:CustomizationID>",
      "<cbc:ID>INV-2030-0001</cbc:ID>",
      "<cbc:IssueDate>2030-10-25</cbc:IssueDate>",
      "<cbc:DueDate>2030-11-24</cbc:DueDate>",
      "<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>",
      '<cbc:ID schemeID="0088">9520000000035</cbc:ID>',
      "<cbc:CompanyID>FR00000000000</cbc:CompanyID>",
      '<cbc:CompanyID schemeID="0009">00000000000000</cbc:CompanyID>',
      '<cbc:InvoicedQuantity unitCode="H87">12</cbc:InvoicedQuantity>',
      '<cbc:ID schemeID="0160">9520000010010</cbc:ID>',
      '<cbc:TaxAmount currencyID="EUR">20.36</cbc:TaxAmount>',
      '<cbc:PayableAmount currencyID="EUR">174.36</cbc:PayableAmount>',
      "<cbc:PaymentMeansCode>58</cbc:PaymentMeansCode>",
    ]) {
      expect(xml).toContain(part);
    }
  });

  it("writes a credit note as a CreditNote, with the invoice it corrects", () => {
    const xml = toUbl(read(new URL("credit-note.json", fixtures)));
    expect(xml).toContain("<CreditNote xmlns=");
    expect(xml).toContain("<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>");
    expect(xml).toContain(
      "<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>INV-2030-0001</cbc:ID>",
    );
    expect(xml).toContain("<cbc:CreditedQuantity");
    expect(xml).not.toContain("<cbc:DueDate>");
  });
});

describe("CII", () => {
  it("writes an EN 16931 Cross Industry Invoice with the facts of the canonical one", () => {
    const xml = toCii(example);
    for (const part of [
      "<ram:GuidelineSpecifiedDocumentContextParameter><ram:ID>urn:cen.eu:en16931:2017</ram:ID>",
      "<ram:TypeCode>380</ram:TypeCode>",
      '<udt:DateTimeString format="102">20301025</udt:DateTimeString>',
      '<ram:BilledQuantity unitCode="H87">12</ram:BilledQuantity>',
      '<ram:SpecifiedTaxRegistration><ram:ID schemeID="VA">FR00000000000</ram:ID>',
      "<ram:IBANID>FR0000000000000000000000000</ram:IBANID>",
      '<ram:TaxTotalAmount currencyID="EUR">20.36</ram:TaxTotalAmount>',
      "<ram:DuePayableAmount>174.36</ram:DuePayableAmount>",
    ]) {
      expect(xml).toContain(part);
    }
  });
});

describe("the references", () => {
  const references: Invoice["references"] = [
    { type: "order", value: "PO-1" },
    { type: "order", value: "PO-2" },
    { type: "despatchAdvice", value: "DES-1" },
    { type: "despatchAdvice", value: "DES-2" },
    { type: "contract", value: "CT-1" },
    { type: "contract", value: "CT-2" },
    { type: "orderResponse", value: "ORS-1" },
    { type: "other", value: "X-1", label: "Fictitious permit" },
  ];

  it("are all written: the first of each where EN 16931 has one place, the others as documents", () => {
    const invoice = { ...clone(), references };
    const ubl = toUbl(invoice);
    const cii = toCii(invoice);
    expect(ubl).toContain("<cac:OrderReference><cbc:ID>PO-1</cbc:ID></cac:OrderReference>");
    expect(cii).toContain("<ram:IssuerAssignedID>PO-1</ram:IssuerAssignedID>");
    for (const [id, what] of [
      ["PO-2", "Order"],
      ["DES-2", "Despatch advice"],
      ["CT-2", "Contract"],
      ["ORS-1", "Order response"],
      ["X-1", "Fictitious permit"],
    ]) {
      expect(ubl).toContain(
        `<cac:AdditionalDocumentReference><cbc:ID>${id}</cbc:ID><cbc:DocumentDescription>${what}</cbc:DocumentDescription>`,
      );
      expect(cii).toContain(
        `<ram:AdditionalReferencedDocument><ram:IssuerAssignedID>${id}</ram:IssuerAssignedID><ram:TypeCode>916</ram:TypeCode><ram:Name>${what}</ram:Name>`,
      );
    }
  });

  it("of a credit note to several invoices are all in UBL, and refused in CII, which has one", () => {
    const note = read(new URL("credit-note.json", fixtures)) as Invoice;
    note.references = ["INV-1", "INV-2"].map((value) => ({ type: "invoice" as const, value }));
    expect(toUbl(note).match(/<cac:BillingReference>/g)).toHaveLength(2);
    expect(() => toCii(note)).toThrow(/names one corrected invoice, and this one corrects 2/);
  });
});

/** The start of a tag this package writes: a prefixed element, the root, or the XML declaration. */
const OUR_MARKUP =
  /^(<\/?(cbc|cac|ram|rsm|udt|qdt):[A-Za-z]+[ >]|<\/?(Invoice|CreditNote)[ >]|<\?xml )/;

describe("text from partners", () => {
  it("is escaped, and control characters XML cannot carry are replaced, whatever it holds", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", minLength: 1, maxLength: 60 }), (name) => {
        // A name that says nothing is refused, as a missing one: the test after this one.
        fc.pre(!isBlank(name));
        const invoice = clone();
        invoice.parties.supplier.name = name;
        invoice.notes = [name, `<script>${name}</script>`];
        for (const xml of [toUbl(invoice), toCii(invoice)]) {
          // Every < of the output starts one of our elements or the declaration, every & an entity.
          for (let at = xml.indexOf("<"); at !== -1; at = xml.indexOf("<", at + 1)) {
            expect(xml.slice(at, at + 80)).toMatch(OUR_MARKUP);
          }
          for (let at = xml.indexOf("&"); at !== -1; at = xml.indexOf("&", at + 1)) {
            expect(
              ["&amp;", "&lt;", "&gt;", "&quot;"].some((entity) => xml.startsWith(entity, at)),
            ).toBe(true);
          }
          // biome-ignore lint/suspicious/noControlCharactersInRegex: none may reach the XML
          expect(xml).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
        }
      }),
    );
  });

  it.each(["\t", " \n ", "\u0001", "\u0001 \u000b"])("is no name when it is %j", (name) => {
    const invoice = clone();
    invoice.parties.supplier.name = name;
    expect(failure(invoice)).toMatchObject({ code: "MISSING_NAME" });
  });
});

describe("what EN 16931 refuses, said before writing", () => {
  it.each(BROKEN)("refuses $what", ({ base, change, code, path, rule }) => {
    const invoice = base === undefined ? clone() : read(new URL(base, fixtures));
    change(invoice);
    expect(failure(invoice)).toEqual({ code, path, rule });
    expect(() => toUbl(invoice)).toThrow(EInvoiceError);
    expect(() => toCii(invoice)).toThrow(EInvoiceError);
  });

  it("refuses another category on an invoice not subject to VAT", () => {
    const invoice = read(new URL("not-subject.json", fixtures)) as Invoice;
    (invoice.lines[0] as Invoice["lines"][0]).tax = { category: "zero" };
    expect(problemsOf(invoice).map(({ code }) => code)).toContain("TAX_CATEGORIES_MIXED");
  });

  it("compares a tax subtotal with its lines to the cent, as the rules of CII do", () => {
    const invoice = clone();
    invoice.taxSubtotals[0].taxableAmount = "72.01";
    expect(failure(invoice)).toMatchObject({ path: "taxSubtotals[0].taxableAmount" });
  });

  it("asks a credit note for no day to pay it by", () => {
    const note = read(new URL("credit-note.json", fixtures)) as Invoice;
    delete note.payment;
    expect(failure(note).code).toBe("none");
  });

  it("takes a tax added up line by line, less than a unit away from the base at its rate", () => {
    const invoice = clone();
    invoice.taxSubtotals[0].taxAmount = "4.95";
    invoice.totals.taxTotal = "21.35";
    invoice.totals.grossTotal = invoice.totals.payableAmount = "175.35";
    expect(failure(invoice).code).toBe("none");
  });

  it("lists every problem, in the order of the document, and cuts the text to what fits", () => {
    const invoice = clone();
    delete invoice.parties.supplier.name;
    invoice.totals.taxTotal = "1.00";
    invoice.totals.grossTotal = "2.00";
    const problems = problemsOf(invoice);
    expect(problems.map(({ path }) => path)).toEqual([
      "parties.supplier.name",
      "totals.taxTotal",
      "totals.grossTotal",
      "totals.payableAmount",
    ]);
    const error = new EInvoiceError(problems as [EInvoiceProblem, ...EInvoiceProblem[]], 9);
    expect(describeProblems(error)).toMatch(
      /^MISSING_NAME at parties\.supplier\.name: .* \(BR-06\); TOTALS_MISMATCH at totals\.taxTotal: /,
    );
    expect(describeProblems(error, 120)).toMatch(/\(BR-06\); and 8 more$/);
  });

  it("accepts the same amounts written with trailing zeros or none", () => {
    const invoice = clone();
    invoice.totals.netTotal = "154";
    invoice.totals.grossTotal = "174.360";
    expect(failure(invoice).code).toBe("none");
    expect(toUbl(invoice)).toContain(
      '<cbc:TaxExclusiveAmount currencyID="EUR">154.00</cbc:TaxExclusiveAmount>',
    );
  });
});

describe("the size of an invoice", () => {
  /** An invoice of `count` lines that adds up: each is 10 items at 1.20, at 20 %. */
  const long = (count: number, change: (line: Invoice["lines"][0]) => void = () => {}) => {
    const invoice = clone();
    const euros = (cents: number) => (cents / 100).toFixed(2);
    delete invoice.adjustments;
    invoice.lines = Array.from({ length: count }, (_, i) => {
      const line: Invoice["lines"][0] = {
        lineNumber: i + 1,
        product: { description: `SAMPLE ITEM ${i}`, supplierItemId: `SUP-${i}` },
        quantity: { value: "10", unit: "PCE" },
        unitPrice: { amount: "1.20", basisQuantity: "1" },
        lineAmount: "12.00",
        tax: { category: "standard", rate: "20" },
      };
      change(line);
      return line;
    }) as Invoice["lines"];
    const [net, tax] = [count * 1200, count * 240];
    const totals = { taxableAmount: euros(net), taxAmount: euros(tax) };
    invoice.taxSubtotals = [{ category: "standard", rate: "20", ...totals }];
    invoice.totals = {
      netTotal: euros(net),
      taxTotal: euros(tax),
      grossTotal: euros(net + tax),
      payableAmount: euros(net + tax),
    };
    return invoice;
  };
  const tooLarge = { code: "INVOICE_TOO_LARGE", path: "lines", rule: undefined };

  it("is at most ten thousand lines", () => {
    expect(failure(long(10_000)).code).toBe("none");
    expect(failure(long(10_001))).toEqual(tooLarge);
    // That alone: the lines of an invoice too long are not read.
    expect(problemsOf(long(10_001, (line) => (line.lineAmount = "1.00")))).toHaveLength(1);
  });

  it("is at most that of a file, whatever its texts are", () => {
    const notes = (length: number) => (line: Invoice["lines"][0]) => {
      line.notes = ["X".repeat(length)];
    };
    expect(failure(long(5000, notes(500))).code).toBe("none");
    expect(failure(long(10_000, notes(1000)))).toEqual(tooLarge);
  });

  it("is never more than what the check counts (property)", () => {
    const text = fc.string({
      unit: fc.constantFrom('"', "&", "é", "€", "\u{1f4e6}", "\u0001", "a"),
      minLength: 1,
      maxLength: 40,
    });
    const sources = [...all.map(([, invoice]) => invoice), long(1), long(40)];
    fc.assert(
      fc.property(fc.constantFrom(...sources), text, (source, said) => {
        fc.pre(!isBlank(said));
        const invoice = structuredClone(source);
        invoice.parties.supplier.name = invoice.parties.buyer.name = said;
        invoice.notes = Array(20).fill(said);
        for (const line of invoice.lines) {
          line.product.description = said;
          line.notes = [said, said];
        }
        for (const xml of [toUbl(invoice), toCii(invoice)]) {
          expect(Buffer.byteLength(xml)).toBeLessThan(mostBytes(invoice));
        }
      }),
    );
  });

  it("counts more than the tags of every part that may repeat", () => {
    const sizes = (change: (invoice: Invoice, times: number) => void) => {
      const [one, many] = [1, 201].map((times) => {
        const invoice = clone();
        change(invoice, times);
        return {
          xml: [toUbl(invoice), toCii(invoice)].map((xml) => xml.length),
          most: mostBytes(invoice),
        };
      }) as [{ xml: number[]; most: number }, { xml: number[]; most: number }];
      return {
        xml: Math.max(...many.xml.map((n, i) => n - (one.xml[i] ?? 0))),
        most: many.most - one.most,
      };
    };
    const repeated = {
      notes: sizes((invoice, n) => (invoice.notes = Array(n).fill("n"))),
      references: sizes((invoice, n) => {
        // Each another one: the same reference twice is written once.
        invoice.references = Array.from({ length: n }, (_, i) => ({
          type: "other",
          value: `${i}`,
        }));
      }),
      adjustments: sizes((invoice, n) => {
        const tax = { category: "standard" as const, rate: "20" };
        const zero = { kind: "charge" as const, amount: "0", reason: "r", tax };
        invoice.adjustments = [...(invoice.adjustments ?? []), ...Array(n).fill(zero)];
      }),
      "adjustments of a line": sizes((invoice, n) => {
        const zero = { kind: "allowance" as const, amount: "0" };
        Object.assign(invoice.lines[0], { adjustments: Array(n).fill(zero) });
      }),
    };
    for (const [what, { xml, most }] of Object.entries(repeated)) {
      expect(xml, what).toBeGreaterThan(0);
      expect(most, what).toBeGreaterThan(xml);
    }
  });
});

describe("a control character", () => {
  it("is refused in a number, which would become another one", () => {
    const invoice = clone();
    invoice.documentNumber = "INV\u0001";
    invoice.references = [{ type: "order", value: "PO\u0002" }];
    invoice.parties.buyer.identifiers = [{ scheme: "siren", value: "00000000\u0003" }];
    Object.assign(invoice.lines[0]?.product ?? {}, {
      supplierItemId: "S\u0004",
      buyerItemId: "B\u0005",
    });
    expect(problemsOf(invoice).map(({ code, path }) => `${code} ${path}`)).toEqual(
      [
        "documentNumber",
        "references[0].value",
        "parties.buyer.identifiers[0].value",
        "lines[0].product.supplierItemId",
        "lines[0].product.buyerItemId",
      ].map((path) => `FORBIDDEN_CHARACTER ${path}`),
    );
  });
});

describe("the codes", () => {
  const withUnit = (unit: string | undefined) => {
    const invoice = clone();
    Object.assign(invoice.lines[0], { quantity: { value: "12", ...(unit && { unit }) } });
    return invoice;
  };

  it.each([
    [undefined, "C62"],
    ["PCE", "H87"],
    ["KGM", "KGM"],
    ["PK", "XPK"],
    ["XPK", "XPK"],
    ["CS", "XCS"],
    ["BO", "XBO"],
    ["PL", "XPL"],
  ])("writes the unit %s as %s, in both syntaxes", (unit, code) => {
    expect(toUbl(withUnit(unit))).toContain(`<cbc:InvoicedQuantity unitCode="${code}">12<`);
    expect(toCii(withUnit(unit))).toContain(`<ram:BilledQuantity unitCode="${code}">12<`);
  });

  it("knows countries by their own code, and Greece and Northern Ireland by that of their VAT", () => {
    expect(["FR", "GB", "GR", "XK", "UK", "EU", "ZZ", "fr", "F", "FRA"].filter(isCountry)).toEqual([
      "FR",
      "GB",
      "GR",
    ]);
    for (const vat of ["EL000000000", "GR000000000", "XI000000000"]) {
      const invoice = clone();
      invoice.parties.buyer.identifiers = [{ scheme: "vat", value: vat }];
      expect(problemsOf(invoice), vat).toEqual([]);
    }
  });

  it("knows the currencies in use", () => {
    expect(["EUR", "CHF", "JPY", "XYZ", "FRF", "HRK"].filter(isCurrency)).toEqual([
      "EUR",
      "CHF",
      "JPY",
    ]);
  });

  it("names an item by a number when its description is made of spaces", () => {
    const invoice = clone();
    Object.assign(invoice.lines[0], { product: { description: " ", supplierItemId: "SUP-001" } });
    expect(problemsOf(invoice)).toEqual([]);
    expect(toUbl(invoice)).toContain("<cbc:Name>SUP-001</cbc:Name>");
    expect(toCii(invoice)).toContain("<ram:Name>SUP-001</ram:Name>");
  });
});

describe("an amount due that is rounded, and a tax in the currency it is accounted for", () => {
  const invoice = clone();
  invoice.currency = "USD";
  invoice.accountingTax = { currency: "EUR", taxTotal: "18.3" };
  invoice.totals.roundingAmount = "-0.01";
  invoice.totals.payableAmount = "174.35";

  it("are written in UBL, the second tax as a total of its own, without its rates", () => {
    const xml = toUbl(invoice);
    expect(xml).toContain("<cbc:TaxCurrencyCode>EUR</cbc:TaxCurrencyCode>");
    expect(xml).toContain(
      '<cac:TaxTotal><cbc:TaxAmount currencyID="EUR">18.30</cbc:TaxAmount></cac:TaxTotal>',
    );
    expect(xml).toContain(
      '<cbc:PayableRoundingAmount currencyID="USD">-0.01</cbc:PayableRoundingAmount><cbc:PayableAmount currencyID="USD">174.35</cbc:PayableAmount>',
    );
  });

  it("are written in CII", () => {
    const xml = toCii(invoice);
    expect(xml).toContain("<ram:TaxCurrencyCode>EUR</ram:TaxCurrencyCode>");
    expect(xml).toContain(
      '<ram:TaxTotalAmount currencyID="USD">20.36</ram:TaxTotalAmount><ram:TaxTotalAmount currencyID="EUR">18.30</ram:TaxTotalAmount><ram:RoundingAmount>-0.01</ram:RoundingAmount>',
    );
  });
});

describe("the amount of a line against its quantity and its price", () => {
  /** What is said of a line of these values, the rest of the invoice apart. */
  const said = (
    quantity: string,
    price: string,
    basisQuantity: string | undefined,
    lineAmount: string,
    adjustments: Invoice["lines"][0]["adjustments"] = [],
  ) => {
    const invoice = clone();
    Object.assign(invoice.lines[0], {
      quantity: { value: quantity },
      unitPrice: { amount: price, ...(basisQuantity === undefined ? {} : { basisQuantity }) },
      lineAmount,
      adjustments,
    });
    return problemsOf(invoice)
      .filter(({ code }) => code === "LINE_AMOUNT_MISMATCH")
      .map(({ path }) => path);
  };

  it.each([
    ["exactly", "12", "1.15", undefined, "13.80"],
    ["rounded to the cent", "1250.5", "0.4567", undefined, "571.10"],
    ["for a price of a thousand", "2500", "13.4275", "1000", "33.57"],
    ["for a price of a third of a unit", "1", "1.00", "3", "0.33"],
    ["with a price shown with fewer decimals than it has", "1000", "0.46", undefined, "456.70"],
    ["as far as a price rounded to the cent lets it", "2500", "12", undefined, "29987.50"],
    ["with a price without the zero at its end", "1000", "1.5", undefined, "1504.00"],
    ["for a return", "-3", "12.00", undefined, "-36.00"],
    ["for nothing", "0", "12.00", undefined, "0.00"],
    ["for a free item", "5", "0", undefined, "0.00"],
  ])("agrees %s", (_how, quantity, price, basis, lineAmount) => {
    expect(said(quantity, price, basis, lineAmount)).toEqual([]);
  });

  it.each([
    ["of a price for a hundred that does not say so", "200", "15.00", undefined, "30.00"],
    ["of another price", "1000", "0.46", undefined, "470.00"],
    ["beyond what a price rounded to the cent lets it", "2500", "12", undefined, "29987.48"],
    ["a tenth of the price away", "1000", "1.5", undefined, "1540.00"],
    ["with the wrong sign", "-3", "12.00", undefined, "36.00"],
    ["for nothing", "0", "12.00", undefined, "12.00"],
  ])("is refused when it is %s", (_how, quantity, price, basis, lineAmount) => {
    expect(said(quantity, price, basis, lineAmount)).toEqual(["lines[0].lineAmount"]);
  });

  it("counts the discounts and the charges of the line, once", () => {
    const adjustments = [
      { kind: "allowance" as const, amount: "3.80" },
      { kind: "charge" as const, amount: "1.00" },
    ];
    expect(said("12", "1.15", undefined, "11.00", adjustments)).toEqual([]);
    // A price that already counts the discount, next to that discount: counted twice.
    expect(said("12", "1.15", undefined, "13.80", adjustments)).toEqual(["lines[0].lineAmount"]);
  });

  it("is not looked for with a price for nothing", () => {
    expect(said("12", "1.15", "0.0", "13.80")).toEqual(["lines[0].unitPrice.basisQuantity"]);
  });

  it("is not looked for with a quantity or a price that is no number, which is said", () => {
    const invoice = clone();
    Object.assign(invoice.lines[0], {
      quantity: { value: "1e3" },
      unitPrice: { amount: "1.2.3", basisQuantity: "" },
    });
    expect(problemsOf(invoice).map(({ code, path }) => `${code} ${path}`)).toEqual([
      "AMOUNT_PRECISION lines[0].quantity.value",
      "AMOUNT_PRECISION lines[0].unitPrice.amount",
      "AMOUNT_PRECISION lines[0].unitPrice.basisQuantity",
    ]);
  });

  it("agrees for any quantity and price, whatever the price was rounded to (property)", () => {
    const decimal = (max: number, scale: number) =>
      fc
        .integer({ min: 1, max })
        .map((n) => [BigInt(n), (n / 10 ** scale).toFixed(scale)] as const);
    fc.assert(
      fc.property(
        decimal(5_000_000, 3),
        decimal(5_000_000, 5),
        fc.constantFrom(2, 3, 4, 5),
        ([q, quantity], [p], shown) => {
          // The sender computes with five decimals and shows fewer, rounded half up.
          const step = 10n ** BigInt(5 - shown);
          const digits = ((p + step / 2n) / step).toString().padStart(shown + 1, "0");
          const price = `${digits.slice(0, -shown)}.${digits.slice(-shown)}`;
          const cents = (q * p + 500_000n) / 1_000_000n;
          const text = cents.toString().padStart(3, "0");
          expect(
            said(quantity, price, undefined, `${text.slice(0, -2)}.${text.slice(-2)}`),
          ).toEqual([]);
        },
      ),
      { numRuns: 300 },
    );
  });
});
