import { readFileSync } from "node:fs";
import { checkInvoice, toCii, toUbl } from "@libredi/einvoice";
import { compileMapping, DEFAULT_LIMITS, diffJson, type Mapping } from "@libredi/mapping";
import { describe, expect, it } from "vitest";
import { tooFast, type Work } from "./growth.ts";

/*
 * What is done to one document: the mapping of an order of many lines, and the invoice of many
 * lines written in the two syntaxes of EN 16931. Fictitious content.
 */

type Invoice = Parameters<typeof toUbl>[0];
const invoice = JSON.parse(
  readFileSync(
    new URL("../../../contracts/canonical/v1/examples/invoice.json", import.meta.url),
    "utf8",
  ),
) as Invoice;

/** The example with each of its lines `size` times, its amounts with them. */
function invoiceOf(size: number): Invoice {
  const scaled = (value: unknown, key = ""): unknown => {
    if (typeof value === "string" && key !== "rate" && /^\d+\.\d\d$/.test(value)) {
      return (Number(value) * size).toFixed(2);
    }
    if (Array.isArray(value)) return value.map((item) => scaled(item));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, scaled(item, name)]),
    );
  };
  const { lines, ...rest } = invoice;
  const many = Array.from({ length: size }, () => lines).flat();
  return {
    ...(scaled(rest) as Omit<Invoice, "lines">),
    lines: many.map((line, i) => ({ ...line, lineNumber: i + 1 })),
  } as Invoice;
}

const order = (lines: number) => ({
  number: "PO-1",
  parties: { buyer: { id: "9520000000011" } },
  lines: Array.from({ length: lines }, (_, i) => ({
    item: `A${i}`,
    unit: i % 2 === 0 ? "PCE" : "KGM",
    quantity: "2",
    price: "1.50",
  })),
});

const mapping = {
  lookups: { units: { PCE: "EA", KGM: "KG" } },
  fields: {
    number: { expression: "number" },
    buyer: { expression: "parties.buyer.id" },
    count: { expression: "$count(lines)" },
    total: { expression: "$sum(lines.($number(quantity) * $number(price)))" },
    lines: {
      forEach: "lines",
      fields: {
        item: { expression: "item" },
        unit: { expression: "$lookup($lookups.units, unit)" },
        quantity: { expression: "$number(quantity)" },
        buyer: { expression: "$root.parties.buyer.id" },
      },
    },
  },
} as const satisfies Mapping;

describe("one document takes a time in proportion to its lines", () => {
  it("when it is mapped", async () => {
    // The time limit is on the clock, which a loaded machine makes short.
    const compiled = compileMapping(mapping, { ...DEFAULT_LIMITS, timeoutMs: 60_000 });
    const map: Work = (size) => {
      const input = order(size);
      return () => compiled.run(input);
    };
    const output = await compiled.run(order(3));
    expect(output).toMatchObject({ count: 3, total: 9, lines: [{ unit: "EA" }, {}, {}] });
    const measured = new Set<string>();
    expect(await tooFast({ map }, { from: 50, most: 8_000, measured })).toEqual([]);
    expect([...measured]).toEqual(["map"]);
  }, 180_000);

  it("when it is mapped with lists in its lists", async () => {
    const nested = compileMapping(
      {
        fields: {
          orders: {
            forEach: "orders",
            fields: {
              number: { expression: "number" },
              items: { forEach: "lines", fields: { item: { expression: "item" } } },
            },
          },
        },
      },
      { ...DEFAULT_LIMITS, timeoutMs: 60_000 },
    );
    const map: Work = (size) => {
      const input = { orders: Array.from({ length: size }, () => order(3)) };
      return () => nested.run(input);
    };
    const measured = new Set<string>();
    expect(await tooFast({ map }, { from: 50, most: 4_000, measured })).toEqual([]);
    expect([...measured]).toEqual(["map"]);
  }, 180_000);

  it("when an invoice is checked and written", async () => {
    const working =
      (work: (document: Invoice) => unknown): Work =>
      (size) => {
        const document = invoiceOf(size);
        return () => work(document);
      };
    // Its totals add up at every size: none is refused before the work is done.
    for (const size of [1, 250, 4000]) expect(() => checkInvoice(invoiceOf(size))).not.toThrow();
    const works = {
      checkInvoice: working(checkInvoice),
      toUbl: working((document) => toUbl(document)),
      toCii: working((document) => toCii(document)),
    };
    const measured = new Set<string>();
    expect(await tooFast(works, { most: 16_000, measured })).toEqual([]);
    // The check alone is too cheap to measure; the writers begin with it.
    expect([...measured]).toEqual(expect.arrayContaining(["toUbl", "toCii"]));
  }, 180_000);

  it("when two documents are compared", async () => {
    const diff: Work = (size) => {
      const expected = order(size);
      const actual = order(size);
      for (const line of actual.lines) line.item += "x";
      return () => diffJson(expected, actual);
    };
    const measured = new Set<string>();
    expect(await tooFast({ diff }, { most: 256_000, measured })).toEqual([]);
    expect([...measured]).toEqual(["diff"]);
  }, 180_000);
});
