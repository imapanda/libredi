import type { DespatchAdvice, Invoice, Tax, TaxSubtotal } from "./generated/canonical-v1.ts";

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
/** Whether a number has more decimals than `decimals`, zeros at its end apart. */
const isFiner = ({ units, scale }: Exact, decimals: number): boolean =>
  scale > decimals && units % 10n ** BigInt(scale - decimals) !== 0n;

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
 * Most halves of a unit that a total or a tax may differ by, whatever the number of amounts that
 * were rounded: 199 half cents are just under 1.00, what the official rules of EN 16931 allow a tax
 * (BR-CO-17). A supplier that rounds the tax of each delivery note of a month needs it.
 */
const MOST_HALVES = 199;

/** `halves` times half the smallest unit of a currency of `decimals` decimals. */
const halfUnits = (halves: number, decimals: number): Exact => ({
  units: 5n * BigInt(halves) * (decimals === 0 ? 10n : 1n),
  scale: Math.max(decimals + 1, CENTS),
});

/**
 * Amounts added up, with how far from the sum a total may be. Amounts of the decimals of their
 * currency are added exactly. Each finer one (a line of 12.3456) may have been rounded before its
 * sender added it, and so may the total: half a unit each, {@link MOST_HALVES} in all.
 */
class Sum {
  #total = ZERO;
  #finer = 0;
  readonly #decimals: number;

  constructor(decimals: number) {
    this.#decimals = decimals;
  }

