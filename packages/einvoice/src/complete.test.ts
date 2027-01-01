import { readdirSync, readFileSync } from "node:fs";
import type { Invoice, Party } from "@libredi/contracts/canonical/v1";
import { describe, expect, it } from "vitest";
import {
  completeInvoice,
  type EInvoiceData,
  type EInvoiceError,
  EInvoiceFormatError,
  loadEInvoiceFormat,
  renderEInvoices,
  writeEInvoice,
} from "./index.ts";

const canonical = new URL("../../../contracts/canonical/v1/", import.meta.url);
const example = JSON.parse(
  readFileSync(new URL("examples/invoice.json", canonical), "utf8"),
) as Invoice;

const address = (street: string) => ({
  street,
  postalCode: "00000",
  city: "EXEMPLEVILLE",
  country: "FR",
});
const SUPPLIER: Party = {
  gln: "9520000000035",
  name: "SAMPLE SUPPLIER SARL",
  address: address("1 RUE FICTIVE"),
  identifiers: [
    { scheme: "siren", value: "000000001" },
    { scheme: "vat", value: "FR00000000001" },
  ],
};
const BUYER: Party = {
  gln: "9520000000011",
  name: "SAMPLE RETAIL SA",
  address: address("2 RUE FICTIVE"),
  identifiers: [{ scheme: "siren", value: "000000002" }],
};
const DEPOT: Party = {
  gln: "9520000000028",
  name: "SAMPLE DEPOT NORD",
  address: address("3 RUE FICTIVE"),
};
const DATA: EInvoiceData = { operationCategory: "goods", parties: [SUPPLIER, BUYER, DEPOT] };

/** What a retail INVOIC says: the parties by their GLN only. */
function bare(): Invoice {
  const invoice = structuredClone(example);
  invoice.parties = {
    supplier: { gln: "9520000000035" },
    buyer: { gln: "9520000000011" },
    shipTo: { gln: "9520000000028" },
  };
  for (const [i, line] of invoice.lines.entries()) line.product.description = `SAMPLE ITEM ${i}`;
  return invoice;
}
const format = (data: EInvoiceData = DATA, more: Record<string, unknown> = {}) =>
  loadEInvoiceFormat({
    formatVersion: 1,
    format: "einvoice",
    syntax: "ubl",
    requirements: "france",
    data,
    ...more,
  });
const refusal = (run: () => unknown): EInvoiceError => {
  try {
    run();
  } catch (error) {
    return error as EInvoiceError;
  }
  throw new Error("nothing was refused");
};
const found = (invoice: Invoice, data: EInvoiceData = DATA) =>
  refusal(() => writeEInvoice(format(data), invoice)).problems.map(({ code, path }) => [
    code,
    path,
  ]);

