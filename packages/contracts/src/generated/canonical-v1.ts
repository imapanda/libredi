/**
 * Types of the canonical documents, version 1.
 *
 * Generated from contracts/canonical/v1/*.schema.json by src/generate-types.ts.
 * Do not edit: change the contract, then run `pnpm --filter @libredi/contracts generate`.
 * The tests fail when this file is out of date.
 */

export type CanonicalDocument =
  Order | OrderResponse | DespatchAdvice | Invoice | ReceivingAdvice | OrderChange;
/**
 * Whether a document is the first one, replaces an earlier one with the same number or cancels it. Absent means original.
 */
export type DocumentFunction = "original" | "replacement" | "cancellation";
/**
 * A document number, item number or other reference chosen by a partner.
 */
export type Identifier = string;
/**
 * A date, or a date and time with a UTC offset (RFC 3339). A mapping adds the offset of the partner when the message has none.
 */
export type Moment = string;
/**
 * A calendar date, YYYY-MM-DD, without a time zone: the day as the partners write it.
 */
export type CalendarDate = string;
/**
 * A currency: three upper-case letters (ISO 4217). The code list is not part of this schema.
 */
export type CurrencyCode = string;
/**
 * Global Location Number, 13 digits. Its check digit is not verified: a wrong one is for the partner to correct, not a reason to stop its message.
 */
export type Gln = string;
/**
 * Text for people: a name, a street, a description, a reason.
 */
export type Text = string;
/**
 * A country: two upper-case letters (ISO 3166-1 alpha-2). The code list is not part of this schema.
 */
export type CountryCode = string;
/**
 * Free text, one entry per note.
 */
export type Notes = Text[];
/**
 * Position of a line in its document, starting at 1.
 */
export type LineNumber = number;
/**
 * Global Trade Item Number: 8, 12, 13 or 14 digits. Its check digit is not verified.
 */
export type Gtin = string;
/**
 * A decimal number written as text, so that no digit is lost: no exponent, no thousands separator, a point as decimal mark, and at most 32 characters. Compare values as numbers: 5.5 and 5.50 are the same rate.
 */
export type Decimal = string;
/**
 * Unit of measure as a short upper-case code (UN/ECE Recommendation 20, for example PCE). The code list is not part of this schema.
 */
export type UnitCode = string;
/**
 * A decimal that cannot be negative: a price, a rate, the amount of a discount or a charge. At most 32 characters.
 */
export type UnsignedDecimal = string;
/**
 * Serial Shipping Container Code, 18 digits. Its check digit is not verified.
 */
export type Sscc = string;
/**
 * How a line is taxed. The rate tells apart the standard, reduced and other non-zero rates.
 */
export type TaxCategory =
  "standard" | "zero" | "exempt" | "reverseCharge" | "intraCommunity" | "export" | "notSubject";

/**
 * A purchase order from a buyer to a supplier (canonical document, version 1).
 */
export interface Order {
  /**
   * What the document is.
   */
  documentType: "order";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  documentFunction?: DocumentFunction;
  documentNumber: Identifier;
  issueDate: Moment;
  requestedDeliveryDate?: CalendarDate;
  currency?: CurrencyCode;
  /**
   * `buyer` orders from `supplier`. `shipTo` receives the goods and `invoicee` the invoice, when they are not the buyer.
   */
  parties: {
    buyer: Party;
    supplier: Party;
    shipTo?: Party;
    invoicee?: Party;
  };
  /**
   * What the order refers to, such as the contract it is placed under.
   */
  references?: Reference[];
  notes?: Notes;
  /**
   * What is ordered.
   *
   * @minItems 1
   */
  lines: [OrderLine, ...OrderLine[]];
}
/**
 * A company or a location. The GLN is the usual key; other identifiers (VAT number, SIRET) go in `identifiers`.
 */
export interface Party {
  gln?: Gln;
  name?: Text;
  address?: Address;
  /**
   * Its other numbers, each with the scheme it belongs to.
   */
  identifiers?: PartyIdentifier[];
}
/**
 * A postal address. `street` holds the number and the street, with what completes them.
 */
export interface Address {
  street?: Text;
  city?: Text;
  postalCode?: Identifier;
  country?: CountryCode;
}
/**
 * A number of a party in a scheme that is not the GLN.
 */
export interface PartyIdentifier {
  /**
   * Lower case name of the numbering scheme, for example vat or siret.
   */
  scheme: string;
  value: Identifier;
}
/**
 * A pointer to another document, a contract or any other reference carried by the message. `label` says what an `other` reference is.
 */