  add(value: Exact, sign: 1n | -1n = 1n): this {
    if (isFiner(value, this.#decimals)) this.#finer++;
    this.#total = plus(this.#total, value, sign);
    return this;
  }

  /** What `given` says instead of the sum, or null when it agrees. */
  refuses(given: string): string | null {
    const halves = Math.min(this.#finer + 1, MOST_HALVES);
    const margin = this.#finer === 0 ? ZERO : halfUnits(halves, this.#decimals);
    return over(size(plus(exact(given), this.#total, -1n)), margin) ? written(this.#total) : null;
  }
}

/** Currencies with hundredths in the standard, and none on the invoices of their country. */
const WHOLE_BY_USE: ReadonlySet<string> = new Set(["COP", "HUF", "IDR", "TWD"]);

/** The decimals of the last currency asked for: a worker sees the same one again and again. */
let lastCurrency = { code: "EUR", decimals: CENTS };

/**
 * The decimals that the amounts of an invoice are rounded to: two, unless its currency has another
 * number and its totals use it. Thousandths for a Tunisian dinar whose totals have some: an ERP that
 * keeps two decimals for every currency rounds its dinars to the cent. None for a CFP franc whose
 * totals have none. The currency decides, not the amounts alone: 100.00 euros is as exact as 100.01.
 */
function decimalsOf(invoice: Invoice): number {
  const { currency, totals, taxSubtotals } = invoice;
  if (lastCurrency.code !== currency) {
    const format = new Intl.NumberFormat("en", { style: "currency", currency });
    const { maximumFractionDigits = CENTS } = format.resolvedOptions();
    const decimals = WHOLE_BY_USE.has(currency) ? 0 : maximumFractionDigits;
    lastCurrency = { code: currency, decimals };
  }
  const { decimals } = lastCurrency;
  if (decimals === CENTS) return CENTS;
  const { netTotal, taxTotal, grossTotal, payableAmount } = totals;
  const { prepaidAmount = "0", roundingAmount = "0" } = totals;
  // All of them: one in thousandths is enough to say that the others are exact to the thousandth.
  const amounts = [netTotal, taxTotal, grossTotal, payableAmount, prepaidAmount, roundingAmount];
  for (const { taxableAmount, taxAmount } of taxSubtotals) amounts.push(taxableAmount, taxAmount);
  const coarser = Math.min(decimals, CENTS);
  const someFiner = amounts.some((amount) => isFiner(exact(amount), coarser));
  // Finer than the cent: thousandths. Finer than the franc: cents, whatever the currency says.
  return someFiner ? Math.max(decimals, CENTS) : coarser;
}

/**
 * A tax category and its rate, as two documents that mean the same write them: 5.50 is 5.5. Only
 * the standard category has a rate: with the others, one that is written says what the goods would
 * have been taxed, and nothing is due. Null for a standard rate that is not given: nothing says
 * which one it is.
 */
function rateOf({ category, rate }: Tax): string | null {
  if (category !== "standard") return category;
  if (rate === undefined) return null;
  const { units, scale } = exact(rate);
  return `${category} ${units}/${scale}`;
}

const shownTax = ({ category, rate }: Tax): string =>
  rate === undefined || category !== "standard" ? category : `${category} at ${rate} %`;

/** What an invoice taxes at one rate: the lines and adjustments of that rate. */
interface Taxed {
  readonly sum: Sum;
  /** Each amount with its sign, a discount negative. */
  readonly amounts: Exact[];
  /** The first place of that rate, to point at when no subtotal has it. */
  readonly path: string;
  readonly tax: Tax;
}

/** The tax of an amount, exactly. */
const taxOn = (amount: Exact, percent: Exact): Exact => ({
  units: amount.units * percent.units,
  scale: amount.scale + percent.scale + 2,
});

/** The taxes of each amount, rounded one by one, then added: halves away from zero, or cut. */
function taxedOneByOne(amounts: readonly Exact[], percent: Exact, decimals: number) {
  let rounded = 0n;
  let truncated = 0n;
  for (const amount of amounts) {
    const { units, scale } = taxOn(amount, percent);
    const unit = 10n ** BigInt(scale - decimals);
    truncated += units / unit;
    rounded += (units + (units < 0n ? -unit : unit) / 2n) / unit;
  }
  const exactly = (units: bigint): Exact =>
    decimals < CENTS
      ? { units: units * 100n, scale: CENTS }
      : { units, scale: Math.max(CENTS, decimals) };
  return [exactly(rounded), exactly(truncated)];
}

/**
 * What the tax of a rate should be, when the one given is not it; null when it agrees. A sender
 * computes it on the base and rounds it once, or for some parts of the invoice, such as its delivery
 * notes: half a unit for each amount and for the total, {@link MOST_HALVES} at most. Or it rounds the
 * tax of every amount and adds them, which ten thousand lines of 0.33 take further: then it is that
 * sum, which is computed.
 * What the amounts of the rate leave of its base, when some amount of the invoice does not say its
 * rate, counts as one more amount: it widens nothing.
 */
function refusedTax(
  subtotal: TaxSubtotal,
  amounts: readonly Exact[],
  decimals: number,
): string | null {
  const percent = subtotal.category === "standard" ? exact(subtotal.rate ?? "0") : ZERO;
  const given = exact(subtotal.taxAmount);
  const base = exact(subtotal.taxableAmount);
  const due = taxOn(base, percent);
  // Nothing is rounded at a rate of zero.
  if (percent.units === 0n) return given.units === 0n ? null : written(due);
  const off = (from: Exact) => size(plus(given, from, -1n));
  const halves = Math.min(amounts.length + 1, MOST_HALVES);
  if (!over(off(due), halfUnits(halves, decimals))) return null;
  const rest = amounts.reduce((left, amount) => plus(left, amount, -1n), base);
  const oneByOne = taxedOneByOne([...amounts, rest], percent, decimals);
  return oneByOne.some((sum) => off(sum).units === 0n) ? null : written(due);
}

/** The totals of an invoice against its lines, and its tax per rate against the lines' rates. */
function invoiceDisagreement(invoice: Invoice): Disagreement | null {
  const { lines, adjustments = [], taxSubtotals, totals } = invoice;
  if (invoice.invoiceKind === "creditNote" && exact(totals.grossTotal).units < 0n) {
    return {
      path: "totals.grossTotal",
      rule: "creditNote",
      message: `it is ${totals.grossTotal}, and the amounts of a credit note are positive: its kind says which way they go`,
    };
  }
  const decimals = decimalsOf(invoice);
  const net = new Sum(decimals);
  const taxed = new Map<string, Taxed>();
  // The same, by category and by rate as written: a document writes few, for all its lines.
  const asWritten = new Map<string, Map<string | undefined, Taxed>>();
  // Whether everything says its rate: if something does not, the base of a rate is not known.
  let attributed = taxSubtotals.every((subtotal) => rateOf(subtotal) !== null);
  const add = (of: Tax | undefined, value: Exact, list: "lines" | "adjustments", index: number) => {
    net.add(value);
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
        sum: new Sum(decimals),
        amounts: [],
        path: `${list}[${index}].tax`,
        tax: of,
      };
      taxed.set(rate, found);
      const rates = asWritten.get(of.category) ?? new Map<string | undefined, Taxed>();
      asWritten.set(of.category, rates.set(of.rate, found));
    }
    found.sum.add(value);
    found.amounts.push(value);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line !== undefined) add(line.tax, exact(line.lineAmount), "lines", i);
  }
  for (const [i, { kind, amount, tax }] of adjustments.entries()) {
    const { units, scale } = exact(amount);
    add(tax, { units: kind === "charge" ? units : -units, scale }, "adjustments", i);
  }

  const netTotal = net.refuses(totals.netTotal);
  if (netTotal !== null) {
    return {
      path: "totals.netTotal",
      rule: "netTotal",
      message: `it is ${totals.netTotal}, and the lines, less the discounts, plus the charges, make ${netTotal}`,
    };
  }

  const taxTotal = new Sum(decimals);
  const rates = new Map<string, number>();
  for (const [i, subtotal] of taxSubtotals.entries()) {
    const at = `taxSubtotals[${i}]`;
    taxTotal.add(exact(subtotal.taxAmount));
    const rate = rateOf(subtotal);
    const first = rates.get(rate ?? "standard");
    if (first !== undefined) {
      return {
        path: at,
        rule: "oneSubtotalPerRate",
        message: `it is ${shownTax(subtotal)}, as taxSubtotals[${first}] is: there is one entry per category and rate`,
      };
    }
    rates.set(rate ?? "standard", i);
    if (rate === null) continue;
    const found = taxed.get(rate);
    if (attributed) {
      const base = (found?.sum ?? new Sum(decimals)).refuses(subtotal.taxableAmount);
      if (base !== null) {
        const what =
          found === undefined
            ? `no line and no adjustment is ${shownTax(subtotal)}`
            : `the lines and adjustments ${shownTax(subtotal)} make ${base}`;
        return {
          path: `${at}.taxableAmount`,
          rule: "taxableAmount",
          message: `it is ${subtotal.taxableAmount}, and ${what}`,
        };
      }
    }
    const due = refusedTax(subtotal, found?.amounts ?? [], decimals);
    if (due !== null) {
      return {
        path: `${at}.taxAmount`,
        rule: "taxAmount",
        message:
          subtotal.category === "standard"
            ? `it is ${subtotal.taxAmount}, and ${shownTax(subtotal)} of ${subtotal.taxableAmount} is ${due}`
            : `it is ${subtotal.taxAmount}, and nothing is due in the category ${subtotal.category}`,
      };
    }
  }
  if (attributed) {
    for (const [rate, { path, tax, sum }] of taxed) {
      // Nothing is taxed at a rate whose amounts make nothing: free goods, or a line taken back.
      if (rates.has(rate) || sum.refuses("0") === null) continue;
      return {
        path,
        rule: "subtotalOfEachRate",
        message: `it is ${shownTax(tax)}, and no entry of taxSubtotals is`,
      };
    }
  }

  const sumOf = (...values: readonly (string | undefined)[]) =>
    values.reduce((sum, value) => sum.add(exact(value ?? "0")), new Sum(decimals));
  const sums: [name: "taxTotal" | "grossTotal" | "payableAmount", sum: Sum, what: string][] = [
    ["taxTotal", taxTotal, "the taxes per rate make"],
    ["grossTotal", sumOf(totals.netTotal, totals.taxTotal), "the net total and the tax make"],
    [
      "payableAmount",
      sumOf(totals.grossTotal, totals.roundingAmount).add(exact(totals.prepaidAmount ?? "0"), -1n),
      "the gross total, less what was prepaid, with its rounding, makes",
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
 * The first disagreement in a document that is valid against the schema of its type, or null. A
 * type that is not here has no rule but its schema.
 */
export function disagreementOf(documentType: string, document: unknown): Disagreement | null {
  switch (documentType) {
    case "invoice":
      return invoiceDisagreement(document as Invoice);
    case "despatchAdvice":
      return despatchDisagreement(document as DespatchAdvice);
    default:
      return null;
  }
}
