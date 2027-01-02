/**
 * Types of the canonical documents, version 1.
 *
 * Generated from contracts/canonical/v1/*.schema.json by src/generate-types.ts.
 * Do not edit: change the contract, then run `pnpm --filter @libredi/contracts generate`.
 * The tests fail when this file is out of date.
 */

export type CanonicalDocument =
  | Order
  | OrderResponse
  | DespatchAdvice
  | Invoice
  | ReceivingAdvice
  | OrderChange
  | PriceCatalogue
  | InventoryReport
  | SalesReport
  | RemittanceAdvice
  | PartyInformation
  | TransportInstruction;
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
/**
 * The products a supplier sells to a buyer, with their prices and ordering conditions (canonical document, version 1). `catalogueKind` says whether it replaces what the buyer knew (`full`) or only says what changes (`changes`).
 */
export interface PriceCatalogue {
  /**
   * What the document is.
   */
  documentType: "priceCatalogue";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  /**
   * `full` replaces every price and product the buyer knew, `changes` says what changes and nothing else.
   */
  catalogueKind: "full" | "changes";
  documentNumber: Identifier;
  issueDate: Moment;
  validFrom?: CalendarDate;
  validTo?: CalendarDate;
  currency: CurrencyCode;
  /**
   * `buyer` is absent from a catalogue that is the same for every buyer.
   */
  parties: {
    supplier: Party;
    buyer?: Party;
  };
  /**
   * Other documents this one is about, such as the contract.
   */
  references?: Reference[];
  notes?: Notes;
  /**
   * The products, one line each.
   *
   * @minItems 1
   */
  lines: [CatalogueLine, ...CatalogueLine[]];
}
/**
 * A product. `action` says what happens to it in a catalogue of changes (`withdrawn`: no longer sold) and is absent from a full one. `validFrom` and `validTo` are those of the product when they differ from the catalogue's.
 */
export interface CatalogueLine {
  lineNumber: LineNumber;
  /**
   * What happens to the product, in a catalogue of changes only.
   */
  action?: "added" | "changed" | "withdrawn" | "unchanged";
  product: Product;
  brand?: Text;
  validFrom?: CalendarDate;
  validTo?: CalendarDate;
  /**
   * The prices of the product: one for each kind, quantity and period.
   */
  prices?: CataloguePrice[];
  tax?: Tax;
  ordering?: OrderingConditions;
  countryOfOrigin?: CountryCode;
  netWeight?: UnsignedQuantity;
  grossWeight?: UnsignedQuantity;
  notes?: Notes;
}
/**
 * A price of `basisQuantity` units (one when absent) in the currency of the catalogue: `net` is what the buyer pays before tax, `gross` the price before its discounts, `promotional` a net price for a time, `suggestedRetail` the price advised to the consumer, tax included. `minimumQuantity` is the quantity from which it applies.
 */
export interface CataloguePrice {
  /**
   * What the price is: net, gross, promotional, or advised to the consumer.
   */
  kind: "net" | "gross" | "promotional" | "suggestedRetail";
  amount: UnsignedDecimal;
  basisQuantity?: UnsignedDecimal;
  unit?: UnitCode;
  minimumQuantity?: UnsignedQuantity;
  validFrom?: CalendarDate;
  validTo?: CalendarDate;
}
/**
 * How the product is ordered: the least quantity of an order, and how many consumer units one ordered unit holds.
 */
export interface OrderingConditions {
  minimumQuantity?: UnsignedQuantity;
  unitsPerPackage?: UnsignedQuantity;
}
/**
 * The stock someone holds, product by product, at a moment (canonical document, version 1): a retailer to its supplier, a supplier to its retailer, a warehouse keeper to the owner of the goods.
 */
export interface InventoryReport {
  /**
   * What the document is.
   */
  documentType: "inventoryReport";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  documentFunction?: DocumentFunction;
  documentNumber: Identifier;
  issueDate: Moment;
  stockDate: Moment;
  /**
   * `reporter` counted the stock and `recipient` is told. `supplier` and `buyer` say which of the two sells to the other, when the message does.
   */
  parties: {
    reporter: Party;
    recipient: Party;
    supplier?: Party;
    buyer?: Party;
  };
  /**
   * Other documents this one is about, such as the contract.
   */
  references?: Reference[];
  notes?: Notes;
  /**
   * The stock, one line per product and location.
   *
   * @minItems 1
   */
  lines: [InventoryLine, ...InventoryLine[]];
}
/**
 * The stock of one product at one location; a product at two locations is two lines. Without `location`, the stock is that of the reporter as a whole.
 */
export interface InventoryLine {
  lineNumber: LineNumber;
  product: Product;
  location?: Party;
  /**
   * The quantity of the product in each state.
   *
   * @minItems 1
   */
  quantities: [StockQuantity, ...StockQuantity[]];
  notes?: Notes;
}
/**
 * A quantity of the product in one state; a state comes several times when it is given by batch. `onHand` is everything that is there, and includes `available` (free to be sold), `reserved`, `blocked` (on hold or in quality control) and `damaged`. `inTransit` is on its way in and `onOrder` ordered and not yet sent: neither is on hand. `minimum` and `maximum` are the levels the stock is kept between.
 */
