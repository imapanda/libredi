import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CANONICAL_DOCUMENTS,
  type CanonicalDocumentType,
  canonicalAjv,
  loadCanonicalExample,
  loadCanonicalSchema,
} from "./canonical.ts";
import { edit as editDocument } from "./edit.ts";

const ajv = canonicalAjv();
const validators = Object.fromEntries(
  CANONICAL_DOCUMENTS.map(({ type, file }) => [type, ajv.getSchema(loadCanonicalSchema(file).$id)]),
);
const examples = Object.fromEntries(
  CANONICAL_DOCUMENTS.map(({ type, file }) => [type, loadCanonicalExample(file)]),
);

function validate(type: string, document: unknown): boolean {
  const validator = validators[type];
  if (!validator) throw new Error(`no schema for ${type}`);
  return validator(document) as boolean;
}

function edit(type: string, path: string, value?: unknown): unknown {
  return editDocument(examples[type], path, value);
}

/**
 * What the variants every document shares need to know of each: the properties it cannot do
 * without, besides its type, its number, its date and its parties; one of its parties; and its
 * first line.
 */
const SHAPES: Record<CanonicalDocumentType, { required: string[]; party: string; line: string }> = {
  order: trade("lines"),
  orderResponse: trade("lines"),
  despatchAdvice: trade("lines"),
  invoice: trade("lines"),
  receivingAdvice: trade("lines"),
  orderChange: trade("references"), // a change of the delivery date alone has no line
  priceCatalogue: {
    required: ["catalogueKind", "currency", "parties.supplier", "lines"],
    party: "parties.supplier",
    line: "lines.0",
  },
  inventoryReport: report("stockDate", "lines.0.quantities"),
  salesReport: report("periodStart", "periodEnd", "lines.0.soldQuantity"),
  remittanceAdvice: {
    required: [
      "currency",
      "parties.payer",
      "parties.payee",
      "payment",
      "payment.date",
      "payment.amount",
      "lines",
      "lines.0.document",
      "lines.0.document.number",
      "lines.0.paidAmount",
    ],
    party: "parties.payer",
    line: "lines.0",
  },
  partyInformation: {
    required: ["listKind", "parties.sender", "parties.recipient", "lines", "lines.0.role"],
    party: "lines.0.party",
    line: "lines.0",
  },
  transportInstruction: {
    required: [
      "parties.consignor",
      "parties.carrier",
      "parties.consignee",
      "lines",
      "lines.0.packageCount",
      "lines.0.packageType",
    ],
    party: "parties.consignor",
    line: "lines.0",
  },
};

/** The documents whose lines are about products, which the others are not. */
const WITH_PRODUCTS = CANONICAL_DOCUMENTS.filter(
  ({ type }) =>
    type !== "remittanceAdvice" && type !== "partyInformation" && type !== "transportInstruction",
);

function trade(...required: string[]) {
  return {
    required: ["parties.buyer", "parties.supplier", ...required],
    party: "parties.buyer",
    line: "lines.0",
  };
}

function report(...required: string[]) {
  return {
    required: ["parties.reporter", "parties.recipient", "lines", ...required],
    party: "parties.reporter",
    line: "lines.0",
  };
}