describe("completing an invoice", () => {
  it("fills what the parties lack from the record of their GLN, and says what it added", () => {
    const { invoice, added, problems } = completeInvoice(bare(), DATA);
    expect(problems).toEqual([]);
    expect(invoice.parties).toEqual({ supplier: SUPPLIER, buyer: BUYER, shipTo: DEPOT });
    expect(invoice.operationCategory).toBe("goods");
    expect(added).toContainEqual({ path: "parties.buyer.identifiers.siren", from: "data" });
    expect(added).toContainEqual({ path: "parties.shipTo.address.city", from: "data" });
    expect(added).toContainEqual({ path: "operationCategory", from: "data" });
  });

  it("never changes the invoice it was given", () => {
    const invoice = bare();
    completeInvoice(invoice, DATA);
    expect(invoice).toEqual(bare());
  });

  it("never replaces what the invoice says", () => {
    const given = bare();
    given.parties.buyer.name = "SAMPLE RETAIL, NORTH";
    given.operationCategory = "mixed";
    given.vatOnDebits = true;
    const { invoice } = completeInvoice(given, { ...DATA, vatOnDebits: false });
    expect(invoice.parties.buyer.name).toBe("SAMPLE RETAIL, NORTH");
    expect(invoice).toMatchObject({ operationCategory: "mixed", vatOnDebits: true });
  });

  it("completes an address the record agrees with, and leaves another one as it is", () => {
    const given = bare();
    given.parties.buyer.address = { city: "Exempleville" };
    expect(completeInvoice(given, DATA).invoice.parties.buyer.address).toEqual({
      ...BUYER.address,
      city: "Exempleville",
    });
    // Half of one address and half of another is no address.
    given.parties.buyer.address = { city: "AUTREVILLE" };
    expect(completeInvoice(given, DATA).invoice.parties.buyer.address).toEqual({
      city: "AUTREVILLE",
    });
  });

  it("finds a party without a GLN by another identifier, when one record only has it", () => {
    const given = bare();
    given.parties.buyer = { identifiers: [{ scheme: "siren", value: "000 000 002" }] };
    expect(completeInvoice(given, DATA).invoice.parties.buyer).toMatchObject({
      gln: BUYER.gln,
      name: BUYER.name,
    });
    const shop: Party = { ...BUYER, gln: "9520000000042", name: "SAMPLE SHOP" };
    const two = { ...DATA, parties: [SUPPLIER, BUYER, shop] };
    expect(completeInvoice(given, two).invoice.parties.buyer.name).toBeUndefined();
  });

  it("does not take the record of another GLN for a party, even with the same company number", () => {
    const given = bare();
    given.parties.buyer = { gln: "9520000000042", identifiers: [...(BUYER.identifiers ?? [])] };
    expect(completeInvoice(given, DATA).invoice.parties.buyer.name).toBeUndefined();
  });

  it("reads the SIREN in a SIRET, and refuses two that are not of one company", () => {
    const given = bare();
    given.parties.buyer.identifiers = [{ scheme: "siret", value: "000000003 00002" }];
    const alone = { ...DATA, parties: [SUPPLIER, { ...BUYER, identifiers: [] }, DEPOT] };
    const { invoice, added } = completeInvoice(given, alone);
    expect(invoice.parties.buyer.identifiers).toContainEqual({
      scheme: "siren",
      value: "000000003",
    });
    expect(added).toContainEqual({ path: "parties.buyer.identifiers.siren", from: "invoice" });
    expect(completeInvoice(given, DATA).problems).toMatchObject([
      { code: "PARTY_DATA_CONFLICT", path: "parties.buyer.identifiers" },
    ]);
  });

  it("refuses an invoice whose company numbers are not those of its record", () => {
    const given = bare();
    given.parties.supplier.identifiers = [{ scheme: "vat", value: "FR00000000009" }];
    expect(found(given)).toEqual([["PARTY_DATA_CONFLICT", "parties.supplier.identifiers"]]);
    // The same number written with spaces is the same number.
    given.parties.supplier.identifiers = [{ scheme: "vat", value: "FR 00 000 000 001" }];
    expect(completeInvoice(given, DATA).problems).toEqual([]);
  });

  it("writes company numbers without the spaces a partner writes them with", () => {
    const given = bare();
    given.parties.supplier.identifiers = [{ scheme: "vat", value: "FR 00 000 000 001" }];
    const { bytes } = writeEInvoice(format(), given);
    expect(new TextDecoder().decode(bytes)).toContain(
      "<cbc:CompanyID>FR00000000001</cbc:CompanyID>",
    );
  });

  it("takes the buyer's address for the delivery only when told so, or for the buyer's own GLN", () => {
    const given = bare();
    delete given.parties.shipTo;
    expect(completeInvoice(given, DATA).invoice.parties.shipTo).toBeUndefined();
    expect(
      completeInvoice(given, { ...DATA, deliveredToBuyer: true }).invoice.parties.shipTo,
    ).toEqual({ gln: BUYER.gln, name: BUYER.name, address: BUYER.address });
    given.parties.shipTo = { gln: BUYER.gln as string };
    expect(completeInvoice(given, DATA).invoice.parties.shipTo?.address).toEqual(BUYER.address);
  });

  it("does not take the buyer's address for a delivery party the format does not know", () => {
    const given = bare();
    given.parties.shipTo = { gln: "9520000000042" };
    expect(found(given, { ...DATA, deliveredToBuyer: true })).toEqual([
      ["MISSING_DELIVERY_ADDRESS", "parties.shipTo.address"],
    ]);
  });

  it("asks which of two customers an invoice is for, and writes the one it is told", () => {
    const given = bare();
    given.parties.buyer = { gln: "9520000000042" };
    given.parties.invoicee = { gln: "9520000000011" };
    expect(found(given)[0]).toEqual(["CUSTOMER_AMBIGUOUS", "parties.invoicee"]);
    const { invoice } = completeInvoice(given, { ...DATA, customer: "invoicee" });
    expect(invoice.parties.buyer).toEqual(BUYER);
    expect(invoice.parties).not.toHaveProperty("invoicee");
    expect(completeInvoice(given, { ...DATA, customer: "buyer" }).invoice.parties.buyer).toEqual({
      gln: "9520000000042",
    });
  });

  it("joins what the message says of a buyer and of an invoicee that are one company", () => {
    const given = bare();
    given.parties.invoicee = { gln: "9520000000011", name: "SAMPLE RETAIL HEAD OFFICE" };
    expect(completeInvoice(given, DATA).invoice.parties.buyer.name).toBe(
      "SAMPLE RETAIL HEAD OFFICE",
    );
  });

  it("adds the notes of the format after the invoice's own, once", () => {
    const given = bare();
    given.notes = ["Own note", "Terms"];
    const data = { ...DATA, notes: ["Terms", "More terms"] };
    expect(completeInvoice(given, data).invoice.notes).toEqual(["Own note", "Terms", "More terms"]);
  });

  it("gives no VAT number to an invoice that is not subject to VAT", () => {
    const given = bare();
    for (const line of given.lines) line.tax = { category: "notSubject" };
    given.taxSubtotals = [{ category: "notSubject", taxableAmount: "154.00", taxAmount: "0.00" }];
    const { invoice } = completeInvoice(given, DATA);
    expect(invoice.parties.supplier.identifiers?.map(({ scheme }) => scheme)).toEqual(["siren"]);
  });
});