export interface Reference {
  /**
   * What is referred to. The names are those of Libredi, which a mapping gives from the qualifier of the partner (RFF, DE 1153).
   */
  type: "order" | "orderResponse" | "despatchAdvice" | "invoice" | "contract" | "other";
  value: Identifier;
  label?: Text;
  date?: CalendarDate;
}
/**
 * `quantity` is the ordered quantity.
 */
export interface OrderLine {
  lineNumber: LineNumber;
  product: Product;
  quantity: Quantity;
  unitPrice?: UnitPrice;
  requestedDeliveryDate?: CalendarDate;
  notes?: Notes;
}
/**
 * Identifies an item by at least one of its GTIN, the supplier's number, the buyer's number or its description.
 */
export interface Product {
  gtin?: Gtin;
  supplierItemId?: Identifier;
  buyerItemId?: Identifier;
  description?: Text;
}
/**
 * How much, and the unit it is counted in. Without `unit`, the unit of the product as the partners agreed on it.
 */
export interface Quantity {
  value: Decimal;
  unit?: UnitCode;
}
/**
 * Net price of `basisQuantity` units (one unit when absent), in the currency of the document.
 */
export interface UnitPrice {
  amount: UnsignedDecimal;
  basisQuantity?: UnsignedDecimal;
}
/**
 * The answer of a supplier to an order: accepted, changed or rejected, as a whole and line by line (canonical document, version 1).
 */
export interface OrderResponse {
  /**
   * What the document is.
   */
  documentType: "orderResponse";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  documentFunction?: DocumentFunction;
  documentNumber: Identifier;
  issueDate: Moment;
  /**
   * The answer to the order as a whole: accepted as it is, accepted with changes, or rejected.
   */
  responseStatus: "accepted" | "changed" | "rejected";
  confirmedDeliveryDate?: CalendarDate;
  currency?: CurrencyCode;
  /**
   * The buyer and the supplier of the order, and where it is delivered (`shipTo`) when it is not to the buyer.
   */
  parties: {
    buyer: Party;
    supplier: Party;
    shipTo?: Party;
  };
  /**
   * Includes the reference to the order that is answered.
   */
  references?: Reference[];
  notes?: Notes;
  /**
   * The answer to each line of the order.
   *
   * @minItems 1
   */
  lines: [OrderResponseLine, ...OrderResponseLine[]];
}
/**
 * `orderedQuantity` is what the order asked for and `confirmedQuantity` what will be delivered. `confirmedQuantity` is zero for a rejected line, and `unitPrice` is the confirmed price.
 */
export interface OrderResponseLine {
  lineNumber: LineNumber;
  product: Product;
  /**
   * The answer to this line: accepted as it is, accepted with changes, or rejected.
   */
  status: "accepted" | "changed" | "rejected";
  orderedQuantity?: Quantity;
  confirmedQuantity?: Quantity;
  unitPrice?: UnitPrice;
  notes?: Notes;
}
/**
 * A supplier's notice that goods are on their way: what is shipped, and optionally how it is packed, down to the SSCC of each logistic unit (canonical document, version 1).
 */
export interface DespatchAdvice {
  /**
   * What the document is.
   */
  documentType: "despatchAdvice";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  documentFunction?: DocumentFunction;
  documentNumber: Identifier;
  issueDate: Moment;
  despatchDate?: Moment;
  estimatedDeliveryDate?: Moment;
  /**
   * The buyer and the supplier of the goods, where they leave from (`shipFrom`) and where they go (`shipTo`), when these are other places.
   */
  parties: {
    supplier: Party;
    buyer: Party;
    shipFrom?: Party;
    shipTo?: Party;
  };
  /**
   * Includes the orders that are delivered.
   */
  references?: Reference[];
  notes?: Notes;
  /**
   * What is despatched. With `packages`, each line has its own number, which their contents name.
   *
   * @minItems 1
   */
  lines: [DespatchLine, ...DespatchLine[]];
  /**
   * The logistic units, outermost first. Their contents point at the lines above.
   */
  packages?: Package[];
}
/**
 * `quantity` is the despatched quantity.
 */
export interface DespatchLine {
  lineNumber: LineNumber;
  product: Product;
  quantity: Quantity;
  notes?: Notes;
}
/**
 * A logistic unit, with the lines it holds and the packages inside it (a pallet holding cartons).
 */
export interface Package {
  sscc?: Sscc;
  /**
   * What the unit is. The names are those of Libredi, which a mapping gives from the code of the partner (PAC, DE 7065).
   */
  type?: "pallet" | "carton" | "container" | "other";
  /**
   * The goods held directly by the package, not those of the packages inside it.
   */
  contents?: PackageContent[];
  /**
   * The packages inside this one.
   */
  packages?: Package[];
}
/**
 * A quantity of the despatch line `lineNumber` held by the package.
 */
