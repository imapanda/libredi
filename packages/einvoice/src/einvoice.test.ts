import { readdirSync, readFileSync } from "node:fs";
import type { Invoice } from "@libredi/contracts/canonical/v1";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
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
