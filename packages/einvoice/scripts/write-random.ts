/*
 * Writes random invoices that the checks of this package accept, as UBL and CII, into <folder>/ubl
 * and <folder>/cii, for scripts/en16931-validate.sh: the official rules must accept them too. An
 * invoice that passes here and breaks a rule there is a rule to write in check.ts.
 *
 * Most of them are made wrong somewhere (a datum removed, an amount changed), so that the checks are
 * tried where they decide. The seed is fixed: the same files every time, unless another is given.
 *
 *   node scripts/write-random.ts <folder> [count] [seed]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Adjustment, Invoice, Party, Tax } from "@libredi/contracts/canonical/v1";
import fc from "fast-check";
import { KNOWN_UNITS } from "../src/codes.ts";
import { checkCii, checkEn16931, toCii, toUbl } from "../src/index.ts";
import { amount, cents, type Exact, number, Problems, readExact } from "../src/model.ts";

const [folder, count = "150", seed = "16931"] = process.argv.slice(2);
if (folder === undefined) throw new Error("usage: write-random.ts <folder> [count] [seed]");

const wanted = Number(count);
if (!Number.isInteger(wanted) || wanted < 1 || !Number.isInteger(Number(seed))) {
  throw new Error(`a count above zero and a seed are whole numbers: ${count} and ${seed} are not`);
}

const text = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 &<>"'.,éÉß%-]{0,30}$/);
const money = (max: number) => fc.bigInt({ min: 1n, max: BigInt(max) }).map(amount);
const date = fc.constantFrom("2030-01-31", "2030-02-28", "2030-10-25", "2031-12-31");
const maybe = <T>(arbitrary: fc.Arbitrary<T>) => fc.option(arbitrary, { nil: undefined, freq: 3 });

/** Everything of an object but what is undefined: a canonical document has no such property. */
const given = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;

const address = fc
  .record({
    street: maybe(text),
    postalCode: maybe(fc.constant("00000")),
    city: maybe(text),
    country: fc.constantFrom("FR", "DE", "BE", "CH", "US"),
  })
  .map(given);

const party: fc.Arbitrary<Party> = fc
  .record({
    gln: maybe(fc.constantFrom("9520000000011", "9520000000028", "9520000000035")),
    name: text,
    address,
    vat: fc.option(fc.constantFrom("FR00000000001", "DE000000000"), { nil: undefined, freq: 8 }),
    siren: maybe(fc.constantFrom("000000001", "000000002")),
    siret: maybe(fc.constant("00000000100001")),
  })
  .map(
    ({ gln, name, address: place, vat, siren, siret }) =>
      given({
        gln,
        name,
        address: place,
        identifiers: Object.entries({ vat, siren, siret }).flatMap(([scheme, value]) =>
          value === undefined ? [] : [{ scheme, value }],
        ),
      }) as Party,
  );

/** The tax categories an invoice mixes: what its supplier may sell together, or any. */
const regime: fc.Arbitrary<fc.Arbitrary<Tax>> = fc.constantFrom<fc.Arbitrary<Tax>>(
  fc.constantFrom("20", "10", "5.5", "5.50", "2.1").map((rate) => ({ category: "standard", rate })),
  fc.oneof(
    fc.constantFrom("20", "5.5").map((rate): Tax => ({ category: "standard", rate })),
    fc.constant<Tax>({ category: "exempt" }),
    fc.constant<Tax>({ category: "zero", rate: "0" }),
    fc.constant<Tax>({ category: "reverseCharge" }),
  ),
  fc.constant<Tax>({ category: "intraCommunity" }),
  fc.constant<Tax>({ category: "export" }),
  fc.constant<Tax>({ category: "notSubject" }),
);

const adjustment = fc
  .record({ kind: fc.constantFrom("allowance", "charge"), amount: money(500), reason: maybe(text) })
  .map((value) => given(value) as Adjustment);

const key = ({ category, rate }: Tax) =>
  category === "standard" ? `${category}:${number(rate ?? "")}` : category;
const signed = ({ kind, amount: value }: Adjustment) =>
  kind === "charge" ? cents(value, "") : -cents(value, "");

/** To the cent, half a cent up, whatever the sign. */
const rounded = (numerator: bigint, denominator: bigint) => {
  const half = (2n * (numerator < 0n ? -numerator : numerator) + denominator) / (2n * denominator);
  return numerator < 0n ? -half : half;
};
const scale = (n: number) => 10n ** BigInt(n);
const exact = (value: string) => readExact(value) as Exact;
const taxOn = (base: bigint, rate = "0") => {
  const r = exact(rate);
  return rounded(base * r.units, scale(r.scale) * 100n);
};

