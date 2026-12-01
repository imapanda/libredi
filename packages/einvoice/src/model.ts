import type { Adjustment, Invoice, Party, Tax, TaxCategory } from "@libredi/contracts/canonical/v1";

export type { Invoice };

export type EInvoiceErrorCode =
  | "AMOUNT_PRECISION"
  | "TOTALS_MISMATCH"
  | "MISSING_COUNTRY"
  | "MISSING_TAX"
  | "MISSING_EXEMPTION_REASON"
  | "MISSING_PAYMENT_TERMS";

/** An invoice that would not be a valid EN 16931 invoice, said before any XML is written. */
export class EInvoiceError extends Error {
  override readonly name = "EInvoiceError";
  readonly code: EInvoiceErrorCode;
  /** Where, as a path in the canonical invoice, such as `lines[2].lineAmount`. */
  readonly path: string;
  /** The EN 16931 business rule it breaks, such as `BR-CO-10`, when there is one. */
  readonly rule: string | undefined;

  constructor(code: EInvoiceErrorCode, path: string, message: string, rule?: string) {
    super(`${path}: ${message}${rule === undefined ? "" : ` (${rule})`}`);
    this.code = code;
    this.path = path;
    this.rule = rule;
  }
}

/** `text` without the zeros at its end, without a regular expression that could backtrack. */
function trimZeros(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "0") end--;
  return text.slice(0, end);
}

