import fc from "fast-check";
import { canonicalSchemas } from "../generated/canonical-schemas.ts";

/*
 * Random canonical documents, for property tests: built from the schemas themselves, so that a
 * property added to a schema is in the documents of every test the same day. What a schema cannot
 * say (the rules between fields) is then made true: an invoice gets the totals of its lines.
 */

type Json = Record<string, unknown>;

export interface DocumentOptions {
  /**
   * `any`: every text and number the schemas allow, but control characters. `ordinary`: what
   * business documents hold, which every format can write: capitals, digits and spaces, short,
   * numbers of two decimals at most, and the price of one unit.
   */
  readonly values?: "any" | "ordinary";
  /** Whether a document may have the properties its schema does not require. Default true. */
  readonly optional?: boolean;
}

/** How many packages hold packages. */
const DEEPEST = 3;

const day = fc
  .date({ min: new Date("2000-01-01"), max: new Date("2099-12-31"), noInvalidDate: true })
  .map((date) => date.toISOString().slice(0, 10));
const moment = fc
  .tuple(day, fc.nat(23), fc.nat(59), fc.constantFrom("Z", "+02:00", "-05:30"))
  .map(([date, hour, minute, offset]) => {
    const two = (value: number) => String(value).padStart(2, "0");
    return `${date}T${two(hour)}:${two(minute)}:00${offset}`;
  });
const ordinaryText = fc.stringMatching(/^[A-Z0-9]([A-Z0-9 ]{0,12}[A-Z0-9])?$/);
const ordinaryDecimal = fc
  .tuple(fc.nat(99_999), fc.nat(99))
  .map(([whole, cents]) => `${whole}.${String(cents).padStart(2, "0")}`);

function arbitraryOf(
  schema: Json,
  root: Json,
  options: DocumentOptions,
  depth: number,
): fc.Arbitrary<unknown> {
  const next = (child: unknown, from = root, deeper = depth) =>
    arbitraryOf(child as Json, from, options, deeper);
  const ordinary = options.values === "ordinary";
  const ref = schema["$ref"];
  if (typeof ref === "string") {
    const [file, pointer] = ref.split("#/$defs/") as [string, string];
    const from = file === "" ? root : (canonicalSchemas.common as Json);
    const target = (from["$defs"] as Json)[pointer];
    return next(target, from, pointer === "package" ? depth + 1 : depth);
  }
  if ("const" in schema) return fc.constant(schema["const"]);
  if (Array.isArray(schema["enum"])) return fc.constantFrom(...schema["enum"]);
  if (Array.isArray(schema["anyOf"])) return fc.oneof(...schema["anyOf"].map((one) => next(one)));
  switch (schema["type"]) {
    case "string": {
      if (schema["format"] === "date") return day;
      if (schema["format"] === "date-time") return moment;
      const most = (schema["maxLength"] as number | undefined) ?? 1000;
      if (typeof schema["pattern"] === "string") {
        if (ordinary && /Decimal$/.test(String(schema["title"]))) return ordinaryDecimal;
        return fc
          .stringMatching(new RegExp(schema["pattern"]))
          .filter((text) => text.length <= most);
      }
      if (ordinary) return ordinaryText;
      return fc.string({
        minLength: (schema["minLength"] as number | undefined) ?? 0,
        maxLength: Math.min(most, 80),
        unit: "grapheme",
      });
    }
    case "integer":
      return fc.integer({ min: (schema["minimum"] as number | undefined) ?? 0, max: 999_999 });
    case "boolean":
      return fc.boolean();
    case "array":
      return fc.array(next(schema["items"]), {
        minLength: (schema["minItems"] as number | undefined) ?? 0,
        maxLength: 4,
      });
    case "object": {
      const required = (schema["required"] as string[] | undefined) ?? [];
      const arbitraryFor = (name: string, child: unknown) =>
        ordinary && name === "basisQuantity" ? fc.constant("1") : next(child);
      const least = (schema["minProperties"] as number | undefined) ?? 0;
      // An object that requires nothing and may not be empty keeps its choice.
      const bare = options.optional === false && required.length >= least;
      const properties = Object.entries(schema["properties"] as Json).filter(
        ([name]) => required.includes(name) || (!bare && (name !== "packages" || depth < DEEPEST)),
      );
      return fc
        .record(
          Object.fromEntries(properties.map(([name, child]) => [name, arbitraryFor(name, child)])),
          {
            requiredKeys: required,
            noNullPrototype: true,
          },
        )
        .filter((value) => Object.keys(value).length >= least);
    }
    default:
      throw new Error(`no random value for the schema ${JSON.stringify(schema).slice(0, 200)}`);
  }
}