describe("canonical documents, version 1", () => {
  it.each(CANONICAL_DOCUMENTS)("$file: the schema is valid and strict", ({ file }) => {
    expect(ajv.getSchema(loadCanonicalSchema(file).$id)).toBeTypeOf("function");
  });

  it.each(CANONICAL_DOCUMENTS)("$file: the example is valid", ({ type }) => {
    const validator = validators[type];
    expect(validator?.(examples[type]), JSON.stringify(validator?.errors)).toBe(true);
  });

  it.each(CANONICAL_DOCUMENTS)("$file: the example declares its type and version", ({ type }) => {
    expect(examples[type]).toMatchObject({ documentType: type, schemaVersion: 1 });
  });

  describe.each(CANONICAL_DOCUMENTS)("$file: broken variants", ({ type }) => {
    const { required, party, line } = SHAPES[type];

    it.each([
      "documentType",
      "schemaVersion",
      "documentNumber",
      "issueDate",
      "parties",
      ...required,
      `${line}.lineNumber`,
    ])("rejects a document without %s", (path) => {
      expect(validate(type, edit(type, path))).toBe(false);
    });

    it.each([
      ["another schema version", "schemaVersion", 2],
      ["another document type", "documentType", "creditNote"],
      ["an unknown property", "reference", "PO-1"],
      ["no line", line.split(".")[0] as string, []],
      ["a line number of 0", `${line}.lineNumber`, 0],
      ["an unknown property in a line", `${line}.colour`, "red"],
      ["an empty party", party, {}],
      ["a GLN of 12 digits", `${party}.gln`, "952000000001"],
      ["a GLN given as a number", `${party}.gln`, 9520000000011],
      ["an invalid calendar date", "issueDate", "2030-13-01"],
      ["a date-time without offset", "issueDate", "2030-10-15T09:00:00"],
      ["a country in three letters", `${party}.address`, { country: "FRA" }],
      ["an unknown property in an address", `${party}.address`, { country: "FR", region: "X" }],
      ["an unknown reference type", "references", [{ type: "waybill", value: "W-1" }]],
      ["a reference without value", "references", [{ type: "order" }]],
    ])("rejects %s", (_label, path, value) => {
      expect(validate(type, edit(type, path, value))).toBe(false);
    });
  });

  describe.each(WITH_PRODUCTS)("$file: products", ({ type }) => {
    it("rejects a line without its product", () => {
      expect(validate(type, edit(type, "lines.0.product"))).toBe(false);
    });
    it("rejects a GTIN with letters", () => {
      expect(validate(type, edit(type, "lines.0.product.gtin", "95200000100AB"))).toBe(false);
    });
  });

  describe("decimals", () => {
    const withQuantity = (value: unknown) => edit("order", "lines.0.quantity.value", value);

    it.each(["0", "12", "-3", "2.50", "0.001"])("accepts %s", (value) => {
      expect(validate("order", withQuantity(value))).toBe(true);
    });

    it.each([12, 2.5, "1,5", "1e3", "+1", "01", ".5", "5.", "", " 1", "NaN"])(
      "rejects %j",
      (value) => {
        expect(validate("order", withQuantity(value))).toBe(false);
      },
    );

    it("accepts every decimal written with digits and a point", () => {
      const decimal = fc
        .tuple(fc.boolean(), fc.nat(1_000_000), fc.option(fc.stringMatching(/^[0-9]{1,6}$/)))
        .map(
          ([negative, whole, fraction]) =>
            `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`,
        );
      fc.assert(fc.property(decimal, (value) => validate("order", withQuantity(value))));
    });
  });

  describe.each(["order", "orderResponse", "despatchAdvice", "receivingAdvice"])(
    "%s function",
    (type) => {
      it.each(["original", "replacement", "cancellation"])("accepts %s", (value) => {
        expect(validate(type, edit(type, "documentFunction", value))).toBe(true);
      });
      it("rejects an unknown function", () => {
        expect(validate(type, edit(type, "documentFunction", "copy"))).toBe(false);
      });
    },
  );

  describe("order", () => {
    it("rejects a line without quantity", () => {
      expect(validate("order", edit("order", "lines.0.quantity"))).toBe(false);
    });
    it("accepts a date-time with an offset as issue date", () => {
      expect(validate("order", edit("order", "issueDate", "2030-10-15T09:00:00+02:00"))).toBe(true);
    });
    it("accepts a product known by its description only", () => {
      expect(validate("order", edit("order", "lines.0.product", { description: "X" }))).toBe(true);
    });
    it("rejects a product without any identification", () => {
      expect(validate("order", edit("order", "lines.0.product", {}))).toBe(false);
    });
  });

  describe("order response", () => {
    it.each([
      ["a response status", "responseStatus"],
      ["a line status", "lines.0.status"],
    ])("rejects a response without %s", (_label, path) => {
      expect(validate("orderResponse", edit("orderResponse", path))).toBe(false);
    });
    it("rejects an unknown line status", () => {
      expect(validate("orderResponse", edit("orderResponse", "lines.0.status", "partial"))).toBe(
        false,
      );
    });
  });

  describe("despatch advice", () => {
    const packages = (value: unknown) => edit("despatchAdvice", "packages", value);

    it("accepts packages nested three levels deep", () => {
      const leaf = { type: "carton", sscc: "395200000000000012" };
      const nested = [{ type: "pallet", packages: [{ type: "pallet", packages: [leaf] }] }];
      expect(validate("despatchAdvice", packages(nested))).toBe(true);
    });
    it.each([
      ["an SSCC of 17 digits", [{ sscc: "39520000000000001" }]],
      ["an unknown package type", [{ type: "box" }]],
      ["a package without any property", [{}]],
      ["content without quantity", [{ contents: [{ lineNumber: 1 }] }]],
      ["a nested package that is invalid", [{ packages: [{ sscc: "1" }] }]],
    ])("rejects %s", (_label, value) => {
      expect(validate("despatchAdvice", packages(value))).toBe(false);
    });
  });

  describe("receiving advice", () => {
    const line = (path: string, value?: unknown) =>
      validate("receivingAdvice", edit("receivingAdvice", `lines.0.${path}`, value));

    it.each(["receivedQuantity", "acceptedQuantity", "despatchedQuantity"])(
      "rejects a negative %s: what was counted is never below zero",
      (path) => {
        expect(line(`${path}.value`, "-1")).toBe(false);
      },
    );
    it("rejects a negative discrepancy: its reason says which way it goes", () => {
      expect(line("discrepancies.0.quantity.value", "-6")).toBe(false);
    });
    it("asks how much is accepted of a line whose goods may not be, and of no other", () => {
      for (const reason of ["damaged", "expired", "wrongProduct", "missing", "late"]) {
        const document = edit("receivingAdvice", "lines.0.discrepancies", [{ reason }]);
        const unsaid = editDocument(document, "lines.0.acceptedQuantity");
        expect(validate("receivingAdvice", unsaid), reason).toBe(
          reason === "missing" || reason === "late",
        );
      }
    });
    it("accepts a line of which nothing arrived", () => {
      expect(line("receivedQuantity.value", "0")).toBe(true);
    });
    it.each([
      ["a line without the quantity received", "receivedQuantity", undefined],
      ["an unknown reason", "discrepancies", [{ reason: "broken" }]],
      ["a discrepancy without a reason", "discrepancies", [{ quantity: { value: "6" } }]],
      ["an SSCC of 17 digits", "sscc", ["39520000000000001"]],
      ["an SSCC outside a list", "sscc", "395200000000000012"],
    ])("rejects %s", (_label, path, value) => {
      expect(line(path, value)).toBe(false);
    });
  });

  describe("order change", () => {
    const change = (path: string, value?: unknown) =>
      validate("orderChange", edit("orderChange", path, value));

    it("accepts a cancellation of the whole order, without lines", () => {
      const cancelled = editDocument(edit("orderChange", "lines"), "changeKind", "cancellation");
      expect(validate("orderChange", cancelled)).toBe(true);
    });
    it("accepts a replacement: every line with its quantity, and no action", () => {
      const line = { product: { gtin: "9520000010010" }, quantity: { value: "18", unit: "PCE" } };
      const whole = { ...(edit("orderChange", "changeKind", "replacement") as object) };
      expect(validate("orderChange", { ...whole, lines: [{ lineNumber: 1, ...line }] })).toBe(true);
      const { quantity: _, ...unquantified } = line;
      expect(
        validate("orderChange", { ...whole, lines: [{ lineNumber: 1, ...unquantified }] }),
      ).toBe(false);
      expect(validate("orderChange", { ...whole, lines: [] })).toBe(false);
      expect(validate("orderChange", editDocument(whole, "lines"))).toBe(false);
    });
    it("accepts a cancelled line without a quantity", () => {
      expect(
        change("lines.1", {
          lineNumber: 3,
          action: "cancelled",
          product: { gtin: "9520000010034" },
        }),
      ).toBe(true);
    });
    it.each([
      ["a change without its kind", "changeKind", undefined],
      ["an unknown kind", "changeKind", "amendment"],
      ["a cancellation that has lines", "changeKind", "cancellation"],
      ["a replacement whose lines have an action", "changeKind", "replacement"],
      ["a change that does not name the order", "references", [{ type: "contract", value: "C-1" }]],
      ["a change without any reference", "references", []],
      ["a line without its action", "lines.0.action", undefined],
      ["an unknown action", "lines.0.action", "deleted"],
      ["an added line without a quantity", "lines.2.quantity", undefined],
    ])("rejects %s", (_label, path, value) => {
      expect(change(path, value)).toBe(false);
    });
  });

  describe("price catalogue", () => {
    it("accepts a catalogue for every buyer", () => {
      expect(validate("priceCatalogue", edit("priceCatalogue", "parties.buyer"))).toBe(true);
    });
    it.each([
      ["an unknown kind of catalogue", "catalogueKind", "partial"],
      ["an action in a full catalogue", "lines.0.action", "added"],
      ["an unknown kind of price", "lines.0.prices.0.kind", "average"],
      ["a price without its amount", "lines.0.prices.0.amount", undefined],
      ["a negative price", "lines.0.prices.0.amount", "-1.00"],
      ["a negative minimum quantity", "lines.0.ordering.minimumQuantity.value", "-12"],
      ["ordering conditions that say nothing", "lines.0.ordering", {}],
    ])("rejects %s", (_label, path, value) => {
      expect(validate("priceCatalogue", edit("priceCatalogue", path, value))).toBe(false);
    });
    it("asks for a known action of each line in a catalogue of changes", () => {
      const changes = edit("priceCatalogue", "catalogueKind", "changes") as { lines: object[] };
      expect(validate("priceCatalogue", changes)).toBe(false);
      const withAction = (action: string) => ({
        ...changes,
        lines: changes.lines.map((line) => ({ ...line, action })),
      });
      expect(validate("priceCatalogue", withAction("withdrawn"))).toBe(true);
      expect(validate("priceCatalogue", withAction("cancelled"))).toBe(false);
    });
  });

  describe("inventory report", () => {
    it("accepts a stock below zero, as some systems count it", () => {
      const path = "lines.0.quantities.0.quantity.value";
      expect(validate("inventoryReport", edit("inventoryReport", path, "-3"))).toBe(true);
    });
    it.each([
      ["a product without a quantity", "lines.0.quantities", []],
      ["an unknown state of the stock", "lines.0.quantities.0.kind", "lost"],
      ["a quantity without its state", "lines.0.quantities.0.kind", undefined],
    ])("rejects %s", (_label, path, value) => {
      expect(validate("inventoryReport", edit("inventoryReport", path, value))).toBe(false);
    });
  });

  describe("sales report", () => {
    it("accepts a correction of sales reported before", () => {
      const document = edit("salesReport", "lines.0.soldQuantity.value", "-2");
      expect(validate("salesReport", document)).toBe(true);
    });
    it("asks for the currency as soon as a line has a price or an amount", () => {
      const without = edit("salesReport", "currency") as { lines: object[] };
      expect(validate("salesReport", without)).toBe(false);
      const lines = without.lines.map((line) => ({
        ...line,
        retailPrice: undefined,
        salesAmount: undefined,
      }));
      // Through JSON, so that what is undefined is not there at all.
      const quantitiesOnly = JSON.parse(JSON.stringify({ ...without, lines }));
      expect(validate("salesReport", quantitiesOnly)).toBe(true);
    });
    it.each([
      ["a negative return", "lines.0.returnedQuantity.value", "-1"],
      ["a negative price", "lines.0.retailPrice", "-1.89"],
      ["an amount given as a number", "lines.0.salesAmount", 88.83],
      ["a period that is not a date", "periodEnd", "2030-W44"],
    ])("rejects %s", (_label, path, value) => {
      expect(validate("salesReport", edit("salesReport", path, value))).toBe(false);
    });
  });

  describe("remittance advice", () => {
    it.each([
      [
        "a negative amount paid, for its kind says which way it goes",
        "lines.1.paidAmount",
        "-14.40",
      ],
      ["a negative total", "payment.amount", "-1.00"],
      ["an unknown kind of document", "lines.0.document.kind", "order"],
      ["an unknown reason of a deduction", "lines.0.deductions.0.reason", "why not"],
      ["a deduction without its amount", "lines.0.deductions.0.amount", undefined],
      ["an unknown method", "payment.method", "cash"],
      ["an IBAN in lower case", "payment.payeeIban", "fr0000000000000000000000000"],
    ])("rejects %s", (_label, path, value) => {
      expect(validate("remittanceAdvice", edit("remittanceAdvice", path, value))).toBe(false);
    });
  });

  describe("transport instruction", () => {
    it("names the third party that pays the carrier", () => {
      const third = edit("transportInstruction", "chargesPaidBy", "thirdParty") as {
        parties: object;
      };
      expect(validate("transportInstruction", third)).toBe(false);
      const parties = { ...third.parties, freightPayer: { gln: "9520000000042" } };
      expect(validate("transportInstruction", { ...third, parties })).toBe(true);
      const consignor = { ...third, parties, chargesPaidBy: "consignor" };
      expect(validate("transportInstruction", consignor)).toBe(false);
    });
    it.each([
      ["no package", "lines.0.packageCount", 0],
      ["half a package", "lines.0.packageCount", 1.5],
      ["an unknown type of package", "lines.0.packageType", "drum"],
      ["a negative weight", "lines.0.grossWeight.value", "-412.5"],
      ["an SSCC of 17 digits", "lines.0.sscc.0", "39520000000000001"],
      ["an unknown service", "serviceLevel", "overnight"],
      ["a contact that says nothing", "deliveryContact", {}],
      ["totals that say nothing", "totals", {}],
    ])("rejects %s", (_label, path, value) => {
      expect(validate("transportInstruction", edit("transportInstruction", path, value))).toBe(
        false,
      );
    });
  });

  describe("party information", () => {
    it("asks for the action of each line in a list of changes, and only there", () => {
      const changes = edit("partyInformation", "listKind", "changes") as { lines: object[] };
      expect(validate("partyInformation", changes)).toBe(false);
      const unknown = changes.lines.map((line) => ({ ...line, action: "deleted" }));
      expect(validate("partyInformation", { ...changes, lines: unknown })).toBe(false);
      const lines = changes.lines.map((line) => ({ ...line, action: "changed" }));
      expect(validate("partyInformation", { ...changes, lines })).toBe(true);
      expect(validate("partyInformation", { ...changes, lines, listKind: "full" })).toBe(false);
    });
    it.each([
      ["a line without its party", "lines.0.party", undefined],
      ["an unknown role", "lines.0.role", "notify"],
      ["an unknown purpose of a contact", "lines.0.contacts.0.purpose", "sales"],
      ["a contact that says nothing", "lines.0.contacts.0", {}],
      ["a parent that is not a GLN", "lines.1.parentGln", "RETAIL"],
    ])("rejects %s", (_label, path, value) => {
      expect(validate("partyInformation", edit("partyInformation", path, value))).toBe(false);
    });
  });

  describe("invoice", () => {
    it.each([
      "invoiceKind",
      "currency",
      "taxSubtotals",
      "totals",
      "totals.payableAmount",
      "lines.0.lineAmount",
      "lines.0.tax",
    ])("rejects an invoice without %s", (path) => {
      expect(validate("invoice", edit("invoice", path))).toBe(false);
    });

    it.each([
      ["an unknown invoice kind", "invoiceKind", "proforma"],
      ["an unknown tax category", "lines.0.tax.category", "reduced"],
      ["an unknown adjustment kind", "adjustments.0.kind", "tip"],
      ["a total given as a number", "totals.taxTotal", 20.36],
      ["a negative discount or charge", "adjustments.0.amount", "-10.00"],
      ["a negative unit price", "lines.0.unitPrice.amount", "-1.00"],
      ["a negative tax rate", "lines.0.tax.rate", "-5"],
      ["an IBAN in lower case", "payment.iban", "fr0000000000000000000000000"],
    ])("rejects %s", (_label, path, value) => {
      expect(validate("invoice", edit("invoice", path, value))).toBe(false);
    });

    it.each(["intraCommunity", "export", "reverseCharge"])(
      "accepts the tax category %s",
      (category) => {
        expect(validate("invoice", edit("invoice", "lines.0.tax.category", category))).toBe(true);
      },
    );

    it("accepts a credit note", () => {
      expect(validate("invoice", edit("invoice", "invoiceKind", "creditNote"))).toBe(true);
    });
  });
});

describe("the examples cover the sample corpus", () => {
  const corpusDir = fileURLToPath(new URL("../../../samples/edifact/valid/", import.meta.url));
  // Every party, product and package identifier of the sample is in the example, and the other way round.
  const identifiers = (text: string) => new Set(text.match(/\d{13,18}/g));

  it.each([
    ["order", "orders-d96a-s3-unoa-multi-line"],
    ["orderResponse", "ordrsp-d01b-s4-unoc-changes"],
    ["despatchAdvice", "desadv-d01b-s4-unow-packaging-levels"],
  ])("%s mirrors %s", (type, sample) => {
    const edi = readFileSync(`${corpusDir}${sample}.edi`, "utf8");
    expect(identifiers(JSON.stringify(examples[type]))).toEqual(identifiers(edi));
  });
});