const invoice: fc.Arbitrary<Invoice> = regime.chain((tax) =>
  fc
    .record({
      kind: fc.constantFrom("invoice", "invoice", "creditNote"),
      issueDate: fc.constantFrom("2030-10-25", "2030-10-25T09:30:00+02:00"),
      deliveryDate: fc.option(date, { nil: undefined, freq: 5 }),
      currency: fc.constantFrom("EUR", "EUR", "USD", "CHF"),
      accounting: fc.boolean(),
      supplier: party,
      buyer: party,
      shipTo: fc.option(party, { nil: undefined, freq: 4 }),
      references: fc.array(
        fc.record({
          type: fc.constantFrom("order", "orderResponse", "despatchAdvice", "contract", "other"),
          value: text,
        }),
        { maxLength: 5 },
      ),
      corrected: fc.array(fc.record({ value: text, date }), { maxLength: 2 }),
      payment: fc.record({
        dueDate: fc.option(date, { nil: undefined, freq: 6 }),
        terms: maybe(text),
        iban: maybe(fc.constant("FR0000000000000000000000000")),
      }),
      notes: fc.array(text, { maxLength: 3 }),
      lines: fc.array(
        fc.record({
          description: text,
          supplierItemId: maybe(text),
          buyerItemId: maybe(text),
          gtin: maybe(fc.constant("9520000010010")),
          quantity: fc.constantFrom("1", "12", "0.75", "1250.5", "2500"),
          unit: maybe(fc.constantFrom(...KNOWN_UNITS)),
          price: fc.constantFrom("1.15", "4.99", "0.4567", "12", "13.4275", "199.90"),
          basis: maybe(fc.constantFrom("1", "100", "1000")),
          adjustments: fc.array(adjustment, { maxLength: 2 }),
          tax,
        }),
        { minLength: 1, maxLength: 8 },
      ),
      adjustments: fc.array(fc.tuple(adjustment, tax), { maxLength: 3 }),
      taxByLine: fc.boolean(),
      prepaid: fc.constantFrom("none", "none", "part", "all"),
      rounding: maybe(fc.constantFrom(-2n, -1n, 1n, 2n)),
    })
    .map((of): Invoice => {
      const bases = new Map<string, { tax: Tax; base: bigint; amount: bigint }>();
      const count = (own: Tax, value: bigint) => {
        const group = bases.get(key(own)) ?? { tax: own, base: 0n, amount: 0n };
        group.base += value;
        group.amount += taxOn(value, own.category === "standard" ? own.rate : "0");
        bases.set(key(own), group);
      };
      const lines = of.lines.map((line, i) => {
        const [q, p, b] = [exact(line.quantity), exact(line.price), exact(line.basis ?? "1")];
        const gross = rounded(
          100n * q.units * p.units * scale(b.scale),
          scale(q.scale + p.scale) * b.units,
        );
        const net = gross + line.adjustments.reduce((sum, a) => sum + signed(a), 0n);
        count(line.tax, net);
        return given({
          lineNumber: i + 1,
          product: given({
            description: line.description,
            supplierItemId: line.supplierItemId,
            buyerItemId: line.buyerItemId,
            gtin: line.gtin,
          }),
          quantity: given({ value: line.quantity, unit: line.unit }),
          unitPrice: given({ amount: line.price, basisQuantity: line.basis }),
          adjustments: line.adjustments,
          lineAmount: amount(net),
          tax: line.tax,
        });
      });
      for (const [a, own] of of.adjustments) count(own, signed(a));
      const groups = [...bases.values()].map((group) => ({
        ...group,
        amount: of.taxByLine
          ? group.amount
          : taxOn(group.base, group.tax.category === "standard" ? group.tax.rate : "0"),
      }));
      const net = groups.reduce((sum, group) => sum + group.base, 0n);
      const tax = groups.reduce((sum, group) => sum + group.amount, 0n);
      const gross = net + tax;
      const prepaid = of.prepaid === "all" ? gross : of.prepaid === "part" ? gross / 3n : undefined;
      return given({
        documentType: "invoice" as const,
        schemaVersion: 1 as const,
        invoiceKind: of.kind as Invoice["invoiceKind"],
        documentNumber: "RANDOM",
        issueDate: of.issueDate,
        deliveryDate: of.deliveryDate,
        currency: of.currency,
        accountingTax:
          of.accounting && of.currency !== "EUR"
            ? { currency: "EUR", taxTotal: amount((tax * 9n) / 10n) }
            : undefined,
        parties: given({ supplier: of.supplier, buyer: of.buyer, shipTo: of.shipTo }),
        references: [
          ...of.references,
          ...(of.kind === "creditNote"
            ? of.corrected.map((reference) => ({ type: "invoice" as const, ...reference }))
            : []),
        ],
        payment: Object.values(of.payment).some((value) => value !== undefined)
          ? given(of.payment)
          : undefined,
        notes: of.notes,
        lines,
        adjustments: of.adjustments.map(([a, own]) => ({ ...a, tax: own })),
        taxSubtotals: groups.map((group) =>
          given({
            ...group.tax,
            taxableAmount: amount(group.base),
            taxAmount: amount(group.amount),
            exemptionReason: group.tax.category === "exempt" ? "Fictitious article 000" : undefined,
          }),
        ),
        totals: given({
          netTotal: amount(net),
          taxTotal: amount(tax),
          grossTotal: amount(gross),
          prepaidAmount: prepaid === undefined ? undefined : amount(prepaid),
          roundingAmount: of.rounding === undefined ? undefined : amount(of.rounding),
          payableAmount: amount(gross - (prepaid ?? 0n) + (of.rounding ?? 0n)),
        }),
      }) as Invoice;
    }),
);

