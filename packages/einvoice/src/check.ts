import type { Adjustment, Invoice, Tax, TaxCategory } from "@libredi/contracts/canonical/v1";
import { isCountry, isCurrency, unitCode } from "./codes.ts";
import {
  amount,
  CATEGORY,
  cents,
  type Exact,
  isBlank,
  itemName,
  legalIdOf,
  number,
  Problems,
  readCents,
  readExact,
  sameParty,
  type Totals,
  vatOf,
} from "./model.ts";
import { checkSize } from "./size.ts";
import { hasForbidden } from "./xml.ts";

/*
 * A part of what EN 16931 requires of an invoice, checked on the canonical document before any XML
 * is written: the data it must hold and the amounts that must agree. Nothing runs the official
 * validation artefacts when a message is processed (they run in the CI, on sample invoices), and
 * only the rules named here are written again: an invoice that passes them may still break another.
 */

/** How the rules of a VAT category are named: `BR-S-08`, `BR-IC-02`... */
const RULE: Record<TaxCategory, string> = {
  standard: "BR-S",
  zero: "BR-Z",
  exempt: "BR-E",
  reverseCharge: "BR-AE",
  intraCommunity: "BR-IC",
  export: "BR-G",
  notSubject: "BR-O",
};

const sum = (values: readonly bigint[]) => values.reduce((a, b) => a + b, 0n);

const all = <T>(values: readonly (T | undefined)[]): values is readonly T[] =>
  !values.includes(undefined);

/** What the lines and the adjustments of one category and rate add up to. */
interface Group {
  readonly category: TaxCategory;
  readonly rate: string | undefined;
  total: bigint;
}

/** Only the standard category has several rates: the others have one subtotal each. */
const rateOf = (tax: Tax) =>
  tax.category === "standard" && tax.rate !== undefined ? number(tax.rate) : undefined;
const keyOf = (tax: Tax) => `${tax.category}:${rateOf(tax) ?? ""}`;
const nameOf = (tax: Tax) => {
  const rate = rateOf(tax);
  return `VAT category ${CATEGORY[tax.category]}${rate === undefined ? "" : ` at ${rate} %`}`;
};

/** `base` cents at `rate` percent, to the cent, half a cent up. */
function taxOf(base: bigint, rate: string): bigint {
  const [whole = "0", fraction = ""] = rate.split(".");
  const scale = 10n ** BigInt(fraction.length) * 100n;
  const product = (base < 0n ? -base : base) * BigInt(whole + fraction);
  const rounded = (product * 2n + scale) / (scale * 2n);
  return base < 0n ? -rounded : rounded;
}

const abs = (value: bigint) => (value < 0n ? -value : value);

/** The decimals a price shows at least: 12 and 12.0 are 12.00. */
const PRICE_DECIMALS = 2;

/**
 * Whether an amount, in cents and before the discounts and charges of the line, is the quantity
 * times the price. Partners send a price with the decimals their system shows, and an amount
 * computed with more: a price is taken as rounded to the decimals it has, two at least, and the
 * amount may be a cent away from what such a price gives. So the room grows with the quantity, half
 * a cent per unit for a price of two decimals: what this finds is a price that is for something
 * else, such as a hundred units, or a discount counted twice, not a cent lost on a line.
 */
function explains(given: bigint, quantity: Exact, price: Exact, basis: Exact): boolean {
  const power = (n: number) => 10n ** BigInt(n);
  const scale = Math.max(price.scale, PRICE_DECIMALS);
  const units = price.units * power(scale - price.scale);
  // Everything times twice the denominator of quantity * price / basis, so that nothing is divided.
  const denominator = 2n * power(quantity.scale + scale) * basis.units;
  const exact = 2n * 100n * quantity.units * units * power(basis.scale);
  const halfUnitOfPrice = 100n * abs(quantity.units) * power(basis.scale);
  return abs(given * denominator - exact) <= halfUnitOfPrice + denominator;
}

