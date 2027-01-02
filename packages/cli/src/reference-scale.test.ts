import { fileURLToPath } from "node:url";
import { compileMapping, DEFAULT_LIMITS } from "@libredi/mapping";
import { describe, expect, it } from "vitest";
import { loadFlow } from "./flow.ts";

/*
 * What a long document costs the mappings of the reference flows (#178). A document has one second
 * (packages/mapping), and a mapping that looks for the rows of each line among all the rows reads
 * them line by row: ten times the lines, a hundred times the work. Time depends on the machine, so
 * the reads of the input are counted instead: four times the lines may take four times the reads, and
 * hardly more. What a mapping does with values it has already read is not counted.
 *
 * Each type goes the whole way round, from the rows the ERP gives to those it gets back, so each of
 * its four mappings reads a long document, and the rows come back as they were.
 */

type Document = Record<string, unknown>;

interface Long {
  readonly type: string;
  readonly outbound: string;
  readonly inbound: string;
  /** What the ERP format reads for a document of n lines. */
  readonly document: (n: number) => Document;
}

const each = <T>(n: number, item: (i: number) => T): T[] =>
  Array.from({ length: n }, (_, i) => item(i + 1));

const LONG: readonly Long[] = [
  {
    type: "RECADV",
    outbound: "csv-to-recadv",
    inbound: "recadv-to-csv",
    document: (n) => ({
      header: {
        receiptNumber: "REC-1",
        issueDate: "2030-10-21",
        buyerGln: "9520000000011",
        supplierGln: "9520000000035",
      },
      references: [{ kind: "ORDER", number: "PO-1" }],
      lines: each(n, (line) => ({
        line,
        gtin: "9520000010010",
        received: "10",
        accepted: "8",
        unit: "PCE",
        sscc: "395200000000000012",
      })),
      // None, one or two for a line.
      discrepancies: each(n, (line) => [
        ...(line % 3 > 0 ? [{ line, reason: "DAMAGED", quantity: "2" }] : []),
        ...(line % 3 > 1 ? [{ line, reason: "LATE" }] : []),
      ]).flat(),
    }),
  },
  {
    type: "ORDCHG",
    outbound: "csv-to-ordchg",
    inbound: "ordchg-to-csv",
    document: (n) => ({
      header: {
        kind: "CHG",
        changeNumber: "POC-1",
        changeDate: "2030-10-17",
        orderNumber: "PO-1",
        buyerGln: "9520000000011",
        supplierGln: "9520000000035",
      },
      lines: each(n, (line) => ({
        action: "CHG",
        line,
        gtin: "9520000010010",
        quantity: "10",
        unit: "PCE",
        unitPrice: "1.00",
      })),
    }),
  },
  {
    type: "PRICAT",
    outbound: "csv-to-pricat",
    inbound: "pricat-to-csv",
    document: (n) => ({
      header: {
        kind: "FULL",
        catalogueNumber: "CAT-1",
        issueDate: "2030-10-15",
        currency: "EUR",
        supplierGln: "9520000000035",
      },
      lines: each(n, (line) => ({ line, gtin: "9520000010010", unit: "PCE", vatRate: "5.5" })),
      // One, two or three for a product.
      prices: each(n, (line) => [
        { line, kind: "NET", price: "1.00", per: "1" },
        ...(line % 3 > 0 ? [{ line, kind: "GROSS", price: "1.20", per: "1" }] : []),
        ...(line % 3 > 1
          ? [{ line, kind: "NET", price: "0.95", per: "1", fromQuantity: "12" }]
          : []),
      ]).flat(),
    }),
  },
  {
    type: "INVRPT",
    outbound: "csv-to-invrpt",
    inbound: "invrpt-to-csv",
    document: (n) => ({
      rows: each(n, (line) => {
        const row = {
          report_number: "INV-1",
          issue_date: "2030-10-31",
          stock_date: "2030-10-31",
          reporter_gln: "9520000000011",
          recipient_gln: "9520000000035",
          location_gln: "9520000000028",
          line,
          gtin: "9520000010010",
          quantity: "12",
          unit: "PCE",
        };
        return [
          { ...row, state: "ON_HAND", batch: "LOT-1" },
          { ...row, state: "ON_HAND", batch: "LOT-2" },
          ...(line % 2 > 0 ? [{ ...row, state: "RESERVED" }] : []),
        ];
      }).flat(),
    }),
  },
  {
    type: "SLSRPT",
    outbound: "csv-to-slsrpt",
    inbound: "slsrpt-to-csv",
    document: (n) => ({
      rows: each(n, (line) => ({
        report_number: "SLS-1",
        issue_date: "2030-11-04",
        period_start: "2030-10-28",
        period_end: "2030-11-03",
        currency: "EUR",
        reporter_gln: "9520000000011",
        recipient_gln: "9520000000035",
        // As many points of sale as there are tens of lines.
        location_gln: `9520000${Math.ceil(line / 10) + 100_000}`,
        gtin: "9520000010010",
        sold: "12",
        unit: "PCE",
        sales_amount: "22.68",
      })),
    }),
  },
  {
    type: "REMADV",
    outbound: "csv-to-remadv",
    inbound: "remadv-to-csv",
    document: (n) => ({
      header: {
        remittanceNumber: "REM-1",
        issueDate: "2030-11-24",
        payerGln: "9520000000011",
        payeeGln: "9520000000035",
        paymentDate: "2030-11-25",
        currency: "EUR",
        amount: "1000.00",
      },
      lines: each(n, (line) => ({
        line,
        kind: "INV",
        documentNumber: `INV-${line}`,
        due: "12.00",
        paid: "10.00",
      })),
      deductions: each(n, (line) => [
        ...(line % 3 > 0 ? [{ line, reason: "DAMAGED", amount: "1.50" }] : []),
        ...(line % 3 > 1 ? [{ line, reason: "LATE", amount: "0.50" }] : []),
      ]).flat(),
    }),
  },
  {
    type: "PARTIN",
    outbound: "csv-to-partin",
    inbound: "partin-to-csv",
    document: (n) => ({
      rows: each(n, (line) => ({
        list_number: "PIN-1",
        issue_date: "2030-10-01",
        kind: "FULL",
        sender_gln: "9520000000011",
        recipient_gln: "9520000000035",
        role: "STORE",
        gln: "9520000000042",
        name: `SAMPLE STORE ${line}`,
        contact_purpose: "ORDERS",
        contact_name: "ORDER DESK",
      })),
    }),
  },
  {
    type: "IFTMIN",
    outbound: "csv-to-iftmin",
    inbound: "iftmin-to-csv",
    document: (n) => ({
      header: { transportNumber: "TRA-1", issueDate: "2030-10-20", packages: n * 2 },
      parties: [
        { role: "CONSIGNOR", gln: "9520000000035" },
        { role: "CARRIER", gln: "9520000000080" },
        { role: "CONSIGNEE", gln: "9520000000011" },
      ],
      lines: each(n, (line) => ({
        line,
        packages: 2,
        packageType: "PALLET",
        grossWeight: "412.5",
      })),
      // None, one or two for a line, each with its own number.
      packages: each(n, (line) => [
        ...(line % 3 > 0 ? [{ line, sscc: `39520000${1_000_000_000 + line * 2}` }] : []),
        ...(line % 3 > 1 ? [{ line, sscc: `39520000${1_000_000_001 + line * 2}` }] : []),
      ]).flat(),
    }),
  },
];