/** Something an invoice may have wrong, which the checks must see when the official rules would. */
const mistake = fc.constantFrom<(i: Invoice) => void>(
  () => {},
  () => {},
  () => {},
  (i) => {
    delete i.parties.supplier.identifiers;
  },
  (i) => {
    delete i.parties.buyer.identifiers;
  },
  (i) => {
    delete i.parties.supplier.gln;
  },
  (i) => {
    delete i.parties.shipTo?.address;
  },
  (i) => {
    delete i.deliveryDate;
  },
  (i) => {
    i.taxSubtotals.pop();
  },
  (i) => {
    i.taxSubtotals[0].taxAmount = "0.00";
  },
  (i) => {
    i.taxSubtotals[0].taxableAmount = amount(cents(i.taxSubtotals[0].taxableAmount, "") + 1n);
  },
  (i) => {
    i.totals.payableAmount = i.totals.grossTotal;
  },
  (i) => {
    i.totals.roundingAmount = "0.01";
  },
  (i) => {
    if (i.accountingTax !== undefined) i.accountingTax.currency = i.currency;
  },
  (i) => {
    const line = i.lines[0];
    line.lineAmount = amount(cents(line.lineAmount, "") + 1n);
  },
  (i) => {
    i.lines[0].unitPrice.basisQuantity = "100";
  },
  (i) => {
    i.lines[0].quantity.unit = "ZZY";
  },
  (i) => {
    i.parties.buyer.name = " ";
  },
  (i) => {
    i.currency = "XYZ";
  },
  (i) => {
    if (i.parties.supplier.address !== undefined) i.parties.supplier.address.country = "UK";
  },
);

for (const syntax of ["ubl", "cii"]) mkdirSync(join(folder, syntax), { recursive: true });
const written = { ubl: 0, cii: 0 };
let refused = 0;
// Most are accepted: a run that refuses nearly all of them would try nothing.
for (const [made, change] of fc.sample(fc.tuple(invoice, mistake), {
  seed: Number(seed),
  numRuns: wanted * 6,
})) {
  if (written.ubl === wanted) break;
  change(made);
  const problems = new Problems();
  checkEn16931(made, problems);
  if (made.taxSubtotals.length === 0 || problems.count > 0) {
    refused++;
    continue;
  }
  const name = `random-${String(++written.ubl).padStart(4, "0")}.xml`;
  writeFileSync(join(folder, "ubl", name), toUbl(made));
  // A credit note that corrects two invoices has no place in CII.
  checkCii(made, problems);
  if (problems.count > 0) continue;
  written.cii++;
  writeFileSync(join(folder, "cii", name), toCii(made));
}
if (written.ubl < wanted) throw new Error(`only ${written.ubl} random invoices were accepted`);
// How many reports check-reports.ts must find.
writeFileSync(join(folder, "random.json"), JSON.stringify(written));
process.stdout.write(
  `${written.ubl} random invoices written in UBL and ${written.cii} in CII (${refused} refused by the checks)\n`,
);
