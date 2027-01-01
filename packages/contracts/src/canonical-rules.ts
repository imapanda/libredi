import type { Adjustment, DespatchAdvice, Invoice, Tax } from "./generated/canonical-v1.ts";

/*
 * What a JSON Schema cannot say of a canonical document: that its parts agree. The check of a
 * document (`./canonical-check.ts`) runs the rules of its type once it is valid against its schema,
 * and gives a problem of the same shape, with the name of the rule.
 *
 * Amounts are decimals written as text: they are added as whole numbers of their smallest unit,
 * never as binary floats. Each rule reads the document once, whatever its size, and stops at the
 * first disagreement.
 */

/** A disagreement: its place, the rule by its name, and the end of the sentence "it ...". */
export interface Disagreement {
  readonly path: string;
  readonly rule: string;
  readonly message: string;
}

/** An exact decimal: `units` divided by ten to the power `scale`, which is {@link CENTS} at least. */
interface Exact {
  readonly units: bigint;
  readonly scale: number;
}

/** The decimals an amount is rounded to: those of most currencies. */
const CENTS = 2;

const ZERO: Exact = { units: 0n, scale: CENTS };

/**
 * A decimal of the schema as an exact number, in cents unless it is finer: so that the amounts of
 * a document, which mostly have two decimals, are added without being scaled. The schema bounds
 * its length, and with it the cost of what follows.
 */
function exact(text: string): Exact {
  const point = text.indexOf(".");
  if (point < 0) return { units: BigInt(text) * 100n, scale: CENTS };
  let end = text.length;
  while (end - point - 1 > CENTS && text[end - 1] === "0") end--;
  const scale = Math.max(CENTS, end - point - 1);
  const units = BigInt(text.slice(0, point) + text.slice(point + 1, end));
  return { units: end - point - 1 === 1 ? units * 10n : units, scale };
}

const raised = ({ units, scale }: Exact, to: number): bigint =>
  scale === to ? units : units * 10n ** BigInt(to - scale);

function plus(a: Exact, b: Exact, sign: 1n | -1n = 1n): Exact {
  const scale = Math.max(a.scale, b.scale);
  const right = raised(b, scale);
  return { units: raised(a, scale) + (sign === 1n ? right : -right), scale };
}

const size = ({ units, scale }: Exact): Exact => ({ units: units < 0n ? -units : units, scale });
const over = (a: Exact, b: Exact): boolean => plus(a, b, -1n).units > 0n;
const isWhole = ({ units, scale }: Exact): boolean => units % 10n ** BigInt(scale) === 0n;

/** An exact number as a person reads an amount: two decimals, or more where it has them. */
function written(value: Exact): string {
  const digits = size(value)
    .units.toString()
    .padStart(value.scale + 1, "0");
  const whole = digits.slice(0, -value.scale);
  let fraction = digits.slice(-value.scale);
  while (fraction.length > CENTS && fraction.endsWith("0")) fraction = fraction.slice(0, -1);
  return `${value.units < 0n ? "-" : ""}${whole}.${fraction}`;
}

/**
 * Amounts added up, with how far from the sum a total may be. Amounts of two decimals at most are
 * added exactly. Each finer one (a line of 12.3456) may have been rounded to the cent before its
 * sender added it, and so may the total: half a cent each.
 */
class Sum {
  #total = ZERO;
  #finer = 0n;

  add(value: Exact, sign: 1n | -1n = 1n): this {
    if (value.scale > CENTS) this.#finer++;
    this.#total = plus(this.#total, value, sign);
    return this;
  }

