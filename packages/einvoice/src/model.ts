import type { Invoice, Party, Tax, TaxCategory } from "@libredi/contracts/canonical/v1";
import { unitCode } from "./codes.ts";
import { printable } from "./xml.ts";

export type { Invoice };

export type EInvoiceErrorCode =
  | "NOT_AN_INVOICE"
  | "INVOICE_TOO_LARGE"
  | "FORBIDDEN_CHARACTER"
  | "AMOUNT_PRECISION"
  | "TOTALS_MISMATCH"
  | "LINE_AMOUNT_MISMATCH"
  | "MISSING_NAME"
  | "MISSING_COUNTRY"
  | "MISSING_TAX"
  | "INVALID_COUNTRY"
  | "INVALID_CURRENCY"
  | "INVALID_UNIT"
  | "MISSING_TAX_RATE"
  | "TAX_RATE_NOT_ALLOWED"
  | "MISSING_EXEMPTION_REASON"
  | "EXEMPTION_REASON_NOT_ALLOWED"
  | "MISSING_PAYMENT_TERMS"
  | "MISSING_SELLER_ID"
  | "MISSING_VAT_ID"
  | "MISSING_DELIVERY_DATE"
  | "INVALID_VAT_ID"
  | "VAT_ID_NOT_ALLOWED"
  | "TAX_CATEGORIES_MIXED"
  | "ACCOUNTING_CURRENCY"
  | "CUSTOMER_AMBIGUOUS"
  | "CORRECTED_INVOICES_NOT_WRITABLE"
  // What completing the invoice found (complete.ts).
  | "PARTY_DATA_CONFLICT"
  | "MISSING_BUSINESS_PROCESS"
  // The requirements `france` (france.ts).
  | "MISSING_SIREN"
  | "INVALID_SIREN"
  | "INVALID_SIRET"
  | "MISSING_ADDRESS"
  | "MISSING_ITEM_NAME"
  | "MISSING_OPERATION_CATEGORY"
  | "MISSING_DELIVERY_ADDRESS"
  | "MISSING_VAT_ON_DEBITS"
  | "MISSING_CORRECTED_INVOICE";

/** One thing that keeps an invoice from being written: a stable code, and where. */
export interface EInvoiceProblem {
  readonly code: EInvoiceErrorCode;
  /** Where, as a path in the canonical invoice, such as `lines[2].lineAmount`. */
  readonly path: string;
  readonly message: string;
  /** What asks for it: a business rule of EN 16931, such as `BR-CO-10`, or an article of law. */
  readonly rule?: string;
}

/** A problem as a sentence: where, what, and the rule that asks for it. */
export const problemText = ({ path, message, rule }: EInvoiceProblem): string =>
  `${path}: ${message}${rule === undefined ? "" : ` (${rule})`}`;

/** Problems kept of a message: the error shows fewer, and its file may hold a million. */
const MOST_PROBLEMS = 50;

/**
 * The problems of the invoices of a message, as the checks find them: the first ones are kept, and
 * all are counted, so that a file wrong on every line costs no more than one wrong once.
 */
export class Problems {
  readonly kept: EInvoiceProblem[] = [];
  count = 0;
  /** Before each path: which document of the message, when it has several. */
  prefix = "";
  readonly #most: number;

  constructor(most = MOST_PROBLEMS) {
    this.#most = most;
  }

  add(code: EInvoiceErrorCode, path: string, message: string, rule?: string): void {
    this.count++;
    if (this.kept.length >= this.#most) return;
    this.kept.push({
      code,
      path: `${this.prefix}${path}`,
      message,
      ...(rule === undefined ? {} : { rule }),
    });
  }

  /** Throws an {@link EInvoiceError} when there is a problem. */
  refuse(): void {
    const [first, ...others] = this.kept;
    if (first !== undefined) throw new EInvoiceError([first, ...others], this.count);
  }
}

/**
 * An invoice that cannot be written, said before any XML is: `problems` lists what the checks found,
 * the first ones when there are many, and `count` says how many there are. `code`, `path` and
 * `rule` are those of the first.
 */
export class EInvoiceError extends Error {
  override readonly name = "EInvoiceError";
  readonly problems: readonly EInvoiceProblem[];
  readonly count: number;
  readonly code: EInvoiceErrorCode;
  readonly path: string;
  readonly rule: string | undefined;