export interface StockQuantity {
  /**
   * The state of the stock that the quantity is about.
   */
  kind:
    | "onHand"
    | "available"
    | "reserved"
    | "blocked"
    | "damaged"
    | "inTransit"
    | "onOrder"
    | "minimum"
    | "maximum";
  quantity: Quantity;
  batchNumber?: Identifier;
  expiryDate?: CalendarDate;
}
/**
 * What was sold over a period, by point of sale and product (canonical document, version 1).
 */
export interface SalesReport {
  /**
   * What the document is.
   */
  documentType: "salesReport";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  documentFunction?: DocumentFunction;
  documentNumber: Identifier;
  issueDate: Moment;
  periodStart: CalendarDate;
  periodEnd: CalendarDate;
  currency?: CurrencyCode;
  /**
   * `reporter` sold the products and `recipient` is told. `supplier` and `buyer` say which of the two sells to the other, when the message does.
   */
  parties: {
    reporter: Party;
    recipient: Party;
    supplier?: Party;
    buyer?: Party;
  };
  /**
   * Other documents this one is about, such as the contract.
   */
  references?: Reference[];
  notes?: Notes;
  /**
   * The sales, one line per product and point of sale, and per period when they are given by day.
   *
   * @minItems 1
   */
  lines: [SalesLine, ...SalesLine[]];
}
/**
 * The sales of one product at one point of sale. `periodStart` and `periodEnd` narrow the period of the report, for a report by day. `returnedQuantity` is not deducted from `soldQuantity`; a correction of sales reported before may make `soldQuantity` and `salesAmount` negative. `retailPrice` is the price of one unit to the consumer and `salesAmount` the sum of what was sold, both tax included and in the `currency` of the document.
 */
export interface SalesLine {
  lineNumber: LineNumber;
  location?: Party;
  product: Product;
  periodStart?: CalendarDate;
  periodEnd?: CalendarDate;
  soldQuantity: Quantity;
  returnedQuantity?: UnsignedQuantity;
  retailPrice?: UnsignedDecimal;
  salesAmount?: Decimal;
  notes?: Notes;
}
/**
 * What a payment settles: the invoices and credit notes it is for, the amount paid for each and what was deducted from it (canonical document, version 1). It announces a payment and does not make one.
 */
export interface RemittanceAdvice {
  /**
   * What the document is.
   */
  documentType: "remittanceAdvice";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  documentFunction?: DocumentFunction;
  documentNumber: Identifier;
  issueDate: Moment;
  currency: CurrencyCode;
  /**
   * Who pays (`payer`) and who is paid (`payee`).
   */
  parties: {
    payer: Party;
    payee: Party;
  };
  payment: RemittedPayment;
  /**
   * Other documents this one is about, such as the contract.
   */
  references?: Reference[];
  notes?: Notes;
  /**
   * The documents the payment settles, one line each.
   *
   * @minItems 1
   */
  lines: [RemittanceLine, ...RemittanceLine[]];
}
/**
 * The payment itself. `amount` is its total: what is paid for the invoices and the debit notes, less the credit notes. `reference` is what the bank statement shows.
 */
export interface RemittedPayment {
  date: CalendarDate;
  amount: UnsignedDecimal;
  /**
   * How the payment is made.
   */
  method?: "creditTransfer" | "directDebit" | "cheque" | "card" | "other";
  reference?: Identifier;
  /**
   * The IBAN of the account that is paid.
   */
  payeeIban?: string;
}
/**
 * A document that the payment settles. Amounts are positive, also those of a credit note: `document.kind` says that they are taken off the payment. `paidAmount` is `dueAmount` less the deductions, or a part of it.
 */
export interface RemittanceLine {
  lineNumber: LineNumber;
  document: SettledDocument;
  dueAmount?: UnsignedDecimal;
  paidAmount: UnsignedDecimal;
  /**
   * What was kept back from the amount due, one entry per reason.
   */
  deductions?: Deduction[];
  notes?: Notes;
}
/**
 * The document that is settled.
 */
export interface SettledDocument {
  /**
   * What the document is, which says which way its amounts go.
   */
  kind: "invoice" | "debitNote" | "creditNote";
  number: Identifier;
  date?: CalendarDate;
}
/**
 * An amount the payer keeps back from a document, and why. `note` says what an `other` reason is.
 */
export interface Deduction {
  /**
   * Why the amount was kept back.
   */
  reason:
    | "discount"
    | "shortDelivery"
    | "damagedGoods"
    | "returnedGoods"
    | "priceDifference"
    | "invoiceError"
    | "lateDelivery"
    | "bankCharges"
    | "offset"
    | "other";
  amount: UnsignedDecimal;
  note?: Text;
}
/**
 * The companies and locations one side of a trade tells the other about: where to deliver, whom to invoice, whom to call (canonical document, version 1). `listKind` says whether it replaces what the recipient knew of the sender (`full`) or only says what changes (`changes`).
 */
