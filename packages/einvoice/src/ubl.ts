import type { Adjustment, Party, Tax } from "@libredi/contracts/canonical/v1";
import { checkInvoice } from "./check.ts";
import {
  amount,
  CATEGORY,
  cents,
  dateOf,
  exemptionReason,
  type Invoice,
  idsOf,
  legalIdOf,
  number,
  rate,
  referencesOf,
  type Totals,
  unit,
  vatOf,
} from "./model.ts";
import { el, text } from "./xml.ts";

const NS = {
  invoice: "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2",
  creditNote: "urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2",
  cac: "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2",
  cbc: "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2",
};

/** The customization of EN 16931 itself, without a further profile (CIUS). */
export const EN16931 = "urn:cen.eu:en16931:2017";

const vatScheme = el("cac:TaxScheme", {}, text("cbc:ID", "VAT"));

/** What an invoice says besides the canonical document. */
export interface WriteOptions {
  /** The business process type (BT-23) the recipient asks for, written as it is. */
  readonly businessProcess?: string | undefined;
}

/** A party, with at most `ids` identifiers: the seller may have several, the buyer one. */
function party(p: Party, ids: number): string {
  const vat = vatOf(p);
  const legal = legalIdOf(p);
  return el(
    "cac:Party",
    {},
    idsOf(p)
      .slice(0, ids)
      .map(({ id, scheme }) =>
        el("cac:PartyIdentification", {}, text("cbc:ID", id, { schemeID: scheme })),
      ),
    p.address === undefined
      ? ""
      : el(
          "cac:PostalAddress",
          {},
          text("cbc:StreetName", p.address.street),
          text("cbc:CityName", p.address.city),
          text("cbc:PostalZone", p.address.postalCode),
          el("cac:Country", {}, text("cbc:IdentificationCode", p.address.country)),
        ),
    vat === undefined ? "" : el("cac:PartyTaxScheme", {}, text("cbc:CompanyID", vat), vatScheme),
    el(
      "cac:PartyLegalEntity",
      {},
      text("cbc:RegistrationName", p.name),
      legal === undefined ? "" : text("cbc:CompanyID", legal.id, { schemeID: legal.scheme }),
    ),
  );
}

/** A tax category; the exemption reason is written only where it is given (the tax subtotals). */
function taxCategory(tag: string, tax: Tax, reason?: string): string {
  return el(
    tag,
    {},
    text("cbc:ID", CATEGORY[tax.category]),
    text("cbc:Percent", rate(tax)),
    text("cbc:TaxExemptionReason", reason),
    vatScheme,
  );
}

function adjustment(a: Adjustment, currency: string, withTax: boolean): string {
  return el(
    "cac:AllowanceCharge",
    {},
    text("cbc:ChargeIndicator", a.kind === "charge" ? "true" : "false"),
    text("cbc:AllowanceChargeReason", a.reason ?? (a.kind === "charge" ? "Charge" : "Discount")),
    text("cbc:Amount", amount(cents(a.amount, "amount")), { currencyID: currency }),
    withTax && a.tax !== undefined ? taxCategory("cac:TaxCategory", a.tax) : "",
  );
}

/**
 * The invoice as UBL 2.1 (an `Invoice`, or a `CreditNote` for a credit note), in the syntax of
 * EN 16931. Checks the invoice first ({@link checkInvoice}). The XML is on one line, UTF-8.
 */
export function toUbl(invoice: Invoice, options: WriteOptions = {}): string {
  return writeUbl(invoice, checkInvoice(invoice), options);
}