  /** What `given` says instead of the sum, or null when it agrees. */
  refuses(given: string): string | null {
    const value = exact(given);
    const margin: Exact =
      this.#finer === 0n ? ZERO : { units: 5n * (this.#finer + 1n), scale: CENTS + 1 };
    return over(size(plus(value, this.#total, -1n)), margin) ? written(this.#total) : null;
  }
}

/**
 * A tax category and its rate, as two documents that mean the same write them: 5.50 is 5.5, and a
 * category without tax has the rate 0 whether it is written or not. Null for a standard rate that
 * is not given: nothing says which one it is.
 */
function rateOf(tax: Tax): string | null {
  if (tax.rate === undefined)
    return tax.category === "standard" ? null : `${tax.category} 0/${CENTS}`;
  const { units, scale } = exact(tax.rate);
  return `${tax.category} ${units}/${scale}`;
}

const shownTax = (tax: Tax): string =>
  tax.rate === undefined ? tax.category : `${tax.category} at ${tax.rate} %`;

/** What an invoice taxes at one rate: the lines and adjustments of that rate, added up. */
interface Taxed {
  readonly sum: Sum;
  /** How many amounts: a sender may have rounded the tax of each. */
  count: number;
  /** The first place of that rate, to point at when no subtotal has it. */
  readonly path: string;
  readonly tax: Tax;
}

/** How far from its base times its rate a tax may be, and why it is not. */
function refusedTax(
  taxableAmount: string,
  taxAmount: string,
  rate: string,
  count: number,
  cents: number,
): string | null {
  const base = exact(taxableAmount);
  const percent = exact(rate);
  const due: Exact = { units: base.units * percent.units, scale: base.scale + percent.scale + 2 };
  // Half a unit for each amount whose tax was rounded before it was added, and for the total.
  const margin: Exact = { units: 5n * BigInt(count + 1), scale: cents + 1 };
  return over(size(plus(exact(taxAmount), due, -1n)), margin) ? written(due) : null;
}

const signOf = (adjustment: Adjustment): 1n | -1n => (adjustment.kind === "charge" ? 1n : -1n);

/** The totals of an invoice against its lines, and its tax per rate against the lines' rates. */
function invoiceDisagreement(invoice: Invoice): Disagreement | null {
  const { lines, adjustments = [], taxSubtotals, totals } = invoice;
  const net = new Sum();
  const taxed = new Map<string, Taxed>();
  // The same, by category and by rate as written: a document writes few, for all its lines.
  const asWritten = new Map<string, Map<string | undefined, Taxed>>();
  // Whether every amount says its rate: if one does not, the base of a rate is not known.
  let attributed = true;
  const add = (
    of: Tax | undefined,
    amount: string,
    sign: 1n | -1n,
    list: "lines" | "adjustments",
    index: number,
  ) => {
    const value = exact(amount);
    net.add(value, sign);
    if (of === undefined) {
      attributed = false;
      return;
    }
    let found = asWritten.get(of.category)?.get(of.rate);
    if (found === undefined) {
      const rate = rateOf(of);
      if (rate === null) {
        attributed = false;
        return;
      }
      found = taxed.get(rate) ?? {
        sum: new Sum(),
        count: 0,
        path: `${list}[${index}].tax`,
        tax: of,
      };
      taxed.set(rate, found);
      const rates = asWritten.get(of.category) ?? new Map<string | undefined, Taxed>();
      asWritten.set(of.category, rates.set(of.rate, found));
    }
    found.sum.add(value, sign);
    found.count++;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line !== undefined) add(line.tax, line.lineAmount, 1n, "lines", i);
  }
  for (const [i, adjustment] of adjustments.entries()) {
    add(adjustment.tax, adjustment.amount, signOf(adjustment), "adjustments", i);
  }

  const netTotal = net.refuses(totals.netTotal);
  if (netTotal !== null) {
    return {
      path: "totals.netTotal",
      rule: "netTotal",
      message: `it is ${totals.netTotal}, and the lines, less the discounts, plus the charges, make ${netTotal}`,
    };
  }

  // A currency without decimals, such as the CFP franc, rounds its taxes to the unit.
  const amounts = [totals.netTotal, totals.taxTotal, totals.grossTotal];
  for (const { taxableAmount, taxAmount } of taxSubtotals) amounts.push(taxableAmount, taxAmount);
  const cents = amounts.every((amount) => isWhole(exact(amount))) ? 0 : CENTS;

  const taxTotal = new Sum();
  const rates = new Map<string, number>();
  for (const [i, subtotal] of taxSubtotals.entries()) {
    const at = `taxSubtotals[${i}]`;
    taxTotal.add(exact(subtotal.taxAmount));
    const rate = rateOf(subtotal);
    if (rate === null) {
      attributed = false;
      continue;
    }
    const first = rates.get(rate);
    if (first !== undefined) {
      return {
        path: at,
        rule: "oneSubtotalPerRate",
        message: `it is ${shownTax(subtotal)}, as taxSubtotals[${first}] is: there is one entry per category and rate`,
      };
    }
    rates.set(rate, i);
    const found = taxed.get(rate);
    if (attributed) {
      const base = (found?.sum ?? new Sum()).refuses(subtotal.taxableAmount);
      if (base !== null) {
        return {
          path: `${at}.taxableAmount`,
          rule: "taxableAmount",
          message: `it is ${subtotal.taxableAmount}, and the lines and adjustments ${shownTax(subtotal)} make ${base}`,
        };
      }
    }
    const due = refusedTax(
      subtotal.taxableAmount,
      subtotal.taxAmount,
      subtotal.rate ?? "0",
      found?.count ?? lines.length,
      cents,
    );
    if (due !== null) {
      return {
        path: `${at}.taxAmount`,
        rule: "taxAmount",
        message: `it is ${subtotal.taxAmount}, and ${shownTax(subtotal)} of ${subtotal.taxableAmount} is ${due}`,
      };
    }
  }
  if (attributed) {
    for (const [rate, { path, tax: of }] of taxed) {
      if (rates.has(rate)) continue;
      return {
        path,
        rule: "subtotalOfEachRate",
        message: `it is ${shownTax(of)}, and no entry of taxSubtotals is`,
      };
    }
  }

  const sums: [name: "taxTotal" | "grossTotal" | "payableAmount", sum: Sum, what: string][] = [
    ["taxTotal", taxTotal, "the taxes per rate make"],
    [
      "grossTotal",
      new Sum().add(exact(totals.netTotal)).add(exact(totals.taxTotal)),
      "the net total and the tax make",
    ],
    [
      "payableAmount",
      new Sum().add(exact(totals.grossTotal)).add(exact(totals.prepaidAmount ?? "0"), -1n),
      "the gross total less what was prepaid makes",
    ],
  ];
  for (const [name, sum, what] of sums) {
    const expected = sum.refuses(totals[name]);
    if (expected === null) continue;
    return {
      path: `totals.${name}`,
      rule: name,
      message: `it is ${totals[name]}, and ${what} ${expected}`,
    };
  }
  return null;
}

/** The lines that the packages of a despatch advice hold: each must be one of its lines. */
function despatchDisagreement(advice: DespatchAdvice): Disagreement | null {
  const { lines, packages = [] } = advice;
  if (packages.length === 0) return null;
  const numbers = new Map<number, number>();
  for (const [i, { lineNumber }] of lines.entries()) {
    const first = numbers.get(lineNumber);
    if (first !== undefined) {
      return {
        path: `lines[${i}].lineNumber`,
        rule: "lineNumber",
        message: `it is ${lineNumber}, as that of lines[${first}] is: the packages name a line by its number`,
      };
    }
    numbers.set(lineNumber, i);
  }
  // A stack and not a recursion: the schema lets packages hold packages without end.
  const stack = packages.map((unit, i) => ({ unit, path: `packages[${i}]` })).reverse();
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const { unit, path } = next;
    for (const [i, { lineNumber }] of (unit.contents ?? []).entries()) {
      if (numbers.has(lineNumber)) continue;
      return {
        path: `${path}.contents[${i}].lineNumber`,
        rule: "packedLine",
        message: `it is ${lineNumber}, and no line has that number`,
      };
    }
    const inner = unit.packages ?? [];
    for (let i = inner.length - 1; i >= 0; i--) {
      const held = inner[i];
      if (held !== undefined) stack.push({ unit: held, path: `${path}.packages[${i}]` });
    }
  }
  return null;
}

/**
 * The first disagreement in a document that is valid against its schema, or null. A type without
 * an entry has no rule but its schema.
 */
export const canonicalRules: {
  readonly [documentType: string]: (document: never) => Disagreement | null;
} = {
  invoice: invoiceDisagreement,
  despatchAdvice: despatchDisagreement,
};