export interface PartyInformation {
  /**
   * What the document is.
   */
  documentType: "partyInformation";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  /**
   * `full` replaces every location the recipient knew of the sender, `changes` says what changes and nothing else.
   */
  listKind: "full" | "changes";
  documentNumber: Identifier;
  issueDate: Moment;
  /**
   * `sender` and `recipient` of the information, which is about the parties of the lines.
   */
  parties: {
    sender: Party;
    recipient: Party;
  };
  /**
   * Other documents this one is about, such as the contract.
   */
  references?: Reference[];
  notes?: Notes;
  /**
   * The companies and locations, one line per role.
   *
   * @minItems 1
   */
  lines: [PartyLine, ...PartyLine[]];
}
/**
 * A company or a location in one role; the same one in two roles is two lines. `action` says what happens to it in a list of changes, which always gives it. `parentGln` is the GLN of the company a location belongs to.
 */
export interface PartyLine {
  lineNumber: LineNumber;
  /**
   * What happens to the company or the location, in a list of changes only.
   */
  action?: "added" | "changed" | "removed" | "unchanged";
  /**
   * What the company or the location is to the trade. The `notes` of the line say what an `other` role is.
   */
  role:
    | "buyer"
    | "supplier"
    | "shipTo"
    | "shipFrom"
    | "invoicee"
    | "payer"
    | "payee"
    | "headOffice"
    | "warehouse"
    | "pointOfSale"
    | "other";
  party: Party;
  parentGln?: Gln;
  validFrom?: CalendarDate;
  validTo?: CalendarDate;
  /**
   * Whom to reach there, one entry per purpose.
   */
  contacts?: Contact[];
  notes?: Notes;
}
/**
 * Whom to reach about what: a service rather than a person wherever one exists, since the name of a person is personal data.
 */
export interface Contact {
  /**
   * What the contact is for.
   */
  purpose?: "orders" | "deliveries" | "invoices" | "payments" | "edi" | "other";
  name?: Text;
  phone?: Identifier;
  email?: Identifier;
}
/**
 * What the sender of goods asks a carrier to do: where to collect them, where and when to deliver them, and what the consignment is made of (canonical document, version 1). One instruction is one consignment, by road. Dangerous goods and goods under a controlled temperature need more than this document says: a mapping refuses them rather than leave it out.
 */
export interface TransportInstruction {
  /**
   * What the document is.
   */
  documentType: "transportInstruction";
  /**
   * The version of this schema.
   */
  schemaVersion: 1;
  documentFunction?: DocumentFunction;
  documentNumber: Identifier;
  issueDate: Moment;
  pickupDate?: Moment;
  deliveryDate?: Moment;
  /**
   * How fast the goods travel, as agreed with the carrier.
   */
  serviceLevel?: "economy" | "standard" | "express" | "sameDay";
  /**
   * Who pays the carrier. `thirdParty` is the `freightPayer` of the parties, who is named then and only then.
   */
  chargesPaidBy?: "consignor" | "consignee" | "thirdParty";
  /**
   * `consignor` sends the goods, `carrier` moves them and `consignee` receives them. `shipFrom` and `shipTo` are where they are collected and delivered, when these are other places.
   */
  parties: {
    consignor: Party;
    carrier: Party;
    consignee: Party;
    shipFrom?: Party;
    shipTo?: Party;
    freightPayer?: Party;
  };
  deliveryContact?: DeliveryContact;
  /**
   * Includes the orders and the despatch advices of the goods.
   */
  references?: Reference[];
  notes?: Notes;
  /**
   * The goods, one line per kind of package.
   *
   * @minItems 1
   */
  lines: [TransportLine, ...TransportLine[]];
  totals?: TransportTotals;
}
/**
 * Whom the carrier calls before it delivers: a service rather than a person wherever one exists, since the name of a person is personal data.
 */
export interface DeliveryContact {
  name?: Text;
  phone?: Identifier;
  email?: Identifier;
}
/**
 * Packages of one kind that hold the same goods. `grossWeight` and `volume` are those of all of them together.
 */
export interface TransportLine {
  lineNumber: LineNumber;
  /**
   * How many packages the line is about.
   */
  packageCount: number;
  /**
   * What the packages are.
   */
  packageType: "pallet" | "carton" | "container" | "other";
  description?: Text;
  grossWeight?: UnsignedQuantity;
  volume?: UnsignedQuantity;
  /**
   * The number on the label of each package.
   */
  sscc?: Sscc[];
  notes?: Notes;
}
/**
 * The whole consignment, as its sender counted and weighed it.
 */
export interface TransportTotals {
  /**
   * How many packages the carrier collects.
   */
  packageCount?: number;
  grossWeight?: UnsignedQuantity;
  volume?: UnsignedQuantity;
}
