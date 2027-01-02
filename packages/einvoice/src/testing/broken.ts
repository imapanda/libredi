import type { Invoice } from "@libredi/contracts/canonical/v1";
import type { EInvoiceErrorCode } from "../model.ts";

/*
 * Invoices that each break one business rule of EN 16931, from the example of the canonical contract
 * or a fixture. The unit tests check that this package refuses each with its code, its place and its
 * rule; scripts/en16931-validate.sh writes them all the same, and checks that the official artefacts
 * refuse each for the same rule. So a rule is never cited here for something it does not say.
 */
export interface BrokenInvoice {
  readonly what: string;
  /** The fixture it starts from; the example of the contract when absent. */
  readonly base?: string;
  readonly change: (invoice: Invoice) => void;
  readonly code: EInvoiceErrorCode;
  readonly path: string;
  readonly rule: string;
  /** Why the artefacts have nothing to say of it, when they do not. */
  readonly unofficial?: string;
}

const line = (invoice: Invoice, i: number) => invoice.lines[i] as Invoice["lines"][0];

export const BROKEN: readonly BrokenInvoice[] = [
  {
    what: "an amount with three decimals",
    change: (i) => {
      i.totals.payableAmount = "174.365";
    },
    code: "AMOUNT_PRECISION",
    path: "totals.payableAmount",
    rule: "BR-DEC",
    unofficial: "the writers have no way to write it",
  },
  {
    what: "a net total that is not the lines and adjustments",
    change: (i) => {
      i.totals.netTotal = "150.00";
    },
    code: "TOTALS_MISMATCH",
    path: "totals.netTotal",
    rule: "BR-CO-13",
  },
  {
    what: "tax subtotals that do not add up to the tax total",
    change: (i) => {
      i.taxSubtotals[0].taxAmount = "4.00";
    },
    code: "TOTALS_MISMATCH",
    path: "totals.taxTotal",
    rule: "BR-CO-14",
  },
  {
    what: "a gross total that is not net plus tax",
    change: (i) => {
      i.totals.grossTotal = "174.00";
    },
    code: "TOTALS_MISMATCH",
    path: "totals.grossTotal",
    rule: "BR-CO-15",
  },
  {
    what: "an amount due that forgets the prepaid amount",
    change: (i) => {
      i.totals.prepaidAmount = "10.00";
    },
    code: "TOTALS_MISMATCH",
    path: "totals.payableAmount",
    rule: "BR-CO-16",
  },
  {
    what: "an amount due that forgets its rounding",
    change: (i) => {
      i.totals.roundingAmount = "0.04";
    },
    code: "TOTALS_MISMATCH",
    path: "totals.payableAmount",
    rule: "BR-CO-16",
  },
  {
    // The rule is on the gross total, and the artefacts then find two taxes to add to the net one.
    what: "a tax given twice in the currency of the invoice",
    change: (i) => {
      i.accountingTax = { currency: "EUR", taxTotal: "20.36" };
    },
    code: "ACCOUNTING_CURRENCY",
    path: "accountingTax.currency",
    rule: "BR-CO-15",
  },
  {
    what: "a seller without a name",
    change: (i) => {
      delete i.parties.supplier.name;
    },
    code: "MISSING_NAME",
    path: "parties.supplier.name",
    rule: "BR-06",
  },
  {
    what: "a seller whose name is made of spaces",
    change: (i) => {
      i.parties.supplier.name = "  ";
    },
    code: "MISSING_NAME",
    path: "parties.supplier.name",
    rule: "BR-06",
  },
  {
    what: "a currency that is none",
    change: (i) => {
      i.currency = "XYZ";
    },
    code: "INVALID_CURRENCY",
    path: "currency",
    rule: "BR-CL-04",
  },
  {
    what: "a tax accounted for in a currency that is none",
    change: (i) => {
      i.accountingTax = { currency: "XYZ", taxTotal: "20.36" };
    },
    code: "INVALID_CURRENCY",
    path: "accountingTax.currency",
    rule: "BR-CL-05",
  },
  {
    what: "a country under another name than its code",
    change: (i) => {
      i.parties.buyer.address = { ...i.parties.buyer.address, country: "UK" };
    },
    code: "INVALID_COUNTRY",
    path: "parties.buyer.address.country",
    rule: "BR-CL-14",
  },
  {
    what: "a VAT number of no country",
    change: (i) => {
      i.parties.buyer.identifiers = [{ scheme: "vat", value: "XX000000000" }];
    },
    code: "INVALID_VAT_ID",
    path: "parties.buyer.identifiers",
    rule: "BR-CO-09",
  },
  {
    what: "a unit that is none",
    change: (i) => {
      line(i, 0).quantity.unit = "ZZY";
    },
    code: "INVALID_UNIT",
    path: "lines[0].quantity.unit",
    rule: "BR-CL-23",
  },
  {
    what: "an item whose name is made of spaces",
    change: (i) => {
      line(i, 0).product = { description: " " };
    },
    code: "MISSING_ITEM_NAME",
    path: "lines[0].product",
    rule: "BR-25",
  },
  {
    what: "a buyer without a name",
    change: (i) => {
      delete i.parties.buyer.name;
    },
    code: "MISSING_NAME",
    path: "parties.buyer.name",
    rule: "BR-07",
  },
  {
    what: "a seller without a country",
    change: (i) => {
      delete i.parties.supplier.address?.country;
    },
    code: "MISSING_COUNTRY",
    path: "parties.supplier.address.country",
    rule: "BR-09",
  },
  {
    what: "a buyer without a country",
    change: (i) => {
      delete i.parties.buyer.address?.country;
    },
    code: "MISSING_COUNTRY",
    path: "parties.buyer.address.country",
    rule: "BR-11",
  },
  {
    what: "a delivery address without its country",
    change: (i) => {
      i.parties.shipTo = { address: { city: "EXEMPLEVILLE" } };
    },
    code: "MISSING_COUNTRY",
    path: "parties.shipTo.address.country",
    rule: "BR-57",
  },
  {
    what: "a seller nothing identifies",
    change: (i) => {
      i.parties.supplier = { ...i.parties.supplier, identifiers: [] };
      delete i.parties.supplier.gln;
    },
    code: "MISSING_SELLER_ID",
    path: "parties.supplier",
    rule: "BR-CO-26",
  },
  {
    what: "a seller without a VAT number",
    change: (i) => {
      i.parties.supplier.identifiers = [];
    },
    code: "MISSING_VAT_ID",
    path: "parties.supplier.identifiers",
    rule: "BR-S-02",
  },
  {
    what: "a VAT number without its country",
    change: (i) => {
      i.parties.buyer.identifiers = [{ scheme: "vat", value: "00000000000" }];
    },
    code: "INVALID_VAT_ID",
    path: "parties.buyer.identifiers",
    rule: "BR-CO-09",
  },
  {
    what: "a charge on the invoice without its tax",
    change: (i) => {
      delete i.adjustments?.[0]?.tax;
    },
    code: "MISSING_TAX",
    path: "adjustments[0].tax",
    rule: "BR-37",
  },
  {
    what: "a discount on the invoice without its tax",
    base: "discounts-and-charges.json",
    change: (i) => {
      delete i.adjustments?.[1]?.tax;
    },
    code: "MISSING_TAX",
    path: "adjustments[1].tax",
    rule: "BR-32",
  },
  {
    what: "a standard rate of zero",
    change: (i) => {
      line(i, 1).tax = { category: "standard", rate: "0.00" };
    },
    code: "MISSING_TAX_RATE",
    path: "lines[1].tax.rate",
    rule: "BR-S-05",
  },
  {
    what: "a rate on a category that has none",
    change: (i) => {
      line(i, 1).tax = { category: "zero", rate: "20" };
    },
    code: "TAX_RATE_NOT_ALLOWED",
    path: "lines[1].tax.rate",
    rule: "BR-Z-05",
    unofficial: "the writers would write 0 %, and not say that another rate was given",
  },
  {
    what: "a tax subtotal that is not its lines, discounts and charges",
    change: (i) => {
      i.taxSubtotals[0].taxableAmount = "80.00";
    },
    code: "TOTALS_MISMATCH",
    path: "taxSubtotals[0].taxableAmount",
    rule: "BR-S-08",
  },
  {
    what: "a zero-rated subtotal that is not its lines, discounts and charges",
    base: "zero-rated.json",
    change: (i) => {
      i.taxSubtotals[0].taxableAmount = "150.00";
    },
    code: "TOTALS_MISMATCH",
    path: "taxSubtotals[0].taxableAmount",
    rule: "BR-Z-08",
  },
  {
    what: "a tax a unit away from its rate",
    change: (i) => {
      i.taxSubtotals[0].taxAmount = "4.96";
    },
    code: "TOTALS_MISMATCH",
    path: "taxSubtotals[0].taxAmount",
    rule: "BR-S-09",
  },
  {
    what: "a tax on a zero-rated subtotal",
    base: "zero-rated.json",
    change: (i) => {
      i.taxSubtotals[0].taxAmount = "16.40";
    },
    code: "TOTALS_MISMATCH",
    path: "taxSubtotals[0].taxAmount",
    rule: "BR-Z-09",
  },
  {
    what: "a category without its subtotal",
    base: "exempt.json",
    change: (i) => {
      line(i, 0).tax = { category: "zero" };
      i.taxSubtotals[0].taxableAmount = "142.00";
    },
    code: "TOTALS_MISMATCH",
    path: "taxSubtotals",
    rule: "BR-Z-01",
  },
  {
    what: "a rate without its subtotal",
    change: (i) => {
      line(i, 1).tax = { category: "standard", rate: "10" };
      i.taxSubtotals[0].taxableAmount = "12.00";
      i.taxSubtotals[0].taxAmount = "0.66";
    },
    code: "TOTALS_MISMATCH",
    path: "taxSubtotals",
    rule: "BR-S-08",
    unofficial: "the artefacts compare the subtotals given, and do not look for one that is absent",
  },
  {
    what: "two subtotals for one category",
    base: "exempt.json",
    change: (i) => {
      i.taxSubtotals.push({ ...i.taxSubtotals[0], taxableAmount: "0.00" });
    },
    code: "TOTALS_MISMATCH",
    path: "taxSubtotals[1]",
    rule: "BR-E-01",
  },
  {
    what: "the reason of an exemption on a taxed subtotal",
    change: (i) => {
      i.taxSubtotals[0].exemptionReason = "Fictitious";
    },
    code: "EXEMPTION_REASON_NOT_ALLOWED",
    path: "taxSubtotals[0].exemptionReason",
    rule: "BR-S-10",
    unofficial: "the writers would leave it out, and not say so",
  },
  {
    what: "an exempt subtotal without its reason",
    base: "exempt.json",
    change: (i) => {
      delete i.taxSubtotals[0].exemptionReason;
    },
    code: "MISSING_EXEMPTION_REASON",
    path: "taxSubtotals[0].exemptionReason",
    rule: "BR-E-10",
  },
  {
    what: "a reverse charge to a buyer without any company number",
    base: "reverse-charge.json",
    change: (i) => {
      delete i.parties.buyer.identifiers;
    },
    code: "MISSING_VAT_ID",
    path: "parties.buyer.identifiers",
    rule: "BR-AE-02",
  },
  {
    what: "an intra-Community supply without the buyer's VAT number",
    base: "intra-community.json",
    change: (i) => {
      delete i.parties.buyer.identifiers;
    },
    code: "MISSING_VAT_ID",
    path: "parties.buyer.identifiers",
    rule: "BR-IC-02",
  },
  {
    what: "an intra-Community supply without its date",
    base: "intra-community.json",
    change: (i) => {
      delete i.deliveryDate;
    },
    code: "MISSING_DELIVERY_DATE",
    path: "deliveryDate",
    rule: "BR-IC-11",
  },
  {
    what: "an intra-Community supply without its place",
    base: "intra-community.json",
    change: (i) => {
      delete i.parties.shipTo;
    },
    code: "MISSING_COUNTRY",
    path: "parties.shipTo.address.country",
    rule: "BR-IC-12",
  },
  {
    what: "a VAT number on an invoice not subject to VAT",
    base: "not-subject.json",
    change: (i) => {
      i.parties.supplier.identifiers = [{ scheme: "vat", value: "FR00000000000" }];
    },
    code: "VAT_ID_NOT_ALLOWED",
    path: "parties.supplier.identifiers",
    rule: "BR-O-02",
  },
  {
    what: "an amount due without a due date or payment terms",
    change: (i) => {
      delete i.payment;
    },
    code: "MISSING_PAYMENT_TERMS",
    path: "payment",
    rule: "BR-CO-25",
    unofficial: "the artefacts 1.3.17 do not have this rule of the standard",
  },
];