/** An amount of `units` of the smallest unit of a currency of `decimals` decimals, two or three. */
const amountOf = (units: bigint, decimals: number): string => {
  const digits = (units < 0n ? -units : units).toString().padStart(decimals + 1, "0");
  return `${units < 0n ? "-" : ""}${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
};

/**
 * The currencies of random invoices, with the decimals their amounts are written with: those of
 * thousandths both ways, as an ERP that keeps two decimals for every currency writes them (#815).
 */
const CURRENCIES = [
  ["EUR", 2],
  ["USD", 2],
  ["XPF", 2],
  ["TND", 2],
  ["TND", 3],
  ["LYD", 2],
  ["KWD", 3],
] as const;

interface Taxed {
  tax: { category: string; rate?: string };
}

/** An invoice with the amounts of its lines in cents, and the taxes and totals they make. */
function addedUp(
  invoice: Json,
  amounts: readonly number[],
  rates: readonly number[],
  [currency, decimals]: (typeof CURRENCIES)[number],
): Json {
  const cents = (units: bigint) => amountOf(units, decimals);
  const at = (list: readonly number[], index: number) => list[index % list.length] as number;
  // The categories of the document are kept; a rate goes with the standard one only.
  const taxOf = (tax: Json | undefined, index: number) =>
    (tax?.["category"] ?? "standard") === "standard"
      ? { category: "standard", rate: amountOf(BigInt(at(rates, index)), 2) }
      : { category: tax?.["category"] as string };
  const bases = new Map<string, { base: bigint } & Taxed>();
  let net = 0n;
  const count = (units: bigint, tax: Taxed["tax"]) => {
    net += units;
    const key = `${tax.category} ${tax.rate}`;
    const found = bases.get(key) ?? { base: 0n, tax };
    found.base += units;
    bases.set(key, found);
  };
  const lines = (invoice["lines"] as Json[]).map((line, i) => {
    const units = BigInt(at(amounts, i));
    const tax = taxOf(line["tax"] as Json, i);
    count(units, tax);
    return { ...line, lineAmount: cents(units), tax };
  });
  const adjustments = (invoice["adjustments"] as Json[] | undefined)?.map((adjustment, i) => {
    const units = BigInt(Math.abs(at(amounts, i + 7)));
    const tax = taxOf(adjustment["tax"] as Json | undefined, i);
    count(adjustment["kind"] === "charge" ? units : -units, tax);
    return { ...adjustment, amount: cents(units), tax };
  });
  let taxTotal = 0n;
  const taxSubtotals = [...bases.values()].map(({ base, tax }) => {
    // Rounded to the smallest unit, towards zero: what each amount and the total allow.
    const due = (base * BigInt(Math.round(Number(tax.rate ?? "0") * 100))) / 10_000n;
    taxTotal += due;
    return { ...tax, taxableAmount: cents(base), taxAmount: cents(due) };
  });
  // What was prepaid and the rounding of the payment are those of the document, when it has them.
  const { prepaidAmount, roundingAmount } = invoice["totals"] as Json;
  const paid = prepaidAmount === undefined ? undefined : BigInt(at(amounts, 3));
  const rounding = roundingAmount === undefined ? undefined : BigInt(at(amounts, 4) % 5);
  // A credit note gives back a positive amount.
  const invoiceKind = net + taxTotal < 0n ? "invoice" : invoice["invoiceKind"];
  return {
    ...invoice,
    invoiceKind,
    currency,
    lines,
    ...(adjustments === undefined ? {} : { adjustments }),
    taxSubtotals,
    totals: {
      netTotal: cents(net),
      taxTotal: cents(taxTotal),
      grossTotal: cents(net + taxTotal),
      ...(paid === undefined ? {} : { prepaidAmount: cents(paid) }),
      ...(rounding === undefined ? {} : { roundingAmount: cents(rounding) }),
      payableAmount: cents(net + taxTotal - (paid ?? 0n) + (rounding ?? 0n)),
    },
  };
}

/** A despatch advice whose lines are numbered, and whose packages hold lines that it has. */
function packed(advice: Json): Json {
  const lines = (advice["lines"] as Json[]).map((line, i) => ({ ...line, lineNumber: i + 1 }));
  const inside = (unit: Json): Json => ({
    ...unit,
    ...(Array.isArray(unit["contents"])
      ? {
          contents: (unit["contents"] as Json[]).map((content) => ({
            ...content,
            lineNumber: ((content["lineNumber"] as number) % lines.length) + 1,
          })),
        }
      : {}),
    ...(Array.isArray(unit["packages"]) ? { packages: unit["packages"].map(inside) } : {}),
  });
  const packages = advice["packages"] as Json[] | undefined;
  return {
    ...advice,
    lines,
    ...(packages === undefined ? {} : { packages: packages.map(inside) }),
  };
}

/** A line of a receiving advice that says how much is accepted, where its reasons need it. */
const received = (advice: Json): Json => ({
  ...advice,
  lines: (advice["lines"] as Json[]).map((line) => ({
    acceptedQuantity: line["receivedQuantity"],
    ...line,
  })),
});

/** An order change that names its order, and whose lines are those its kind has. */
function consistent(change: Json): Json {
  const { lines, references, changeKind, ...rest } = change;
  const all = {
    ...rest,
    references: [{ type: "order", value: "PO-1" }, ...(references as Json[])],
  };
  if (changeKind === "cancellation" || lines === undefined) {
    return { ...all, changeKind: changeKind === "replacement" ? "cancellation" : changeKind };
  }
  const quantity = { value: "1" };
  return {
    ...all,
    changeKind,
    lines: (lines as Json[]).map(({ action, ...line }) =>
      changeKind === "replacement"
        ? { quantity, ...line }
        : { quantity, ...line, action: action ?? "changed" },
    ),
  };
}

/** A list whose lines say what happens to them when it is one of changes, and only then. */
const listed =
  (kind: "catalogueKind" | "listKind") =>
  (document: Json): Json => ({
    ...document,
    lines: (document["lines"] as Json[]).map(({ action, ...line }) =>
      document[kind] === "changes" ? { ...line, action: action ?? "unchanged" } : line,
    ),
  });

/** A sales report that says its currency as soon as a line has a price or an amount. */
const priced = (report: Json): Json =>
  (report["lines"] as Json[]).some((line) => "retailPrice" in line || "salesAmount" in line)
    ? { currency: "EUR", ...report }
    : report;

/** A transport instruction that names who pays the carrier when that is a third party, and only then. */
function charged(instruction: Json): Json {
  const { freightPayer, ...parties } = instruction["parties"] as Json;
  if (instruction["chargesPaidBy"] !== "thirdParty") return { ...instruction, parties };
  const payer = freightPayer ?? { name: "PAYER" };
  return { ...instruction, parties: { ...parties, freightPayer: payer } };
}

/** What makes true, for a type, what its schema says with a condition or cannot say. */
const MADE_TRUE: { readonly [documentType: string]: (document: Json) => Json } = {
  despatchAdvice: packed,
  receivingAdvice: received,
  orderChange: consistent,
  priceCatalogue: listed("catalogueKind"),
  partyInformation: listed("listKind"),
  salesReport: priced,
  transportInstruction: charged,
};

/** Valid canonical documents of a type, at random. */
export function canonicalDocuments(
  documentType: string,
  options: DocumentOptions = {},
): fc.Arbitrary<Json> {
  const schema = canonicalSchemas.documents[documentType] as Json | undefined;
  if (schema === undefined) throw new Error(`no canonical ${documentType}`);
  const documents = arbitraryOf(schema, schema, options, 0) as fc.Arbitrary<Json>;
  if (documentType === "invoice") {
    // Ordinary amounts have two decimals: a format of two refuses a thousandth, in words.
    const currencies = CURRENCIES.filter(
      ([, decimals]) => options.values !== "ordinary" || decimals === 2,
    );
    return fc
      .tuple(
        documents,
        fc.array(fc.integer({ min: -9_999_999, max: 9_999_999 }), { minLength: 11, maxLength: 11 }),
        fc.array(fc.constantFrom(2000, 1000, 550, 210, 0), { minLength: 5, maxLength: 5 }),
        fc.constantFrom(...currencies),
      )
      .map(([invoice, amounts, rates, currency]) => addedUp(invoice, amounts, rates, currency));
  }
  return documents.map(MADE_TRUE[documentType] ?? ((document) => document));
}