const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));

/** The document, counting in `reads` every property and item read of it. */
function counting(value: unknown, reads: { count: number }): unknown {
  if (typeof value !== "object" || value === null) return value;
  const copy = Object.assign(
    Array.isArray(value) ? [] : {},
    Object.fromEntries(Object.entries(value).map(([key, item]) => [key, counting(item, reads)])),
  );
  return new Proxy(copy, {
    get(target, key, receiver) {
      if (typeof key === "string") reads.count++;
      return Reflect.get(target, key, receiver);
    },
  });
}

/** The document through the four mappings of the two flows, with the reads of each. */
async function roundTrip({ outbound, inbound, document }: Long, lines: number) {
  const mappings = [
    ...(await loadFlow(`${flows}${outbound}/flow.yaml`)).mappings,
    ...(await loadFlow(`${flows}${inbound}/flow.yaml`)).mappings,
  ];
  const reads: [name: string, count: number][] = [];
  let current: unknown = document(lines);
  for (const mapping of mappings) {
    const counter = { count: 0 };
    // Plain data again for the next mapping, as the steps of the gateway give it.
    current = JSON.parse(
      JSON.stringify(await compileMapping(mapping, LIMITS).run(counting(current, counter))),
    );
    reads.push([mapping.name, counter.count]);
  }
  return { reads, result: current as Document };
}

/** Counting slows the mapping down, and it is the reads that are judged here, not the time. */
const LIMITS = { ...DEFAULT_LIMITS, timeoutMs: 60_000 };

describe.each(LONG)("a long $type", (long) => {
  it("costs each mapping reads in proportion to its lines, and comes back whole", async () => {
    const short = await roundTrip(long, 100);
    const four = await roundTrip(long, 400);
    expect(four.result).toEqual(long.document(400));
    for (const [i, [name, count]] of four.reads.entries()) {
      const before = (short.reads[i] as [string, number])[1];
      expect(before, name).toBeGreaterThan(100); // the document was read, line by line
      expect(count / before, name).toBeLessThan(4.1);
    }
  });
});

/*
 * A despatch does not come back as it went: a pallet of several lines, and lines over two pallets,
 * are grouped on the way. Each of its mappings is judged alone.
 */
describe("a long DESADV", () => {
  const document = (n: number): Document => ({
    rows: each(n, (row) => ({
      despatch_number: "DES-1",
      despatch_date: "2030-10-20",
      order_number: "PO-1",
      supplier_gln: "9520000000035",
      buyer_gln: "9520000000011",
      // Three rows to a pallet, and every fourth row goes on with the line before it.
      sscc: `3952${String(Math.ceil(row / 3)).padStart(14, "0")}`,
      line: String(row % 4 === 0 ? row - 1 : row),
      gtin: "9520000010010",
      quantity: "10",
      unit: "PCE",
    })),
  });

  it("costs each mapping reads in proportion to its lines, and keeps every row (#692)", async () => {
    const flow = { type: "DESADV", outbound: "csv-to-desadv", inbound: "desadv-to-csv", document };
    const short = await roundTrip(flow, 120);
    const four = await roundTrip(flow, 480);
    const rows = four.result["lines"] as Document[];
    expect(rows.map(({ line, sscc, quantity }) => [String(line), sscc, quantity]).sort()).toEqual(
      (document(480)["rows"] as Document[])
        .map(({ line, sscc, quantity }) => [line, sscc, quantity])
        .sort(),
    );
    for (const [i, [name, count]] of four.reads.entries()) {
      const before = (short.reads[i] as [string, number])[1];
      expect(count / before, name).toBeLessThan(4.1);
    }
  });
});