  constructor(
    problems: readonly [EInvoiceProblem, ...EInvoiceProblem[]],
    count: number = problems.length,
  ) {
    const [first] = problems;
    super(`${problemText(first)}${count > 1 ? ` (and ${count - 1} more problems)` : ""}`);
    this.problems = problems;
    this.count = count;
    this.code = first.code;
    this.path = first.path;
    this.rule = first.rule;
  }
}

/**
 * The problems of an error in one text, each with its code and its place, for the error of a
 * message: as many as `length` characters hold, and the count of the others.
 */
export function describeProblems({ problems, count }: EInvoiceError, length = 1800): string {
  const shown: string[] = [];
  let left = length;
  for (const problem of problems) {
    const text = `${problem.code} at ${problemText(problem)}`;
    if (shown.length > 0 && text.length + 2 > left) break;
    shown.push(text.slice(0, length));
    left -= text.length + 2;
  }
  const more = count - shown.length;
  return `${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}

/** `text` without the zeros at its end, without a regular expression that could backtrack. */
function trimZeros(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "0") end--;
  return text.slice(0, end);
}

/**
 * An amount in cents, from a canonical decimal with at most two decimals (BR-DEC), or why it is not
 * one.
 */
export function readCents(value: string): bigint | string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (match === null) return `${value.slice(0, 32)} is not a decimal`;
  const fraction = trimZeros(match[3] ?? "");
  if (fraction.length > 2) {
    return `${value.slice(0, 32)} has more than two decimals; EN 16931 amounts have at most two`;
  }
  const whole = BigInt(match[2] as string) * 100n + BigInt(fraction.padEnd(2, "0") || "0");
  return match[1] === "-" ? -whole : whole;
}

/** An exact number: `units` divided by ten to the power `scale`. 2.50 is 250 and 2. */
export interface Exact {
  readonly units: bigint;
  readonly scale: number;
}

/** A canonical decimal as an exact number, or undefined when it is not one. */
export function readExact(value: string): Exact | undefined {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (match === null) return undefined;
  const [, sign, whole = "", fraction = ""] = match;
  const units = BigInt(whole + fraction);
  return { units: sign === "-" ? -units : units, scale: fraction.length };
}

/** An amount in cents, of an invoice that was checked. */
export function cents(value: string, path: string): bigint {
  const read = readCents(value);
  if (typeof read === "bigint") return read;
  throw new EInvoiceError([{ code: "AMOUNT_PRECISION", path, message: read, rule: "BR-DEC" }]);
}

/** Cents as an amount with two decimals, as the invoice writes every amount. */
export function amount(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const text = `${absolute / 100n}.${(absolute % 100n).toString().padStart(2, "0")}`;
  return negative ? `-${text}` : text;
}

/** A rate or a price as given, without trailing zeros after the point (5.50 is 5.5). */
export function number(value: string): string {
  if (!value.includes(".")) return value;
  const trimmed = trimZeros(value);
  return trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
}

/** The VAT category code of EN 16931 (UNCL 5305). */
export const CATEGORY: Record<TaxCategory, string> = {
  standard: "S",
  zero: "Z",
  exempt: "E",
  reverseCharge: "AE",
  intraCommunity: "K",
  export: "G",
  notSubject: "O",
};

/** The reason printed when the canonical invoice gives none, for the categories that need one. */
const DEFAULT_EXEMPTION: Partial<Record<TaxCategory, string>> = {
  reverseCharge: "Reverse charge",
  intraCommunity: "Intra-Community supply",
  export: "Export outside the European Union",
  notSubject: "Not subject to VAT",
};

/** The exemption reason of a category: the given one, or a standard one; `exempt` has none. */
export function exemptionReason(
  category: TaxCategory,
  given: string | undefined,
): string | undefined {
  if (category === "standard" || category === "zero") return undefined;
  return given ?? DEFAULT_EXEMPTION[category];
}

/** The rate of a category: none for `notSubject`, 0 for the zero-rated ones, the given one otherwise. */
export function rate(tax: Tax): string | undefined {
  if (tax.category === "notSubject") return undefined;
  if (tax.category === "standard") return number(tax.rate ?? "0");
  return "0";
}

/** The unit of an invoice that was checked: one piece when the message gives none. */
export const unit = (code: string | undefined): string =>
  code === undefined ? "C62" : (unitCode(code) ?? code);

/**
 * Whether a text says nothing: absent, or made of spaces once written, which the official rules
 * refuse too.
 */
export const isBlank = (text: string | undefined): boolean =>
  text === undefined || printable(text).trim() === "";

/** The name of an item: its description, or else one of its numbers. */
export const itemName = ({ product }: Invoice["lines"][0]): string | undefined =>
  [product.description, product.supplierItemId, product.buyerItemId, product.gtin].find(
    (name) => !isBlank(name),
  );

/** Identifier schemes (ISO 6523 ICD) of the party identifiers EN 16931 knows. */
export const ICD: Record<string, string> = { gln: "0088", siren: "0002", siret: "0009" };

/** A company number as it is registered: partners write it with spaces, dots or dashes. */
export const plainId = (value: string): string => value.replace(/[\s.-]/g, "").toUpperCase();

/** The identifier of a party in a scheme, as it is registered; undefined when it has none. */
export function idOf(party: Party, scheme: string): string | undefined {
  const found = party.identifiers?.find((identifier) => identifier.scheme === scheme);
  const value = found === undefined ? "" : plainId(found.value);
  return value === "" ? undefined : value;
}

export const vatOf = (party: Party): string | undefined => idOf(party, "vat");

/** The legal registration of a party (SIREN or SIRET), with its scheme. */
export function legalIdOf(party: Party): { id: string; scheme: string } | undefined {
  for (const scheme of ["siren", "siret"]) {
    const id = idOf(party, scheme);
    if (id !== undefined) return { id, scheme: ICD[scheme] as string };
  }
  return undefined;
}

/**
 * The identifiers of a party besides its legal registration, each with its scheme: its GLN, and the
 * SIRET of the establishment when it is not its legal registration already (`registered`: a
 * delivery place is written without one).
 */
export function idsOf(party: Party, registered = true): { id: string; scheme: string }[] {
  const siret = idOf(party, "siret");
  return [
    ...(party.gln === undefined ? [] : [{ id: party.gln, scheme: ICD["gln"] as string }]),
    ...(siret === undefined || (registered && legalIdOf(party)?.id === siret)
      ? []
      : [{ id: siret, scheme: ICD["siret"] as string }]),
  ];
}

/** Whether two descriptions of a party have a number in common, such as their VAT number. */
export const shareIdentifier = (a: Party, b: Party): boolean =>
  (a.identifiers ?? []).some((mine) =>
    (b.identifiers ?? []).some(
      (theirs) => mine.scheme === theirs.scheme && plainId(mine.value) === plainId(theirs.value),
    ),
  );

/** Whether two parties of an invoice are the same: by GLN when both have one. */
export const sameParty = (a: Party, b: Party): boolean =>
  a.gln !== undefined && b.gln !== undefined ? a.gln === b.gln : shareIdentifier(a, b);

type Reference = NonNullable<Invoice["references"]>[number];

/** What a supporting document is, when the message does not label it. */
const DOCUMENTS: Record<Reference["type"], string> = {
  order: "Order",
  orderResponse: "Order response",
  despatchAdvice: "Despatch advice",
  invoice: "Invoice",
  contract: "Contract",
  other: "Other document",
};

/**
 * The references of an invoice where EN 16931 has a place for each. It has one order, one despatch
 * advice and one contract, the first of each here, and every corrected invoice; the others go with
 * the supporting documents (BG-24), each with what it is, so that none is dropped.
 */
export function referencesOf(invoice: Invoice): {
  readonly order: Reference | undefined;
  readonly despatchAdvice: Reference | undefined;
  readonly contract: Reference | undefined;
  readonly corrected: readonly Reference[];
  readonly others: readonly { readonly id: string; readonly description: string }[];
} {
  const all = invoice.references ?? [];
  const first = (type: Reference["type"]) => all.find((reference) => reference.type === type);
  const order = first("order");
  const despatchAdvice = first("despatchAdvice");
  const contract = first("contract");
  const placed = new Set([order, despatchAdvice, contract]);
  return {
    order,
    despatchAdvice,
    contract,
    corrected: all.filter((reference) => reference.type === "invoice"),
    others: all
      .filter((reference) => reference.type !== "invoice" && !placed.has(reference))
      .map(({ type, value, label }) => ({ id: value, description: label ?? DOCUMENTS[type] })),
  };
}

/** The date part of a moment: EN 16931 dates have no time. */
export const dateOf = (moment: string): string => moment.slice(0, 10);

export interface Totals {
  readonly lines: bigint;
  readonly allowances: bigint;
  readonly charges: bigint;
  readonly net: bigint;
  readonly tax: bigint;
  readonly gross: bigint;
  readonly prepaid: bigint;
  readonly rounding: bigint;
  readonly payable: bigint;
}
