import { readdirSync, readFileSync } from "node:fs";
import type { Invoice } from "@libredi/contracts/canonical/v1";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkInvoice, EInvoiceError, toCii, toUbl } from "./index.ts";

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
  it.each([
    [
      "an amount with three decimals",
      (i: Invoice) => {
        i.totals.payableAmount = "174.365";
      },
      { code: "AMOUNT_PRECISION", path: "totals.payableAmount", rule: "BR-DEC" },
    ],
    [
      "a net total that is not the lines and adjustments",
      (i: Invoice) => {
        i.totals.netTotal = "150.00";
      },
      { code: "TOTALS_MISMATCH", path: "totals.netTotal", rule: "BR-CO-13" },
    ],
    [
      "tax subtotals that do not add up to the tax total",
      (i: Invoice) => {
        (i.taxSubtotals[0] as { taxAmount: string }).taxAmount = "4.00";
      },
      { code: "TOTALS_MISMATCH", path: "totals.taxTotal", rule: "BR-CO-14" },
    ],
    [
      "a gross total that is not net plus tax",
      (i: Invoice) => {
        i.totals.grossTotal = "174.00";
      },
      { code: "TOTALS_MISMATCH", path: "totals.grossTotal", rule: "BR-CO-15" },
    ],
    [
      "an amount due that forgets the prepaid amount",
      (i: Invoice) => {
        i.totals.prepaidAmount = "10.00";
      },
      { code: "TOTALS_MISMATCH", path: "totals.payableAmount", rule: "BR-CO-16" },
    ],
    [
      "a seller without a country",
      (i: Invoice) => {
        delete i.parties.supplier.address;
      },
      { code: "MISSING_COUNTRY", path: "parties.supplier.address.country", rule: "BR-09" },
    ],
    [
      "a charge on the invoice without its tax",
      (i: Invoice) => {
        const [charge] = i.adjustments ?? [];
        if (charge !== undefined) delete (charge as { tax?: unknown }).tax;
      },
      { code: "MISSING_TAX", path: "adjustments[0].tax", rule: "BR-37" },
    ],
    [
      "an exempt subtotal without its reason",
      (i: Invoice) => {
        i.taxSubtotals = [
          { ...(i.taxSubtotals[0] as Invoice["taxSubtotals"][0]), category: "exempt" },
          i.taxSubtotals[1] as Invoice["taxSubtotals"][0],
        ];
      },
      {
        code: "MISSING_EXEMPTION_REASON",
        path: "taxSubtotals[0].exemptionReason",
        rule: "BR-E-10",
      },
    ],
    [
      "an amount due without a due date or payment terms",
      (i: Invoice) => {
        delete i.payment;
      },
      { code: "MISSING_PAYMENT_TERMS", path: "payment", rule: "BR-CO-25" },
    ],
  ])("refuses %s", (_label, change, expected) => {
    const invoice = clone();
    change(invoice);
    expect(failure(invoice)).toEqual(expected);
    expect(() => toUbl(invoice)).toThrow(EInvoiceError);
    expect(() => toCii(invoice)).toThrow(EInvoiceError);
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