/** The same, for an invoice that was checked, with its totals. */
export function writeUbl(invoice: Invoice, totals: Totals, options: WriteOptions): string {
  const credit = invoice.invoiceKind === "creditNote";
  const root = credit ? "CreditNote" : "Invoice";
  const currency = invoice.currency;
  const money = (tag: string, value: bigint) => text(tag, amount(value), { currencyID: currency });
  const { order, corrected, despatchAdvice: despatch, contract, others } = referencesOf(invoice);
  const { supplier, buyer, shipTo } = invoice.parties;
  const dueDate = invoice.payment?.dueDate;
  const iban = invoice.payment?.iban;
  const accounting = invoice.accountingTax;

  const lines = invoice.lines.map((line, i) =>
    el(
      credit ? "cac:CreditNoteLine" : "cac:InvoiceLine",
      {},
      text("cbc:ID", String(line.lineNumber)),
      (line.notes ?? []).map((note) => text("cbc:Note", note)),
      text(credit ? "cbc:CreditedQuantity" : "cbc:InvoicedQuantity", number(line.quantity.value), {
        unitCode: unit(line.quantity.unit),
      }),
      money("cbc:LineExtensionAmount", cents(line.lineAmount, `lines[${i}].lineAmount`)),
      (line.adjustments ?? []).map((a) => adjustment(a, currency, false)),
      el(
        "cac:Item",
        {},
        text(
          "cbc:Name",
          line.product.description ??
            line.product.supplierItemId ??
            line.product.buyerItemId ??
            line.product.gtin,
        ),
        line.product.buyerItemId === undefined
          ? ""
          : el("cac:BuyersItemIdentification", {}, text("cbc:ID", line.product.buyerItemId)),
        line.product.supplierItemId === undefined
          ? ""
          : el("cac:SellersItemIdentification", {}, text("cbc:ID", line.product.supplierItemId)),
        line.product.gtin === undefined
          ? ""
          : el(
              "cac:StandardItemIdentification",
              {},
              text("cbc:ID", line.product.gtin, { schemeID: "0160" }),
            ),
        taxCategory("cac:ClassifiedTaxCategory", line.tax),
      ),
      el(
        "cac:Price",
        {},
        text("cbc:PriceAmount", number(line.unitPrice.amount), { currencyID: currency }),
        line.unitPrice.basisQuantity === undefined
          ? ""
          : text("cbc:BaseQuantity", number(line.unitPrice.basisQuantity), {
              unitCode: unit(line.quantity.unit),
            }),
      ),
    ),
  );

  const body = [
    text("cbc:CustomizationID", EN16931),
    text("cbc:ProfileID", options.businessProcess),
    text("cbc:ID", invoice.documentNumber),
    text("cbc:IssueDate", dateOf(invoice.issueDate)),
    credit ? "" : text("cbc:DueDate", dueDate),
    text(credit ? "cbc:CreditNoteTypeCode" : "cbc:InvoiceTypeCode", credit ? "381" : "380"),
    (invoice.notes ?? []).map((note) => text("cbc:Note", note)),
    text("cbc:DocumentCurrencyCode", currency),
    text("cbc:TaxCurrencyCode", invoice.accountingTax?.currency),
    order === undefined ? "" : el("cac:OrderReference", {}, text("cbc:ID", order.value)),
    corrected.map((r) =>
      el(
        "cac:BillingReference",
        {},
        el(
          "cac:InvoiceDocumentReference",
          {},
          text("cbc:ID", r.value),
          text("cbc:IssueDate", r.date),
        ),
      ),
    ),
    despatch === undefined
      ? ""
      : el("cac:DespatchDocumentReference", {}, text("cbc:ID", despatch.value)),
    contract === undefined
      ? ""
      : el("cac:ContractDocumentReference", {}, text("cbc:ID", contract.value)),
    others.map(({ id, description }) =>
      el(
        "cac:AdditionalDocumentReference",
        {},
        text("cbc:ID", id),
        text("cbc:DocumentDescription", description),
      ),
    ),
    el("cac:AccountingSupplierParty", {}, party(supplier, 2)),
    el("cac:AccountingCustomerParty", {}, party(buyer, 1)),
    invoice.deliveryDate === undefined && shipTo === undefined
      ? ""
      : el(
          "cac:Delivery",
          {},
          text("cbc:ActualDeliveryDate", invoice.deliveryDate),
          el(
            "cac:DeliveryLocation",
            {},
            (shipTo === undefined ? [] : idsOf(shipTo, false))
              .slice(0, 1)
              .map(({ id, scheme }) => text("cbc:ID", id, { schemeID: scheme })),
            shipTo?.address === undefined
              ? ""
              : el(
                  "cac:Address",
                  {},
                  text("cbc:StreetName", shipTo.address.street),
                  text("cbc:CityName", shipTo.address.city),
                  text("cbc:PostalZone", shipTo.address.postalCode),
                  el("cac:Country", {}, text("cbc:IdentificationCode", shipTo.address.country)),
                ),
          ),
          shipTo?.name === undefined
            ? ""
            : el("cac:DeliveryParty", {}, el("cac:PartyName", {}, text("cbc:Name", shipTo.name))),
        ),
    iban === undefined && !(credit && dueDate !== undefined)
      ? ""
      : el(
          "cac:PaymentMeans",
          {},
          // 58: SEPA credit transfer when there is an IBAN; 1: not defined otherwise.
          text("cbc:PaymentMeansCode", iban === undefined ? "1" : "58"),
          credit ? text("cbc:PaymentDueDate", dueDate) : "",
          iban === undefined ? "" : el("cac:PayeeFinancialAccount", {}, text("cbc:ID", iban)),
        ),
    invoice.payment?.terms === undefined
      ? ""
      : el("cac:PaymentTerms", {}, text("cbc:Note", invoice.payment.terms)),
    (invoice.adjustments ?? []).map((a) => adjustment(a, currency, true)),
    el(
      "cac:TaxTotal",
      {},
      money("cbc:TaxAmount", totals.tax),
      invoice.taxSubtotals.map((subtotal, i) =>
        el(
          "cac:TaxSubtotal",
          {},
          money(
            "cbc:TaxableAmount",
            cents(subtotal.taxableAmount, `taxSubtotals[${i}].taxableAmount`),
          ),
          money("cbc:TaxAmount", cents(subtotal.taxAmount, `taxSubtotals[${i}].taxAmount`)),
          taxCategory(
            "cac:TaxCategory",
            subtotal.rate === undefined
              ? { category: subtotal.category }
              : { category: subtotal.category, rate: subtotal.rate },
            exemptionReason(subtotal.category, subtotal.exemptionReason),
          ),
        ),
      ),
    ),
    // The tax in the currency it is accounted for is a total of its own, without subtotals.
    accounting === undefined
      ? ""
      : el(
          "cac:TaxTotal",
          {},
          text("cbc:TaxAmount", amount(cents(accounting.taxTotal, "accountingTax.taxTotal")), {
            currencyID: accounting.currency,
          }),
        ),
    el(
      "cac:LegalMonetaryTotal",
      {},
      money("cbc:LineExtensionAmount", totals.lines),
      money("cbc:TaxExclusiveAmount", totals.net),
      money("cbc:TaxInclusiveAmount", totals.gross),
      totals.allowances === 0n && !(invoice.adjustments ?? []).some((a) => a.kind === "allowance")
        ? ""
        : money("cbc:AllowanceTotalAmount", totals.allowances),
      totals.charges === 0n && !(invoice.adjustments ?? []).some((a) => a.kind === "charge")
        ? ""
        : money("cbc:ChargeTotalAmount", totals.charges),
      invoice.totals.prepaidAmount === undefined ? "" : money("cbc:PrepaidAmount", totals.prepaid),
      invoice.totals.roundingAmount === undefined
        ? ""
        : money("cbc:PayableRoundingAmount", totals.rounding),
      money("cbc:PayableAmount", totals.payable),
    ),
    lines,
  ];
  const xml = el(
    root,
    { xmlns: credit ? NS.creditNote : NS.invoice, "xmlns:cac": NS.cac, "xmlns:cbc": NS.cbc },
    ...body,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n${xml}\n`;
}
