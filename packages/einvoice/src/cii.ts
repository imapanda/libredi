import type { Adjustment, Party, Tax } from "@libredi/contracts/canonical/v1";
import { checkCii, checkInvoice } from "./check.ts";
import {
  amount,
  CATEGORY,
  cents,
  dateOf,
  EInvoiceError,
  exemptionReason,
  type Invoice,
  idsOf,
  legalIdOf,
  number,
  rate,
  referencesOf,
  unit,
  vatOf,
} from "./model.ts";
import { EN16931, type WriteOptions } from "./ubl.ts";
import { el, text } from "./xml.ts";

const NS = {
  rsm: "urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100",
  ram: "urn:un:unece:uncefact:data:standard:ReusableAggregateBusinessInformationEntity:100",
  udt: "urn:un:unece:uncefact:data:standard:UnqualifiedDataType:100",
  qdt: "urn:un:unece:uncefact:data:standard:QualifiedDataType:100",
};

/** A date as CII writes it: format 102, YYYYMMDD. */
const date = (tag: string, value: string | undefined) =>
  value === undefined
    ? ""
    : el(tag, {}, text("udt:DateTimeString", dateOf(value).replaceAll("-", ""), { format: "102" }));

/**
 * A party, with at most `ids` identifiers: the seller may have several, the others one. The delivery
 * place has no legal registration nor VAT number (`registered` false).
 */
function tradeParty(tag: string, p: Party | undefined, ids: number, registered = true): string {
  if (p === undefined) return "";
  const vat = registered ? vatOf(p) : undefined;
  const legal = registered ? legalIdOf(p) : undefined;
  return el(
    tag,
    {},
    idsOf(p, registered)
      .slice(0, ids)
      .map(({ id, scheme }) => text("ram:GlobalID", id, { schemeID: scheme })),
    text("ram:Name", p.name),
    legal === undefined
      ? ""
      : el(
          "ram:SpecifiedLegalOrganization",
          {},
          text("ram:ID", legal.id, { schemeID: legal.scheme }),
        ),
    p.address === undefined
      ? ""
      : el(
          "ram:PostalTradeAddress",
          {},
          text("ram:PostcodeCode", p.address.postalCode),
          text("ram:LineOne", p.address.street),
          text("ram:CityName", p.address.city),
          text("ram:CountryID", p.address.country),
        ),
    vat === undefined
      ? ""
      : el("ram:SpecifiedTaxRegistration", {}, text("ram:ID", vat, { schemeID: "VA" })),
  );
}

function tradeTax(
  tax: Tax,
  extra: { calculated?: string; basis?: string; reason?: string } = {},
): string {
  return el(
    "ram:ApplicableTradeTax",
    {},
    text("ram:CalculatedAmount", extra.calculated),
    text("ram:TypeCode", "VAT"),
    text("ram:ExemptionReason", extra.reason),
    text("ram:BasisAmount", extra.basis),
    text("ram:CategoryCode", CATEGORY[tax.category]),
    text("ram:RateApplicablePercent", rate(tax)),
  );
}

function allowanceCharge(a: Adjustment, withTax: boolean): string {
  return el(
    "ram:SpecifiedTradeAllowanceCharge",
    {},
    el("ram:ChargeIndicator", {}, text("udt:Indicator", a.kind === "charge" ? "true" : "false")),
    text("ram:ActualAmount", amount(cents(a.amount, "amount"))),
    text("ram:Reason", a.reason ?? (a.kind === "charge" ? "Charge" : "Discount")),
    withTax && a.tax !== undefined
      ? el(
          "ram:CategoryTradeTax",
          {},
          text("ram:TypeCode", "VAT"),
          text("ram:CategoryCode", CATEGORY[a.tax.category]),
          text("ram:RateApplicablePercent", rate(a.tax)),
        )
      : "",
  );
}

/**
 * The invoice as UN/CEFACT Cross Industry Invoice (D16B), following EN 16931: the syntax of
 * Factur-X and ZUGFeRD (without the PDF). Checks the invoice first ({@link checkInvoice}).
 */