/**
 * The totals of an invoice, and its problems against the rules of EN 16931 checked here, added to
 * `problems` in the order of the document: the same invoice always gives the same first one. The
 * totals are undefined when one of its amounts cannot be read. `units` are codes to take as they
 * are, besides those known here: those that a format gives.
 */
export function checkEn16931(
  invoice: Invoice,
  problems: Problems,
  units: readonly string[] = [],
): Totals | undefined {
  if (!checkSize(invoice, problems)) return undefined;
  const add = problems.add.bind(problems);
  let unreadable = false;
  const read = (value: string, path: string): bigint | undefined => {
    const found = readCents(value);
    if (typeof found === "bigint") return found;
    unreadable = true;
    add("AMOUNT_PRECISION", path, found, "BR-DEC");
    return undefined;
  };

  /** A quantity or a price, which has as many decimals as its sender wants. */
  const readNumber = (value: string, path: string): Exact | undefined => {
    const found = readExact(value);
    if (found === undefined) {
      unreadable = true;
      add("AMOUNT_PRECISION", path, `${value.slice(0, 32)} is not a decimal`);
    }
    return found;
  };

  const { supplier, buyer, shipTo } = invoice.parties;
  const adjustments = (invoice.adjustments ?? []).map((a, i) => ({
    ...a,
    path: `adjustments[${i}]`,
  }));
  const categories = new Set<TaxCategory>();
  for (const { tax } of invoice.lines) categories.add(tax.category);
  for (const { tax } of adjustments) if (tax !== undefined) categories.add(tax.category);
  for (const { category } of invoice.taxSubtotals) categories.add(category);
  const first = (...wanted: TaxCategory[]) => wanted.find((category) => categories.has(category));

  if (!isCurrency(invoice.currency)) {
    add(
      "INVALID_CURRENCY",
      "currency",
      `${invoice.currency} is not the code of a currency (ISO 4217)`,
      "BR-CL-04",
    );
  }
  const inCountry = (role: "supplier" | "buyer" | "shipTo") => {
    const country = invoice.parties[role]?.address?.country;
    if (country === undefined || isCountry(country)) return;
    add(
      "INVALID_COUNTRY",
      `parties.${role}.address.country`,
      `${country} is not the code of a country (ISO 3166-1, such as GB and not UK)`,
      "BR-CL-14",
    );
  };

  // In a text, a character that XML cannot carry becomes a space. A number would become another one.
  const identifier = (value: string | undefined, path: string) => {
    if (value === undefined || !hasForbidden(value)) return;
    add(
      "FORBIDDEN_CHARACTER",
      path,
      "a number has a control character, which an electronic invoice cannot hold",
    );
  };
  identifier(invoice.documentNumber, "documentNumber");
  for (const [i, { value }] of (invoice.references ?? []).entries()) {
    identifier(value, `references[${i}].value`);
  }
  for (const role of ["supplier", "buyer", "shipTo"] as const) {
    for (const [i, { value }] of (invoice.parties[role]?.identifiers ?? []).entries()) {
      identifier(value, `parties.${role}.identifiers[${i}].value`);
    }
  }

  // The parties: who they are, where they are, and how the tax administration knows them.
  for (const [role, party, name, country] of [
    ["supplier", supplier, "BR-06", "BR-09"],
    ["buyer", buyer, "BR-07", "BR-11"],
  ] as const) {
    const who = role === "supplier" ? "seller" : "buyer";
    if (isBlank(party.name)) {
      add("MISSING_NAME", `parties.${role}.name`, `the ${who}'s name is required`, name);
    }
    if (party.address?.country === undefined) {
      add(
        "MISSING_COUNTRY",
        `parties.${role}.address.country`,
        `the ${who}'s country is required`,
        country,
      );
    }
    inCountry(role);
    const vat = vatOf(party);
    // Greece has EL here: the rule says so, and the official artefacts 1.3.17 only know GR.
    if (vat !== undefined && !isCountry(vat.slice(0, 2)) && !vat.startsWith("EL")) {
      add(
        "INVALID_VAT_ID",
        `parties.${role}.identifiers`,
        `the ${who}'s VAT number starts with the two letters of its country`,
        "BR-CO-09",
      );
    }
    if (vat !== undefined && categories.has("notSubject")) {
      add(
        "VAT_ID_NOT_ALLOWED",
        `parties.${role}.identifiers`,
        `an invoice not subject to VAT gives no VAT number, and this one gives the ${who}'s`,
        "BR-O-02",
      );
    }
  }
  const { invoicee } = invoice.parties;
  if (invoicee !== undefined && !sameParty(buyer, invoicee)) {
    add(
      "CUSTOMER_AMBIGUOUS",
      "parties.invoicee",
      "the invoice names an invoicee that is not its buyer, and an electronic invoice has one customer: the data of the format says which (customer: buyer or invoicee)",
    );
  }
  if (
    supplier.gln === undefined &&
    legalIdOf(supplier) === undefined &&
    vatOf(supplier) === undefined
  ) {
    add(
      "MISSING_SELLER_ID",
      "parties.supplier",
      "the seller needs an identifier: its GLN, its SIREN or SIRET, or its VAT number",
      "BR-CO-26",
    );
  }
  const taxed = first("standard", "zero", "exempt", "reverseCharge", "intraCommunity", "export");
  if (taxed !== undefined && vatOf(supplier) === undefined) {
    add(
      "MISSING_VAT_ID",
      "parties.supplier.identifiers",
      "the seller's VAT number is required",
      `${RULE[taxed]}-02`,
    );
  }
  if (categories.has("intraCommunity") && vatOf(buyer) === undefined) {
    add(
      "MISSING_VAT_ID",
      "parties.buyer.identifiers",
      "the buyer's VAT number is required for an intra-Community supply",
      "BR-IC-02",
    );
  } else if (
    categories.has("reverseCharge") &&
    vatOf(buyer) === undefined &&
    legalIdOf(buyer) === undefined
  ) {
    add(
      "MISSING_VAT_ID",
      "parties.buyer.identifiers",
      "the buyer's VAT number, or its SIREN or SIRET, is required for a reverse charge",
      "BR-AE-02",
    );
  }

  // The delivery.
  const intraCommunity = categories.has("intraCommunity");
  if (intraCommunity && invoice.deliveryDate === undefined) {
    add(
      "MISSING_DELIVERY_DATE",
      "deliveryDate",
      "the delivery date is required for an intra-Community supply",
      "BR-IC-11",
    );
  }
  if (shipTo?.address?.country === undefined && (intraCommunity || shipTo?.address !== undefined)) {
    add(
      "MISSING_COUNTRY",
      "parties.shipTo.address.country",
      "the country of the delivery address is required",
      intraCommunity ? "BR-IC-12" : "BR-57",
    );
  }

  inCountry("shipTo");

  // The lines and the adjustments, added up by category and rate.
  const groups = new Map<string, Group>();
  const count = (tax: Tax, value: bigint | undefined) => {
    if (value === undefined) return;
    const group = groups.get(keyOf(tax)) ?? {
      category: tax.category,
      rate: rateOf(tax),
      total: 0n,
    };
    group.total += value;
    groups.set(keyOf(tax), group);
  };
  const needsRate = (tax: Tax, path: string, rule: string) => {
    const zero = /^[0.]*$/.test(tax.rate ?? "");
    if (tax.category === "standard" && zero) {
      add("MISSING_TAX_RATE", path, "a standard rate is above zero", rule);
    } else if (tax.category !== "standard" && !zero) {
      // The invoice would say 0 %: a rate given next to such a category is not dropped unsaid.
      add(
        "TAX_RATE_NOT_ALLOWED",
        path,
        `VAT category ${CATEGORY[tax.category]} has no rate but zero, and this one gives ${number(tax.rate ?? "").slice(0, 20)}`,
        `${RULE[tax.category]}-05`,
      );
    }
  };
  const net = invoice.lines.map((line, i) => {
    const own = (line.adjustments ?? []).map((adjustment, j) => {
      const value = read(adjustment.amount, `lines[${i}].adjustments[${j}].amount`);
      return adjustment.kind === "charge" || value === undefined ? value : -value;
    });
    if (itemName(line) === undefined) {
      add("MISSING_ITEM_NAME", `lines[${i}].product`, "the name of the item is required", "BR-25");
    }
    identifier(line.product.supplierItemId, `lines[${i}].product.supplierItemId`);
    identifier(line.product.buyerItemId, `lines[${i}].product.buyerItemId`);
    const { unit } = line.quantity;
    if (unit !== undefined && unitCode(unit) === undefined && !units.includes(unit)) {
      add(
        "INVALID_UNIT",
        `lines[${i}].quantity.unit`,
        `${unit} is not one of the units known here: the data of the format says which code of UN/ECE Recommendations 20 and 21 to write for it (units)`,
        "BR-CL-23",
      );
    }
    needsRate(line.tax, `lines[${i}].tax.rate`, "BR-S-05");
    const value = read(line.lineAmount, `lines[${i}].lineAmount`);
    count(line.tax, value);
    const { amount: price, basisQuantity: basis } = line.unitPrice;
    const exact = {
      quantity: readNumber(line.quantity.value, `lines[${i}].quantity.value`),
      price: readNumber(price, `lines[${i}].unitPrice.amount`),
      basis: readNumber(basis ?? "1", `lines[${i}].unitPrice.basisQuantity`),
    };
    if (exact.basis?.units === 0n) {
      add(
        "LINE_AMOUNT_MISMATCH",
        `lines[${i}].unitPrice.basisQuantity`,
        "a price is for a quantity above zero",
      );
    } else if (
      value !== undefined &&
      exact.quantity !== undefined &&
      exact.price !== undefined &&
      exact.basis !== undefined &&
      all(own) &&
      !explains(value - sum(own), exact.quantity, exact.price, exact.basis)
    ) {
      add(
        "LINE_AMOUNT_MISMATCH",
        `lines[${i}].lineAmount`,
        `the quantity times the price${own.length > 0 ? ", with the discounts and charges of the line," : ""} does not give the ${amount(value)} given`,
      );
    }
    return value;
  });
  const amounts: Record<Adjustment["kind"], bigint[]> = { allowance: [], charge: [] };
  for (const { kind, amount: given, tax, path } of adjustments) {
    const value = read(given, `${path}.amount`);
    if (value !== undefined) amounts[kind].push(value);
    if (tax === undefined) {
      add(
        "MISSING_TAX",
        `${path}.tax`,
        "a discount or charge on the whole invoice needs its tax category",
        kind === "allowance" ? "BR-32" : "BR-37",
      );
      continue;
    }
    needsRate(tax, `${path}.tax.rate`, kind === "allowance" ? "BR-S-06" : "BR-S-07");
    count(tax, value === undefined || kind === "charge" ? value : -value);
  }

  // The tax subtotals: one per category and rate, over the amounts they are for.
  const before = problems.count;
  const seen = new Set<string>();
  const subtotals = invoice.taxSubtotals.map((subtotal, i) => {
    const path = `taxSubtotals[${i}]`;
    read(subtotal.taxableAmount, `${path}.taxableAmount`);
    const tax = read(subtotal.taxAmount, `${path}.taxAmount`);
    if (subtotal.category === "exempt" && subtotal.exemptionReason === undefined) {
      add(
        "MISSING_EXEMPTION_REASON",
        `${path}.exemptionReason`,
        "an exempt tax category needs its exemption reason (the article of law), in exemptionReason",
        "BR-E-10",
      );
    }
    needsRate(subtotal, `${path}.rate`, "BR-48");
    if (
      subtotal.exemptionReason !== undefined &&
      (subtotal.category === "standard" || subtotal.category === "zero")
    ) {
      add(
        "EXEMPTION_REASON_NOT_ALLOWED",
        `${path}.exemptionReason`,
        `${nameOf(subtotal)} is no exemption, and this one gives the reason of one`,
        `${RULE[subtotal.category]}-10`,
      );
    }
    const key = keyOf(subtotal);
    if (seen.has(key)) {
      add(
        "TOTALS_MISMATCH",
        path,
        `${nameOf(subtotal)} has one subtotal, and this is another`,
        `${RULE[subtotal.category]}-${subtotal.category === "standard" ? "08" : "01"}`,
      );
    }
    seen.add(key);
    return tax;
  });
  // Said only when every amount above was read: a sum of what is missing would say nothing.
  if (problems.count === before && !unreadable) {
    for (const [i, subtotal] of invoice.taxSubtotals.entries()) {
      const path = `taxSubtotals[${i}]`;
      const taxable = cents(subtotal.taxableAmount, path);
      const tax = cents(subtotal.taxAmount, path);
      const expected = groups.get(keyOf(subtotal))?.total;
      if (expected !== taxable) {
        add(
          "TOTALS_MISMATCH",
          `${path}.taxableAmount`,
          expected === undefined
            ? `no line, discount or charge is of ${nameOf(subtotal)}`
            : `the lines, discounts and charges of ${nameOf(subtotal)} add up to ${amount(expected)}, not the ${amount(taxable)} given`,
          `${RULE[subtotal.category]}-08`,
        );
      }
      const computed = taxOf(taxable, rateOf(subtotal) ?? "0");
      const gap = computed < tax ? tax - computed : computed - tax;
      // The official rules take less than one unit of the currency between the two, which leaves
      // room for a tax added up line by line; a category without tax has none at all.
      if (subtotal.category === "standard" ? gap >= 100n : tax !== 0n) {
        add(
          "TOTALS_MISMATCH",
          `${path}.taxAmount`,
          subtotal.category === "standard"
            ? `${nameOf(subtotal)} of ${amount(taxable)} is ${amount(computed)}, not the ${amount(tax)} given`
            : `${nameOf(subtotal)} has no tax, and this one gives ${amount(tax)}`,
          `${RULE[subtotal.category]}-09`,
        );
      }
    }
    for (const [key, group] of groups) {
      if (seen.has(key)) continue;
      const tax: Tax = { category: group.category, ...(group.rate && { rate: group.rate }) };
      add(
        "TOTALS_MISMATCH",
        "taxSubtotals",
        `no tax subtotal is of ${nameOf(tax)}, which a line, a discount or a charge is of`,
        // Standard has a subtotal per rate (08), the others one of their category (01).
        `${RULE[group.category]}-${group.category === "standard" ? "08" : "01"}`,
      );
    }
  }
  if (categories.has("notSubject") && categories.size > 1) {
    add(
      "TAX_CATEGORIES_MIXED",
      "taxSubtotals",
      "an invoice not subject to VAT has no line, discount, charge or subtotal of another category",
      "BR-O-11",
    );
  }

  if (invoice.accountingTax !== undefined) {
    read(invoice.accountingTax.taxTotal, "accountingTax.taxTotal");
    if (!isCurrency(invoice.accountingTax.currency)) {
      add(
        "INVALID_CURRENCY",
        "accountingTax.currency",
        `${invoice.accountingTax.currency} is not the code of a currency (ISO 4217)`,
        "BR-CL-05",
      );
    }
    if (invoice.accountingTax.currency === invoice.currency) {
      // BR-CO-15 is about the gross total: the artefacts take the two taxes of the one currency for it.
      add(
        "ACCOUNTING_CURRENCY",
        "accountingTax.currency",
        "the tax is given a second time in the currency it is accounted for only when that is another one",
        "BR-CO-15",
      );
    }
  }

  // The totals of the invoice.
  const total = (name: keyof Invoice["totals"]) => {
    const value = invoice.totals[name];
    return value === undefined ? 0n : read(value, `totals.${name}`);
  };
  const given = {
    net: total("netTotal"),
    tax: total("taxTotal"),
    gross: total("grossTotal"),
    prepaid: total("prepaidAmount"),
    rounding: total("roundingAmount"),
    payable: total("payableAmount"),
  };
  const check = (path: string, what: string, expected: bigint, found: bigint, rule: string) => {
    if (expected === found) return;
    add(
      "TOTALS_MISMATCH",
      path,
      `${what} is ${amount(expected)}, not the ${amount(found)} given`,
      rule,
    );
  };
  const allowances = sum(amounts.allowance);
  const charges = sum(amounts.charge);
  if (
    all(net) &&
    given.net !== undefined &&
    amounts.allowance.length + amounts.charge.length === adjustments.length
  ) {
    check(
      "totals.netTotal",
      "the sum of the lines minus the discounts plus the charges",
      sum(net) - allowances + charges,
      given.net,
      "BR-CO-13",
    );
  }
  if (all(subtotals) && given.tax !== undefined) {
    check("totals.taxTotal", "the sum of the tax subtotals", sum(subtotals), given.tax, "BR-CO-14");
  }
  if (given.net !== undefined && given.tax !== undefined && given.gross !== undefined) {
    check(
      "totals.grossTotal",
      "the net total plus the tax",
      given.net + given.tax,
      given.gross,
      "BR-CO-15",
    );
  }
  if (
    given.gross !== undefined &&
    given.prepaid !== undefined &&
    given.rounding !== undefined &&
    given.payable !== undefined
  ) {
    check(
      "totals.payableAmount",
      given.rounding === 0n
        ? "the gross total minus what was prepaid"
        : "the gross total minus what was prepaid, rounded",
      given.gross - given.prepaid + given.rounding,
      given.payable,
      "BR-CO-16",
    );
  }
  // Of an invoice: what a credit note gives back has no day to be paid by.
  if (
    invoice.invoiceKind === "invoice" &&
    given.payable !== undefined &&
    given.payable > 0n &&
    invoice.payment?.dueDate === undefined &&
    invoice.payment?.terms === undefined
  ) {
    add(
      "MISSING_PAYMENT_TERMS",
      "payment",
      "an amount is due: give the due date or the payment terms",
      "BR-CO-25",
    );
  }

  if (unreadable) return undefined;
  return {
    lines: sum(net as bigint[]),
    allowances,
    charges,
    net: given.net as bigint,
    tax: given.tax as bigint,
    gross: given.gross as bigint,
    prepaid: given.prepaid as bigint,
    rounding: given.rounding as bigint,
    payable: given.payable as bigint,
  };
}

/** Adds to `problems` what the syntax CII D16B has no place for, where EN 16931 and UBL have one. */
export function checkCii(invoice: Invoice, problems: Problems): void {
  const corrected = (invoice.references ?? []).filter(({ type }) => type === "invoice").length;
  if (corrected > 1) {
    problems.add(
      "CORRECTED_INVOICES_NOT_WRITABLE",
      "references",
      `a credit note in CII names one corrected invoice, and this one corrects ${corrected}: write it in UBL, which names them all`,
    );
  }
}

/**
 * The totals of an invoice that passes {@link checkEn16931}. Throws an {@link EInvoiceError} that
 * lists the problems, each with its code, its place and its rule.
 */
export function checkInvoice(invoice: Invoice): Totals {
  const problems = new Problems();
  const totals = checkEn16931(invoice, problems);
  problems.refuse();
  return totals as Totals;
}