export interface PackageContent {
  lineNumber: LineNumber;
  quantity: Quantity;
  batchNumber?: Identifier;
  expiryDate?: CalendarDate;
}
/**
 * An invoice or a credit note, with its lines, taxes and totals (canonical document, version 1). Amounts of a credit note are positive: `invoiceKind` says which way they go.
 */
export interface Invoice {
  /**
   * What the document is.
   */
  documentType: "invoice";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  /**
   * Whether the buyer owes the amounts (invoice) or the supplier gives them back (creditNote).
   */
  invoiceKind: "invoice" | "creditNote";
  documentNumber: Identifier;
  issueDate: Moment;
  deliveryDate?: CalendarDate;
  currency: CurrencyCode;
  /**
   * What is invoiced: deliveries of goods, services, or both (mixed). Absent: the message does not say.
   */
  operationCategory?: "goods" | "services" | "mixed";
  /**
   * Whether the supplier opted to pay the VAT on its services when it invoices them, rather than when it is paid. Absent: the message does not say.
   */
  vatOnDebits?: boolean;
  accountingTax?: AccountingTax;
  /**
   * `supplier` invoices `buyer`. `invoicee` receives the invoice and `shipTo` the goods, when they are not the buyer.
   */
  parties: {
    supplier: Party;
    buyer: Party;
    invoicee?: Party;
    shipTo?: Party;
  };
  /**
   * Includes the orders and despatch advices that are invoiced, and the invoice a credit note corrects.
   */
  references?: Reference[];
  /**
   * How the invoice is paid: by `dueDate`, under the `terms` in words, to the account `iban`.
   */
  payment?: {
    dueDate?: CalendarDate;
    terms?: Text;
    /**
     * The account of the supplier, without spaces (ISO 13616). Its check digits are not verified.
     */
    iban?: string;
  };
  notes?: Notes;
  /**
   * What is invoiced.
   *
   * @minItems 1
   */
  lines: [InvoiceLine, ...InvoiceLine[]];
  /**
   * Discounts and charges on the whole invoice, each with its tax, which `lines` do not count.
   */
  adjustments?: Adjustment[];
  /**
   * The tax of the invoice, one entry per tax category and rate: each category and rate of the lines and of the adjustments has its own.
   *
   * @minItems 1
   */
  taxSubtotals: [TaxSubtotal, ...TaxSubtotal[]];
  /**
   * `netTotal` adds the lines and the adjustments, without tax; `grossTotal` adds the tax; `payableAmount` is the gross total minus `prepaidAmount`, plus `roundingAmount`: what was added to pay a round amount, such as 0.02 to pay in coins of 0.05, or taken off when it is negative.
   */
  totals: {
    netTotal: Decimal;
    taxTotal: Decimal;
    grossTotal: Decimal;
    prepaidAmount?: Decimal;
    roundingAmount?: Decimal;
    payableAmount: Decimal;
  };
}
/**
 * The total tax in the currency it is accounted for, when that is not the currency of the invoice, as the sender converted it.
 */
export interface AccountingTax {
  currency: CurrencyCode;
  taxTotal: Decimal;
}
/**
 * `lineAmount` is the quantity times the price, after the line adjustments, without tax.
 */
export interface InvoiceLine {
  lineNumber: LineNumber;
  product: Product;
  quantity: Quantity;
  unitPrice: UnitPrice;
  /**
   * Discounts and charges on this line, which `lineAmount` already counts.
   */
  adjustments?: Adjustment[];
  lineAmount: Decimal;
  tax: Tax;
  notes?: Notes;
}
/**
 * A discount (allowance) or an extra cost (charge) on a line or on the whole document. The amount is positive.
 */
export interface Adjustment {
  /**
   * Whether the amount is taken off (allowance) or added (charge).
   */
  kind: "allowance" | "charge";
  amount: UnsignedDecimal;
  reason?: Text;
  tax?: Tax;
}
/**
 * The tax category and its rate in percent, for example 20 or 5.5.
 */
export interface Tax {
  category: TaxCategory;
  rate?: UnsignedDecimal;
}
/**
 * `taxableAmount` adds the lines and the adjustments of the category and rate, without tax, and `taxAmount` is their tax. `exemptionReason` says why there is none.
 */