export function toCii(invoice: Invoice, options: WriteOptions = {}): string {
  const totals = checkInvoice(invoice);
  const [problem] = checkCii(invoice);
  if (problem !== undefined) throw new EInvoiceError([problem]);
  const credit = invoice.invoiceKind === "creditNote";
  const currency = invoice.currency;
  const { order, corrected, despatchAdvice: despatch, contract, others } = referencesOf(invoice);
  const { supplier, buyer, shipTo } = invoice.parties;
  const adjustments = invoice.adjustments ?? [];
  const accounting = invoice.accountingTax;

  const lines = invoice.lines.map((line, i) =>
    el(
      "ram:IncludedSupplyChainTradeLineItem",
      {},
      el(
        "ram:AssociatedDocumentLineDocument",
        {},
        text("ram:LineID", String(line.lineNumber)),
        (line.notes ?? []).map((note) => el("ram:IncludedNote", {}, text("ram:Content", note))),
      ),
      el(
        "ram:SpecifiedTradeProduct",
        {},
        line.product.gtin === undefined
          ? ""
          : text("ram:GlobalID", line.product.gtin, { schemeID: "0160" }),
        text("ram:SellerAssignedID", line.product.supplierItemId),
        text("ram:BuyerAssignedID", line.product.buyerItemId),
        text(
          "ram:Name",
          line.product.description ??
            line.product.supplierItemId ??
            line.product.buyerItemId ??
            line.product.gtin,
        ),
      ),
      el(
        "ram:SpecifiedLineTradeAgreement",
        {},
        el(
          "ram:NetPriceProductTradePrice",
          {},
          text("ram:ChargeAmount", number(line.unitPrice.amount)),
          line.unitPrice.basisQuantity === undefined
            ? ""
            : text("ram:BasisQuantity", number(line.unitPrice.basisQuantity), {
                unitCode: unit(line.quantity.unit),
              }),
        ),
      ),
      el(
        "ram:SpecifiedLineTradeDelivery",
        {},
        text("ram:BilledQuantity", number(line.quantity.value), {
          unitCode: unit(line.quantity.unit),
        }),
      ),
      el(
        "ram:SpecifiedLineTradeSettlement",
        {},
        tradeTax(line.tax),
        (line.adjustments ?? []).map((a) => allowanceCharge(a, false)),
        el(
          "ram:SpecifiedTradeSettlementLineMonetarySummation",
          {},
          text("ram:LineTotalAmount", amount(cents(line.lineAmount, `lines[${i}].lineAmount`))),
        ),
      ),
    ),
  );

  const xml = el(
    "rsm:CrossIndustryInvoice",
    { "xmlns:rsm": NS.rsm, "xmlns:ram": NS.ram, "xmlns:udt": NS.udt, "xmlns:qdt": NS.qdt },
    el(
      "rsm:ExchangedDocumentContext",
      {},
      el(
        "ram:BusinessProcessSpecifiedDocumentContextParameter",
        {},
        text("ram:ID", options.businessProcess),
      ),
      el("ram:GuidelineSpecifiedDocumentContextParameter", {}, text("ram:ID", EN16931)),
    ),
    el(
      "rsm:ExchangedDocument",
      {},
      text("ram:ID", invoice.documentNumber),
      text("ram:TypeCode", credit ? "381" : "380"),
      date("ram:IssueDateTime", invoice.issueDate),
      (invoice.notes ?? []).map((note) => el("ram:IncludedNote", {}, text("ram:Content", note))),
    ),
    el(
      "rsm:SupplyChainTradeTransaction",
      {},
      lines,
      el(
        "ram:ApplicableHeaderTradeAgreement",
        {},
        tradeParty("ram:SellerTradeParty", supplier, 2),
        tradeParty("ram:BuyerTradeParty", buyer, 1),
        order === undefined
          ? ""
          : el("ram:BuyerOrderReferencedDocument", {}, text("ram:IssuerAssignedID", order.value)),
        contract === undefined
          ? ""
          : el("ram:ContractReferencedDocument", {}, text("ram:IssuerAssignedID", contract.value)),
        // 916: a document that supports the invoice, and is not with it.
        others.map(({ id, description }) =>
          el(
            "ram:AdditionalReferencedDocument",
            {},
            text("ram:IssuerAssignedID", id),
            text("ram:TypeCode", "916"),
            text("ram:Name", description),
          ),
        ),
      ),
      // The delivery is required by the schema, even empty.
      `<ram:ApplicableHeaderTradeDelivery>${[
        tradeParty("ram:ShipToTradeParty", shipTo, 1, false),
        invoice.deliveryDate === undefined
          ? ""
          : el(
              "ram:ActualDeliverySupplyChainEvent",
              {},
              date("ram:OccurrenceDateTime", invoice.deliveryDate),
            ),
        despatch === undefined
          ? ""
          : el(
              "ram:DespatchAdviceReferencedDocument",
              {},
              text("ram:IssuerAssignedID", despatch.value),
            ),
      ].join("")}</ram:ApplicableHeaderTradeDelivery>`,
      el(
        "ram:ApplicableHeaderTradeSettlement",
        {},
        text("ram:TaxCurrencyCode", accounting?.currency),
        text("ram:InvoiceCurrencyCode", currency),
        invoice.payment?.iban === undefined
          ? ""
          : el(
              "ram:SpecifiedTradeSettlementPaymentMeans",
              {},
              text("ram:TypeCode", "58"),
              el(
                "ram:PayeePartyCreditorFinancialAccount",
                {},
                text("ram:IBANID", invoice.payment.iban),
              ),
            ),
        invoice.taxSubtotals.map((subtotal, i) =>
          tradeTax(
            subtotal.rate === undefined
              ? { category: subtotal.category }
              : { category: subtotal.category, rate: subtotal.rate },
            {
              calculated: amount(cents(subtotal.taxAmount, `taxSubtotals[${i}].taxAmount`)),
              basis: amount(cents(subtotal.taxableAmount, `taxSubtotals[${i}].taxableAmount`)),
              ...(() => {
                const reason = exemptionReason(
                  subtotal.category,
                  subtotal.exemptionReason,
                  `taxSubtotals[${i}].exemptionReason`,
                );
                return reason === undefined ? {} : { reason };
              })(),
            },
          ),
        ),
        adjustments.map((a) => allowanceCharge(a, true)),
        invoice.payment?.terms === undefined && invoice.payment?.dueDate === undefined
          ? ""
          : el(
              "ram:SpecifiedTradePaymentTerms",
              {},
              text("ram:Description", invoice.payment?.terms),
              date("ram:DueDateDateTime", invoice.payment?.dueDate),
            ),
        el(
          "ram:SpecifiedTradeSettlementHeaderMonetarySummation",
          {},
          text("ram:LineTotalAmount", amount(totals.lines)),
          adjustments.some((a) => a.kind === "charge")
            ? text("ram:ChargeTotalAmount", amount(totals.charges))
            : "",
          adjustments.some((a) => a.kind === "allowance")
            ? text("ram:AllowanceTotalAmount", amount(totals.allowances))
            : "",
          text("ram:TaxBasisTotalAmount", amount(totals.net)),
          text("ram:TaxTotalAmount", amount(totals.tax), { currencyID: currency }),
          // The tax in the currency it is accounted for, next to the one of the invoice.
          accounting === undefined
            ? ""
            : text(
                "ram:TaxTotalAmount",
                amount(cents(accounting.taxTotal, "accountingTax.taxTotal")),
                { currencyID: accounting.currency },
              ),
          invoice.totals.roundingAmount === undefined
            ? ""
            : text("ram:RoundingAmount", amount(totals.rounding)),
          text("ram:GrandTotalAmount", amount(totals.gross)),
          invoice.totals.prepaidAmount === undefined
            ? ""
            : text("ram:TotalPrepaidAmount", amount(totals.prepaid)),
          text("ram:DuePayableAmount", amount(totals.payable)),
        ),
        corrected.map((r) =>
          el(
            "ram:InvoiceReferencedDocument",
            {},
            text("ram:IssuerAssignedID", r.value),
            r.date === undefined
              ? ""
              : el(
                  "ram:FormattedIssueDateTime",
                  {},
                  text("qdt:DateTimeString", r.date.replaceAll("-", ""), { format: "102" }),
                ),
          ),
        ),
      ),
    ),
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n${xml}\n`;
}