/** An amount in cents, from a canonical decimal with at most two decimals (BR-DEC). */
export function cents(value: string, path: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (match === null)
    throw new EInvoiceError("AMOUNT_PRECISION", path, `${value} is not a decimal`);
  const fraction = trimZeros(match[3] ?? "");
  if (fraction.length > 2) {
    throw new EInvoiceError(
      "AMOUNT_PRECISION",
      path,
      `${value} has more than two decimals; EN 16931 amounts have at most two`,
      "BR-DEC",
    );
  }
  const whole = BigInt(match[2] as string) * 100n + BigInt(fraction.padEnd(2, "0") || "0");
  return match[1] === "-" ? -whole : whole;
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

/** The exemption reason of a category: the given one, a standard one, or an error for `exempt`. */
export function exemptionReason(
  category: TaxCategory,
  given: string | undefined,
  path: string,
): string | undefined {
  if (category === "standard" || category === "zero") return undefined;
  const reason = given ?? DEFAULT_EXEMPTION[category];
  if (reason === undefined) {
    throw new EInvoiceError(
      "MISSING_EXEMPTION_REASON",
      path,
      "an exempt tax category needs its exemption reason (the article of law), in exemptionReason",
      "BR-E-10",
    );
  }
  return reason;
}

/** The rate of a category: none for `notSubject`, 0 for the zero-rated ones, the given one otherwise. */
export function rate(tax: Tax): string | undefined {
  if (tax.category === "notSubject") return undefined;
  if (tax.category === "standard") return number(tax.rate ?? "0");
  return "0";
}

/**
 * Units: EN 16931 takes UN/ECE Recommendation 20 and 21 codes. EDIFACT messages often carry codes
 * of their own list (6411) that are not in Recommendation 20; the common ones are translated.
 */
const UNITS: Record<string, string> = {
  PCE: "H87",
  PCS: "H87",
  NAR: "H87",
  PK: "XPK",
  CT: "XCT",
  BX: "XBX",
  PL: "XPX",
};
export const unit = (code: string | undefined): string =>
  code === undefined ? "C62" : (UNITS[code] ?? code);

/** Identifier schemes (ISO 6523 ICD) of the party identifiers EN 16931 knows. */
export const ICD: Record<string, string> = { gln: "0088", siren: "0002", siret: "0009" };

export const vatOf = (party: Party): string | undefined =>
  party.identifiers?.find((identifier) => identifier.scheme === "vat")?.value;

/** The legal registration of a party (SIREN or SIRET), with its scheme. */
export function legalIdOf(party: Party): { id: string; scheme: string } | undefined {
  for (const scheme of ["siren", "siret"]) {
    const found = party.identifiers?.find((identifier) => identifier.scheme === scheme);
    if (found !== undefined) return { id: found.value, scheme: ICD[scheme] as string };
  }
  return undefined;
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
  readonly payable: bigint;
}

const sum = (values: readonly bigint[]) => values.reduce((a, b) => a + b, 0n);

function checkAdjustment(adjustment: Adjustment, path: string, needsTax: boolean): void {
  cents(adjustment.amount, `${path}.amount`);
  if (needsTax && adjustment.tax === undefined) {
    throw new EInvoiceError(
      "MISSING_TAX",
      `${path}.tax`,
      "a discount or charge on the whole invoice needs its tax category",
      adjustment.kind === "allowance" ? "BR-32" : "BR-37",
    );
  }
}

/**
 * Checks what EN 16931 requires of the canonical invoice and computes its totals: amounts with two
 * decimals, the country of the seller and the buyer, the tax of the document adjustments, and that
 * the totals add up (BR-CO-10, 13, 14, 15, 16). Throws an {@link EInvoiceError} that names the
 * place and the rule.
 */
export function checkInvoice(invoice: Invoice): Totals {
  for (const role of ["supplier", "buyer"] as const) {
    if (invoice.parties[role].address?.country === undefined) {
      throw new EInvoiceError(
        "MISSING_COUNTRY",
        `parties.${role}.address.country`,
        `the ${role === "supplier" ? "seller" : "buyer"}'s country is required`,
        role === "supplier" ? "BR-9" : "BR-11",
      );
    }
  }
  const lines = invoice.lines.map((line, i) => {
    for (const [j, adjustment] of (line.adjustments ?? []).entries()) {
      checkAdjustment(adjustment, `lines[${i}].adjustments[${j}]`, false);
    }
    return cents(line.lineAmount, `lines[${i}].lineAmount`);
  });
  const adjustments = invoice.adjustments ?? [];
  for (const [i, adjustment] of adjustments.entries())
    checkAdjustment(adjustment, `adjustments[${i}]`, true);
  const allowances = sum(
    adjustments
      .filter((a) => a.kind === "allowance")
      .map((a, i) => cents(a.amount, `adjustments[${i}].amount`)),
  );
  const charges = sum(
    adjustments
      .filter((a) => a.kind === "charge")
      .map((a, i) => cents(a.amount, `adjustments[${i}].amount`)),
  );
  const totals: Totals = {
    lines: sum(lines),
    allowances,
    charges,
    net: cents(invoice.totals.netTotal, "totals.netTotal"),
    tax: cents(invoice.totals.taxTotal, "totals.taxTotal"),
    gross: cents(invoice.totals.grossTotal, "totals.grossTotal"),
    prepaid:
      invoice.totals.prepaidAmount === undefined
        ? 0n
        : cents(invoice.totals.prepaidAmount, "totals.prepaidAmount"),
    payable: cents(invoice.totals.payableAmount, "totals.payableAmount"),
  };
  const subtotals = invoice.taxSubtotals.map((subtotal, i) => {
    cents(subtotal.taxableAmount, `taxSubtotals[${i}].taxableAmount`);
    exemptionReason(
      subtotal.category,
      subtotal.exemptionReason,
      `taxSubtotals[${i}].exemptionReason`,
    );
    return cents(subtotal.taxAmount, `taxSubtotals[${i}].taxAmount`);
  });
  const check = (path: string, what: string, expected: bigint, given: bigint, rule: string) => {
    if (expected !== given) {
      throw new EInvoiceError(
        "TOTALS_MISMATCH",
        path,
        `${what} is ${amount(expected)}, not the ${amount(given)} given`,
        rule,
      );
    }
  };
  check(
    "totals.netTotal",
    "the sum of the lines minus the discounts plus the charges",
    totals.lines - allowances + charges,
    totals.net,
    "BR-CO-13",
  );
  check("totals.taxTotal", "the sum of the tax subtotals", sum(subtotals), totals.tax, "BR-CO-14");
  check(
    "totals.grossTotal",
    "the net total plus the tax",
    totals.net + totals.tax,
    totals.gross,
    "BR-CO-15",
  );
  check(
    "totals.payableAmount",
    "the gross total minus what was prepaid",
    totals.gross - totals.prepaid,
    totals.payable,
    "BR-CO-16",
  );
  if (
    totals.payable > 0n &&
    invoice.payment?.dueDate === undefined &&
    invoice.payment?.terms === undefined
  ) {
    throw new EInvoiceError(
      "MISSING_PAYMENT_TERMS",
      "payment",
      "an amount is due: give the due date or the payment terms",
      "BR-CO-25",
    );
  }
  return totals;
}