export interface TaxSubtotal {
  category: TaxCategory;
  rate?: UnsignedDecimal;
  taxableAmount: Decimal;
  taxAmount: Decimal;
  exemptionReason?: Text;
}
/**
 * What the receiver of a delivery tells its supplier: what was received, what was accepted, and what differs from the despatch advice or the order (canonical document, version 1).
 */
export interface ReceivingAdvice {
  /**
   * What the document is.
   */
  documentType: "receivingAdvice";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  documentFunction?: DocumentFunction;
  documentNumber: Identifier;
  issueDate: Moment;
  receivedDate?: Moment;
  /**
   * The buyer and the supplier of the goods, where they came from (`shipFrom`) and where they were received (`shipTo`), when these are other places.
   */
  parties: {
    buyer: Party;
    supplier: Party;
    shipFrom?: Party;
    shipTo?: Party;
  };
  /**
   * Includes the despatch advices and the orders that were delivered.
   */
  references?: Reference[];
  notes?: Notes;
  /**
   * What was received, line by line, a line that is missing included.
   *
   * @minItems 1
   */
  lines: [ReceivingLine, ...ReceivingLine[]];
}
/**
 * `receivedQuantity` is what arrived, accepted or not: zero for a line that is missing. `acceptedQuantity` is the part of it that the receiver keeps; absent means all of it, so a line with goods that are damaged, expired or of another product always gives it.
 */
export interface ReceivingLine {
  lineNumber: LineNumber;
  product: Product;
  despatchedQuantity?: UnsignedQuantity;
  receivedQuantity: UnsignedQuantity;
  acceptedQuantity?: UnsignedQuantity;
  /**
   * Why the line differs from what was announced, one entry per reason.
   */
  discrepancies?: ReceivingDiscrepancy[];
  /**
   * The logistic units the goods of the line arrived on.
   */
  sscc?: Sscc[];
  batchNumber?: Identifier;
  notes?: Notes;
}
/**
 * A quantity that cannot be negative: what was counted or asked for.
 */
export interface UnsignedQuantity {
  value: UnsignedDecimal;
  unit?: UnitCode;
}
/**
 * A quantity that is missing, was not announced, or is not accepted: `reason` says which, as the quantity is never negative. `note` says what an `other` reason is.
 */
export interface ReceivingDiscrepancy {
  /**
   * What differs, seen from the receiver.
   */
  reason:
    | "missing"
    | "excess"
    | "damaged"
    | "expired"
    | "notAnnounced"
    | "wrongProduct"
    | "late"
    | "other";
  quantity?: UnsignedQuantity;
  note?: Text;
}
/**
 * A buyer's request to change an order it has already sent, or to cancel it (canonical document, version 1). `documentNumber` is the number of the change, not of the order, and `requestedDeliveryDate` the new date of the whole order.
 */
export interface OrderChange {
  /**
   * What the document is.
   */
  documentType: "orderChange";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  /**
   * `change` says what changes and nothing else, each line with its `action`: what it does not mention stays as it was ordered. `replacement` gives the whole order again, as it is now: each line with its quantity and no `action`, and a line that is not in it is no longer ordered. `cancellation` cancels the whole order, and has no line.
   */
  changeKind: "change" | "replacement" | "cancellation";
  documentNumber: Identifier;
  issueDate: Moment;
  requestedDeliveryDate?: CalendarDate;
  currency?: CurrencyCode;
  /**
   * The buyer and the supplier of the order, where it is delivered (`shipTo`) and who is invoiced (`invoicee`), when these are not the buyer.
   */
  parties: {
    buyer: Party;
    supplier: Party;
    shipTo?: Party;
    invoicee?: Party;
  };
  /**
   * Includes the order that is changed: at least one reference of type `order`.
   */
  references: Reference[];
  notes?: Notes;
  /**
   * The lines that change, or all of them in a replacement. Absent from a cancellation, and from a change of the header alone.
   *
   * @minItems 1
   */
  lines?: [OrderChangeLine, ...OrderChangeLine[]];
}
/**
 * `lineNumber` is that of the order, or a new one for an added line. `action` says what happens to the line in a `change`. `quantity`, `unitPrice` and `requestedDeliveryDate` are the values after the change; an added line, and a line of a replacement, always has its quantity.
 */
export interface OrderChangeLine {
  lineNumber: LineNumber;
  /**
   * What happens to the line, in a `change` only: a line `added` gives its quantity, and the others name a line of the order.
   */
  action?: "added" | "changed" | "cancelled" | "unchanged";
  product: Product;
  quantity?: UnsignedQuantity;
  previousQuantity?: UnsignedQuantity;
  unitPrice?: UnitPrice;
  requestedDeliveryDate?: CalendarDate;
  notes?: Notes;
}