describe("the requirements `france`", () => {
  it("lists every datum a bare invoice lacks, each with its code and its place", () => {
    expect(found(bare(), {})).toEqual([
      ["MISSING_NAME", "parties.supplier.name"],
      ["MISSING_COUNTRY", "parties.supplier.address.country"],
      ["MISSING_NAME", "parties.buyer.name"],
      ["MISSING_COUNTRY", "parties.buyer.address.country"],
      ["MISSING_VAT_ID", "parties.supplier.identifiers"],
      ["MISSING_SIREN", "parties.supplier.identifiers"],
      ["MISSING_ADDRESS", "parties.supplier.address"],
      ["MISSING_ADDRESS", "parties.buyer.address"],
      ["MISSING_OPERATION_CATEGORY", "operationCategory"],
      ["MISSING_DELIVERY_ADDRESS", "parties.shipTo.address"],
    ]);
  });

  it.each([
    [
      "the buyer's SIREN",
      { ...DATA, parties: [SUPPLIER, { ...BUYER, identifiers: [] }, DEPOT] },
      (i: Invoice) => i,
      ["MISSING_SIREN", "parties.buyer.identifiers"],
    ],
    [
      "a SIREN of nine digits",
      {
        ...DATA,
        parties: [
          SUPPLIER,
          { ...BUYER, identifiers: [{ scheme: "siren", value: "00000002" }] },
          DEPOT,
        ],
      },
      (i: Invoice) => i,
      ["INVALID_SIREN", "parties.buyer.identifiers"],
    ],
    [
      "what is invoiced",
      { parties: [SUPPLIER, BUYER, DEPOT] },
      (i: Invoice) => i,
      ["MISSING_OPERATION_CATEGORY", "operationCategory"],
    ],
    [
      "the option for the VAT on debits, for services",
      { ...DATA, operationCategory: "services" as const },
      (i: Invoice) => i,
      ["MISSING_VAT_ON_DEBITS", "vatOnDebits"],
    ],
    [
      "the name of an item",
      DATA,
      (i: Invoice) => {
        delete i.lines[1]?.product.description;
        return i;
      },
      ["MISSING_ITEM_NAME", "lines[1].product.description"],
    ],
    [
      "the invoice a credit note corrects",
      DATA,
      (i: Invoice) => ({ ...i, invoiceKind: "creditNote" as const }),
      ["MISSING_CORRECTED_INVOICE", "references"],
    ],
    [
      "the date of the invoice a credit note corrects, from September 2027",
      DATA,
      (i: Invoice) => ({
        ...i,
        invoiceKind: "creditNote" as const,
        references: [{ type: "invoice" as const, value: "INV-2030-0001" }],
      }),
      ["MISSING_CORRECTED_INVOICE", "references[0].date"],
    ],
  ])("asks for %s", (_label, data, change, problem) => {
    expect(found(change(bare()), data)).toEqual([problem]);
  });

  it("does not ask the date of the corrected invoice before September 2027", () => {
    const note: Invoice = {
      ...bare(),
      invoiceKind: "creditNote",
      issueDate: "2027-08-31",
      references: [{ type: "invoice", value: "INV-2027-0001" }],
    };
    expect(() => writeEInvoice(format(), note)).not.toThrow();
    expect(found({ ...note, issueDate: "2027-09-01" })).toEqual([
      ["MISSING_CORRECTED_INVOICE", "references[0].date"],
    ]);
  });

  it("asks a buyer outside France for no SIREN", () => {
    const abroad: Party = {
      gln: BUYER.gln as string,
      name: "SAMPLE RETAIL GMBH",
      address: {
        street: "1 FICTIVE STREET",
        postalCode: "00000",
        city: "SAMPLETOWN",
        country: "DE",
      },
    };
    const data = { ...DATA, parties: [SUPPLIER, abroad, DEPOT] };
    expect(() => writeEInvoice(format(data), bare())).not.toThrow();
  });

  it("asks an exempted operation for its reason, which the format may give", () => {
    const given = bare();
    for (const line of given.lines) line.tax = { category: "export" };
    given.adjustments = [];
    given.taxSubtotals = [{ category: "export", taxableAmount: "144.00", taxAmount: "0.00" }];
    given.totals = {
      netTotal: "144.00",
      taxTotal: "0.00",
      grossTotal: "144.00",
      payableAmount: "144.00",
    };
    expect(found(given)).toEqual([["MISSING_EXEMPTION_REASON", "taxSubtotals[0].exemptionReason"]]);
    const reason = "Fictitious provision 000";
    const { bytes } = writeEInvoice(
      format({ ...DATA, exemptionReasons: { export: reason } }),
      given,
    );
    expect(new TextDecoder().decode(bytes)).toContain(
      `<cbc:TaxExemptionReason>${reason}</cbc:TaxExemptionReason>`,
    );
  });

  it("writes the mentions of the article, and the business process the format gives", () => {
    const data: EInvoiceData = {
      ...DATA,
      operationCategory: "mixed",
      vatOnDebits: true,
      businessProcess: { mixed: "SAMPLE-PROCESS-1", goods: "SAMPLE-PROCESS-2" },
    };
    const ubl = new TextDecoder().decode(writeEInvoice(format(data), bare()).bytes);
    const cii = new TextDecoder().decode(
      writeEInvoice(format(data, { syntax: "cii" }), bare()).bytes,
    );
    expect(ubl).toContain("<cbc:ProfileID>SAMPLE-PROCESS-1</cbc:ProfileID>");
    expect(cii).toContain(
      "<ram:BusinessProcessSpecifiedDocumentContextParameter><ram:ID>SAMPLE-PROCESS-1</ram:ID>",
    );
    for (const xml of [ubl, cii]) {
      expect(xml).toMatch(/Livraisons de biens et prestations de services</);
      expect(xml).toMatch(/Option pour le paiement de la taxe d'après les débits</);
    }
  });

  it("says nothing of an option the seller did not take", () => {
    const data = { ...DATA, operationCategory: "services" as const, vatOnDebits: false };
    const { invoice } = writeEInvoice(format(data), bare());
    expect(invoice.notes).toEqual(["Prestations de services"]);
  });

  it("words a reverse charge as the article does", () => {
    const given = bare();
    for (const line of given.lines) line.tax = { category: "reverseCharge" };
    given.adjustments = [];
    given.taxSubtotals = [
      { category: "reverseCharge", taxableAmount: "144.00", taxAmount: "0.00" },
    ];
    given.totals = {
      netTotal: "144.00",
      taxTotal: "0.00",
      grossTotal: "144.00",
      payableAmount: "144.00",
    };
    const { invoice } = writeEInvoice(format(), given);
    expect(invoice.taxSubtotals[0].exemptionReason).toBe("Autoliquidation");
  });
});

describe("an e-invoice format", () => {
  const base = { formatVersion: 1, format: "einvoice", syntax: "cii" };

  it("asks for EN 16931 only, and adds nothing, unless it says more", () => {
    expect(loadEInvoiceFormat(base)).toEqual({
      format: "einvoice",
      syntax: "cii",
      requirements: "en16931",
      data: {},
    });
  });

  it.each([
    ["another syntax", { ...base, syntax: "pdf" }, /^\/syntax /],
    ["no syntax", { formatVersion: 1, format: "einvoice" }, /syntax/],
    ["a misspelled datum", { ...base, data: { sirens: [] } }, /^\/data .*\(sirens\)/],
    ["a party it says nothing of", { ...base, data: { parties: [{}] } }, /^\/data\/parties\/0 /],
    [
      "a party described twice",
      { ...base, data: { parties: [DEPOT, DEPOT] } },
      /^\/data\/parties\/1 has the GLN of an earlier party/,
    ],
  ])("is refused with %s", (_label, config, message) => {
    const error = refusal(() => loadEInvoiceFormat(config));
    expect(error).toBeInstanceOf(EInvoiceFormatError);
    expect(error.message).toMatch(message);
  });
});

describe("the cases checked against the official artefacts", () => {
  const cases = new URL("../cases/", import.meta.url);
  it.each(readdirSync(cases))("%s is written in both syntaxes", (name) => {
    const { format: config, document } = JSON.parse(readFileSync(new URL(name, cases), "utf8"));
    for (const syntax of ["ubl", "cii"]) {
      const { invoice, bytes } = writeEInvoice(loadEInvoiceFormat({ ...config, syntax }), document);
      const xml = new TextDecoder().decode(bytes);
      // The SIREN as the legal registration, and the SIRET next to the GLN for the seller.
      expect(xml).toContain('schemeID="0002">000000001<');
      expect(xml).toContain('schemeID="0002">000000002<');
      expect(invoice.parties.shipTo?.address?.country).toBe("FR");
      if (name === "france-goods-and-services.json") {
        expect(xml).toContain('schemeID="0009">00000000100001<');
        expect(xml).toContain('schemeID="0009">00000000200001<');
      }
    }
  });
});

describe("the files of a message", () => {
  it("are one per invoice, named without anything of the invoice", () => {
    expect(renderEInvoices(format(), [bare()]).map(({ name }) => name)).toEqual(["invoice.xml"]);
    expect(renderEInvoices(format(), [bare(), bare()]).map(({ name }) => name)).toEqual([
      "invoice-1.xml",
      "invoice-2.xml",
    ]);
  });

  it("are not written when one invoice cannot be, and the problems say which", () => {
    const wrong = bare();
    wrong.totals.taxTotal = "20.00";
    const error = refusal(() => renderEInvoices(format(), [bare(), wrong]));
    expect(error.problems.map(({ code, path }) => [code, path])).toEqual([
      ["TOTALS_MISMATCH", "documents[1].totals.taxTotal"],
      ["TOTALS_MISMATCH", "documents[1].totals.grossTotal"],
    ]);
  });

  it("refuses what is not a canonical invoice, and says where", () => {
    const { lines: _lines, ...headless } = bare();
    expect(refusal(() => renderEInvoices(format(), [headless])).problems).toMatchObject([
      { code: "NOT_AN_INVOICE", path: "the document" },
    ]);
    const invoice = bare() as unknown as { lines: { tax: unknown }[] };
    (invoice.lines[2] as { tax: unknown }).tax = { category: "luxury" };
    expect(refusal(() => renderEInvoices(format(), [invoice])).problems).toMatchObject([
      { code: "NOT_AN_INVOICE", path: "lines[2].tax.category" },
    ]);
  });
});
