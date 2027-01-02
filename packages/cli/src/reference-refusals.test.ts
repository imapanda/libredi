import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  buildInterchange,
  type Message,
  parseInterchanges,
  type RegistryView,
  readMessage,
  serializeData,
  validate,
} from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { compileMapping } from "@libredi/mapping";
import { createMappingPool } from "@libredi/mapping/pool";
import { afterAll, describe, expect, it } from "vitest";
import { loadFlow } from "./flow.ts";
import { convertInbound, convertOutbound } from "./pipeline.ts";

/*
 * The reference flows are copied by those who start: what one of them drops, its copies drop too
 * (#692). Each case here is a file a partner or an ERP can send, made from a fixture of the flow by
 * one change: the flow carries what changed to the other side, or refuses the file in words.
 */

/*
 * Against the registries of the sample corpus, or those of the real directories when their paths
 * are given, which are never committed (ADR 7; see docs/registry-generator.md):
 *
 *   LIBREDI_REGISTRIES=/path/to/d96a.json,/path/to/d01b.json pnpm --filter @libredi/cli test
 */
const paths = (process.env["LIBREDI_REGISTRIES"] ?? "").split(",").filter((path) => path !== "");
const registries: readonly RegistryView[] =
  paths.length === 0
    ? corpusRegistries
    : paths.map((path) => JSON.parse(readFileSync(path, "utf8")) as RegistryView);

const folder = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const pool = createMappingPool({ size: 1 });
afterAll(() => pool.close());

type Change = readonly [from: string, to: string];

function changed(text: string, changes: readonly Change[]): string {
  return changes.reduce((current, [from, to]) => {
    expect(current, `the fixture does not say ${from}`).toContain(from);
    return current.replace(from, to);
  }, text);
}

/** An interchange of one message whose UNT counts the segments it has after a change. */
function counted(edi: string): string {
  const from = edi.indexOf("UNH+");
  const segments = edi.slice(from, edi.indexOf("UNT+")).split("'").length;
  return edi.replace(/UNT\+[0-9]+\+/, `UNT+${segments}+`);
}

/** The ERP file of an EDIFACT fixture, changed. */
async function inbound(name: string, fixture: string, ...changes: Change[]): Promise<string> {
  const edi = readFileSync(`${folder}${name}/fixtures/${fixture}.edi`, "latin1");
  const bytes = Buffer.from(counted(changed(edi, changes)), "latin1");
  expect(validate(bytes, { registries: [...registries] }).issues).toEqual([]);
  const flow = await loadFlow(`${folder}${name}/flow.yaml`);
  const files = await convertInbound(flow, bytes, registries, pool);
  return new TextDecoder().decode(files[0]?.bytes);
}

/** The interchange of an ERP fixture, changed. */
async function outbound(name: string, fixture: string, ...changes: Change[]): Promise<string> {
  const flow = await loadFlow(`${folder}${name}/flow.yaml`);
  const text = changed(readFileSync(`${folder}${name}/fixtures/${fixture}.csv`, "utf8"), changes);
  const [file] = "files" in flow.format ? flow.format.files : [];
  const bytes = await convertOutbound(
    flow,
    { [file?.name as string]: new TextEncoder().encode(text) },
    registries,
    pool,
    { reference: "IC1", preparedAt: "2030-10-30T10:00" },
  );
  return Buffer.from(bytes).toString("latin1");
}

describe("orders-to-csv", () => {
  const order = (...changes: Change[]) => inbound("orders-to-csv", "po-0100", ...changes);

  it.each<[string, Change, RegExp]>([
    [
      "a cancellation",
      ["BGM+220+PO-0100+9", "BGM+220+PO-0100+1"],
      /PO-0100 is not a new one but a cancellation, and the ERP only books new orders/,
    ],
    [
      "a replacement",
      ["BGM+220+PO-0100+9", "BGM+220+PO-0100+5"],
      /is not a new one but a replacement/,
    ],
    ["a change", ["BGM+220+PO-0100+9", "BGM+220+PO-0100+4"], /is not a new one but of function 4/],
    [
      "a blanket order",
      ["BGM+220+PO-0100+9", "BGM+221+PO-0100+9"],
      /PO-0100 is a blanket order \(221\)/,
    ],
    ["a line taken out", ["LIN+1++", "LIN+1+2+"], /line 1 is not one to deliver \(action code 2\)/],
    [
      "two delivery dates",
      ["DTM+2:20301022:102'", "DTM+2:20301022:102'\nDTM+2:20301029:102'"],
      /PO-0100 gives several delivery dates: 20301022, 20301029/,
    ],
    [
      "a price for another unit than the quantity",
      ["PRI+AAA:1.00'", "PRI+AAA:1.00::::KGM'"],
      /line 1: the price is for KGM, and the quantity is in PCE/,
    ],
    [
      "a price of a kind it does not read",
      ["PRI+AAA:1.00'", "PRI+AAB:1.00'"],
      /line 1 gives a price that this mapping does not read: PRI AAB/,
    ],
    ["lines that are missing", ["CNT+2:3", "CNT+2:5"], /announces 5 lines \(CNT\+2\) and has 3/],
    [
      "a discount on the order",
      ["LIN+1++", "ALC+A'\nMOA+204:10.00'\nLIN+1++"],
      /PO-0100 has a discount or a charge on the whole \(ALC\)/,
    ],
    [
      "a discount on a line",
      ["LIN+2++", "ALC+A'\nMOA+204:1.00'\nLIN+2++"],
      /line 1 has a discount or a charge \(ALC\)/,
    ],
    [
      "free goods",
      ["QTY+21:12:PCE'", "QTY+21:12:PCE'\nQTY+192:2:PCE'"],
      /line 1 gives a quantity that this mapping does not read: QTY 192/,
    ],
    [
      "a price for a hundred",
      ["PRI+AAA:1.00'", "PRI+AAA:100.00:::100:PCE'"],
      /line 1: a price for 100 units/,
    ],
    [
      "a line with a delivery date of its own",
      ["QTY+21:12:PCE'", "QTY+21:12:PCE'\nDTM+2:20301029:102'"],
      /line 1 has a delivery date of its own, 20301029/,
    ],
    [
      "a line for several places",
      ["LIN+2++", "LOC+7'\nQTY+11:6:PCE'\nLIN+2++"],
      /line 1 is delivered in several parts or places/,
    ],
    [
      "a line in several parts",
      ["LIN+2++", "SCC+1'\nQTY+21:6:PCE'\nLIN+2++"],
      /line 1 is delivered in several parts or places/,
    ],
  ])("refuses %s", async (_, change, says) => {
    await expect(order(change)).rejects.toThrow(says);
  });

  it.each([
    [
      "the order",
      "DTM+2:20301022:102'\n",
      "DTM+64:20301020:102'\n",
      /PO-0100 gives a date that this mapping does not read: DTM 64/,
    ],
    [
      "a line",
      "QTY+21:12:PCE'\n",
      "DTM+63:20301029:102'\n",
      /line 1 gives a date that this mapping does not read: DTM 63/,
    ],
  ] as const)("refuses a date of %s that it does not read", async (_, after, date, says) => {
    await expect(order([after, `${after}${date}`])).rejects.toThrow(says);
  });

  it("takes an order without a function, a price for one, and the delivery date said again", async () => {
    const whole = await order();
    expect(
      await order(
        ["BGM+220+PO-0100+9", "BGM+220+PO-0100"],
        ["PRI+AAA:1.00'", "PRI+AAA:1.00:::1:PCE'"],
        ["QTY+21:12:PCE'", "QTY+21:12:PCE'\nDTM+2:20301022:102'"],
      ),
    ).toBe(whole);
  });

  it("passes over what orders nothing: discounts of zero, the units in the one sold (audit)", async () => {
    expect(
      await order(
        ["LIN+1++", "ALC+A'\nMOA+8:0.00'\nLIN+1++"],
        ["LIN+2++", "ALC+A'\nMOA+8:0.00'\nLIN+2++"],
        ["QTY+21:12:PCE'", "QTY+21:12:PCE'\nQTY+59:6:PCE'"],
        ["LIN+3++", "LIN+3+1+"],
      ),
    ).toBe(await order());
  });

  it("reads the second half of a description, and the supplier's number wherever PIA has it", async () => {
    const whole = await order();
    expect(
      await order(
        ["SAMPLE BISCUITS 200G", "SAMPLE BISC:UITS 200G"],
        ["PIA+1+SUP-001:SA", "PIA+1+BUY-9:IN+SUP-001:SA"],
      ),
    ).toBe(whole);
  });
});

// 14.40 off the lines at 20 %: 72.00 - 14.40 = 57.60, whose tax is 11.52.
const discount: Change[] = [
  ["LIN+1++", "ALC+A++++:::LOYALTY'\nMOA+204:14.40'\nTAX+7+VAT+++:::20+S'\nLIN+1++"],
  ["MOA+176:18.36'", "MOA+125:129.60'\nMOA+176:15.48'"],
  ["MOA+77:162.36'", "MOA+77:145.08'"],
  ["MOA+9:162.36'", "MOA+9:145.08'"],
  ["MOA+125:72.00'\nMOA+124:14.40'", "MOA+125:57.60'\nMOA+124:11.52'"],
];

describe("invoic-to-csv", () => {
  const invoice = (...changes: Change[]) => inbound("invoic-to-csv", "inv-2030-0001", ...changes);

  it("gives a discount on the invoice its row, and the net total that counts it", async () => {
    const file = await invoice(...discount);
    expect(file).toContain("\r\nA;DIS;14,40;20;LOYALTY\r\n");
    expect(file).toMatch(/^.*H;INV;INV-2030-0001;.*;129,60;15,48;145,08;/);
  });

  it("refuses totals that forget the discount, or that do not count it", async () => {
    const [alc, [from]] = discount as [Change, Change];
    await expect(invoice(alc)).rejects.toThrow(
      /INV-2030-0001 has a discount or a charge, and no net total that counts it \(MOA 125\)/,
    );
    await expect(invoice(alc, [from, `MOA+125:144.00'\n${from}`])).rejects.toThrow(
      /CANONICAL_INVALID in totals\.netTotal: it is 144\.00, and the lines, less the discounts, plus the charges, make 129\.60/,
    );
  });

  it("gives what was paid in advance its row, and what is left to pay", async () => {
    const prepaid: Change = ["MOA+9:162.36'", "MOA+113:50.00'\nMOA+9:112.36'"];
    expect(await invoice(prepaid)).toBe(`${await invoice()}P;50,00;112,36\r\n`);
  });

  it("refuses a discount in another currency", async () => {
    const [[from, to], ...others] = discount as [Change, ...Change[]];
    const dollars: Change = [from, to.replace("204:14.40", "204:14.40:USD")];
    await expect(invoice(dollars, ...others)).rejects.toThrow(
      /the amount 14\.40 is in USD, and the invoice in EUR/,
    );
  });

  it("refuses totals that count a tax other than the VAT (audit)", async () => {
    await expect(
      invoice(
        ["MOA+176:18.36'", "MOA+176:19.08'"],
        ["MOA+77:162.36'", "MOA+77:163.08'"],
        ["MOA+9:162.36'", "MOA+9:163.08'"],
        ["MOA+124:14.40'", "MOA+124:14.40'\nTAX+7+ENV+++:::1+S'\nMOA+125:72.00'\nMOA+124:0.72'"],
      ),
    ).rejects.toThrow(/INV-2030-0001 count a tax that is not the VAT: ENV/);
  });

  it("passes over a discount of zero, which some partners always send (audit)", async () => {
    expect(await invoice(["LIN+1++", "ALC+A'\nMOA+8:0.00'\nLIN+1++"])).toBe(await invoice());
  });

  it("reads the VAT of a line that has another tax before it", async () => {
    const eco: Change = [
      "TAX+7+VAT+++:::20+S'\nUNS",
      "TAX+7+ENV+++:::1+S'\nTAX+7+VAT+++:::20+S'\nUNS",
    ];
    expect(await invoice(eco)).toBe(await invoice());
  });

  it("reads a rate written with a comma, as the directory lets a partner write it", async () => {
    const comma: Change = ["TAX+7+VAT+++:::5.5+S'", "TAX+7+VAT+++:::5,5+S'"];
    // Twice on the lines and once in the totals.
    expect(await invoice(comma, comma, comma)).toBe(await invoice());
  });

  it.each<[string, Change, RegExp]>([
    [
      "a cancellation",
      ["BGM+380+INV-2030-0001+9", "BGM+380+INV-2030-0001+1"],
      /INV-2030-0001 is not a new one \(message function 1\)/,
    ],
    [
      "an amount in another currency",
      ["MOA+77:162.36'", "MOA+77:162.36:USD'"],
      /the amount 162\.36 is in USD, and the invoice in EUR/,
    ],
    [
      "a price for a hundred",
      ["PRI+AAA:1.00'", "PRI+AAA:100.00:::100:PCE'"],
      /line 1: a price for 100 units/,
    ],
    [
      "a price for another unit than the quantity",
      ["PRI+AAA:1.00'", "PRI+AAA:1.00::::KGM'"],
      /line 1: the price is for KGM, and the quantity is in PCE/,
    ],
    [
      "an amount due that it does not explain",
      ["MOA+9:162.36'", "MOA+9:100.00'"],
      /CANONICAL_INVALID in totals\.payableAmount: it is 100\.00, and the gross total, .* makes 162\.36/,
    ],
    [
      "a discount without its amount",
      ["LIN+1++", "ALC+A'\nLIN+1++"],
      /a discount or charge on the invoice has no amount/,
    ],
  ])("refuses %s", async (_, change, says) => {
    await expect(invoice(change)).rejects.toThrow(says);
  });
});

describe("invoic-to-einvoice", () => {
  /** The amounts that the partner mapping of a flow reads in the message of invoic-to-csv, changed. */
  async function amountsOf(name: string, changes: readonly Change[]) {
    const edi = readFileSync(`${folder}invoic-to-csv/fixtures/inv-2030-0001.edi`, "latin1");
    const bytes = Buffer.from(counted(changed(edi, changes)), "latin1");
    expect(validate(bytes, { registries: [...registries] }).issues).toEqual([]);
    const [message] = parseInterchanges(bytes).interchanges[0]?.items ?? [];
    const [partner] = (await loadFlow(`${folder}${name}/flow.yaml`)).mappings;
    const invoice = (await compileMapping(partner as NonNullable<typeof partner>).run(
      readMessage(message as Message, registries),
    )) as Record<string, unknown> & { lines: Record<string, unknown>[] };
    const { documentNumber, currency, adjustments, taxSubtotals, totals } = invoice;
    const lines = invoice.lines.map(({ quantity, unitPrice, lineAmount, tax }) => ({
      quantity,
      unitPrice,
      lineAmount,
      tax,
    }));
    return { documentNumber, currency, adjustments, taxSubtotals, totals, lines };
  }

  const comma: Change = ["TAX+7+VAT+++:::5.5+S'", "TAX+7+VAT+++:::5,5+S'"];
  const alc = discount[0] as Change;

  // It reads the same message as invoic-to-csv: what is read there is read here, and gives the same.
  it.each<[string, Change[]]>([
    ["the invoice as it is", []],
    ["a discount on the invoice", discount],
    ["a charge on it", discount.map(([from, to]) => [from, to.replace("ALC+A", "ALC+C")])],
    ["a discount of zero", [["LIN+1++", "ALC+A'\nMOA+8:0.00'\nLIN+1++"]]],
    ["rates with a comma", [comma, comma, comma]],
    ["what was paid in advance", [["MOA+9:162.36'", "MOA+113:50.00'\nMOA+9:112.36'"]]],
    ["a price for a hundred", [["PRI+AAA:1.00'", "PRI+AAA:100.00:::100:PCE'"]]],
    ["no message function", [["BGM+380+INV-2030-0001+9", "BGM+380+INV-2030-0001"]]],
  ])("reads the amounts that invoic-to-csv reads (#692): %s", async (_, changes) => {
    const read = await amountsOf("invoic-to-csv", changes);
    expect(read.lines).toHaveLength(3);
    expect(await amountsOf("invoic-to-einvoice", changes)).toEqual(read);
  });

  it.each<[string, Change[], RegExp]>([
    [
      "a cancellation",
      [["BGM+380+INV-2030-0001+9", "BGM+380+INV-2030-0001+1"]],
      /not an original \(BGM function 1\)/,
    ],
    [
      "an amount in another currency",
      [["MOA+77:162.36'", "MOA+77:162.36:USD'"]],
      /is in EUR and has amounts in USD/,
    ],
    [
      "a price for another unit than the quantity",
      [["PRI+AAA:1.00'", "PRI+AAA:1.00::::KGM'"]],
      /line 1 has its price per KGM/,
    ],
    [
      "a discount without its amount",
      [["LIN+1++", "ALC+A'\nLIN+1++"]],
      /a discount or charge on the invoice has no amount/,
    ],
    [
      "a net total that does not count the discount",
      [alc],
      /INV-2030-0001 has a discount or a charge, and no net total that counts it \(MOA 125\)/,
    ],
    [
      "totals that count a tax other than the VAT",
      [["MOA+124:14.40'", "MOA+124:14.40'\nTAX+7+ENV+++:::1+S'\nMOA+125:72.00'\nMOA+124:0.72'"]],
      /a tax that is not VAT/,
    ],
  ])("refuses what invoic-to-csv refuses (#692): %s", async (_, changes, says) => {
    await expect(amountsOf("invoic-to-csv", changes)).rejects.toThrow();
    await expect(amountsOf("invoic-to-einvoice", changes)).rejects.toThrow(says);
  });

  it("refuses a tax next to the VAT of a line, which invoic-to-csv passes over", async () => {
    // An electronic invoice carries one tax for each line, and what it does not carry is named.
    const eco: Change = [
      "TAX+7+VAT+++:::20+S'\nUNS",
      "TAX+7+ENV+++:::1+S'\nTAX+7+VAT+++:::20+S'\nUNS",
    ];
    await expect(amountsOf("invoic-to-csv", [eco])).resolves.toBeDefined();
    await expect(amountsOf("invoic-to-einvoice", [eco])).rejects.toThrow(/a tax that is not VAT/);
  });

  it("writes the discount of an invoice, and the price for a hundred", async () => {
    const xml = await inbound(
      "invoic-to-einvoice",
      "cn-2030-0201",
      ["LIN+1++", "ALC+A++++:::LOYALTY'\nMOA+204:4.00'\nTAX+7+VAT+++:::20+S'\nLIN+1++"],
      ["MOA+176:4.80'", "MOA+125:20.00'\nMOA+176:4.00'"],
      ["MOA+77:28.80'", "MOA+77:24.00'"],
      ["MOA+9:28.80'", "MOA+9:24.00'"],
      ["MOA+125:24.00'\nMOA+124:4.80'", "MOA+125:20.00'\nMOA+124:4.00'"],
      ["PRI+AAA:12.00'", "PRI+AAA:1200.00:::100:PCE'"],
    );
    expect(xml).toContain("<cbc:AllowanceChargeReason>LOYALTY</cbc:AllowanceChargeReason>");
    expect(xml).toMatch(/<cbc:BaseQuantity[^>]*>100<\/cbc:BaseQuantity>/);
    expect(xml).toMatch(/<cbc:TaxExclusiveAmount[^>]*>20\.00<\/cbc:TaxExclusiveAmount>/);
  });
});

describe("csv-to-invoic", () => {
  const invoices = (...changes: Change[]) => outbound("csv-to-invoic", "inv-2030-0101", ...changes);

  it("refuses a credit note with a negative total, which its kind would take off twice", async () => {
    await expect(invoices(["EUR;24,00;4,80;28,80;", "EUR;-24,00;-4,80;-28,80;"])).rejects.toThrow(
      /\(document 2\): CANONICAL_INVALID in totals\.grossTotal: it is -28\.80, and the amounts of a credit note are positive/,
    );
  });
});

describe("the canonical invoice to INVOIC, and back", () => {
  /** An invoice through csv-to-invoic's partner mapping, then invoic-to-csv's. */
  async function thereAndBack(invoice: Record<string, unknown>) {
    const there = await loadFlow(`${folder}csv-to-invoic/flow.yaml`);
    const back = await loadFlow(`${folder}invoic-to-csv/flow.yaml`);
    const mapped = async (flow: typeof there, index: number, input: unknown) =>
      compileMapping(flow.mappings.at(index) as (typeof flow.mappings)[number]).run(input);
    const document = await mapped(there, -1, invoice);
    const bytes = serializeData(
      buildInterchange(
        {
          ...(there.envelope as NonNullable<typeof there.envelope>),
          reference: "IC1",
          preparedAt: "2030-10-30T10:00",
        },
        [{ ...there.message, reference: "1", document }],
        registries,
      ),
    );
    expect(validate(bytes, { registries: [...registries] }).issues).toEqual([]);
    const [message] = parseInterchanges(bytes).interchanges[0]?.items ?? [];
    const edi = Buffer.from(bytes).toString("latin1");
    return { edi, read: await mapped(back, 0, readMessage(message as Message, registries)) };
  }
  const example = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL("../../../contracts/canonical/v1/examples/invoice.json", import.meta.url),
      ),
      "utf8",
    ),
  ) as Record<string, unknown> & { lines: Record<string, unknown>[] };

  it("keeps the charge of our own example, its notes and a price for a hundred (#692)", async () => {
    const [first, ...others] = example.lines;
    const [charge] = example["adjustments"] as Record<string, unknown>[];
    const price = { amount: "100.00", basisQuantity: "100" };
    const { edi, read } = await thereAndBack({
      ...example,
      notes: ["DELIVERED TO THE BACK DOOR"],
      // UNOA, the character set of this partner, has capitals only.
      adjustments: [{ ...charge, reason: "TRANSPORT" }],
      lines: [{ ...first, unitPrice: price }, ...others],
    });
    expect(edi).toContain("ALC+C++++:::TRANSPORT'\nMOA+23:10.00'\nTAX+7+VAT+++:::20+S'");
    expect(edi).toContain("FTX+AAI+++DELIVERED TO THE BACK DOOR'");
    expect(edi).toContain("MOA+79:144.00'\nMOA+125:154.00'");
    expect(edi).toContain("PRI+AAA:100.00:::100'");
    expect(read["adjustments"]).toEqual([{ ...charge, reason: "TRANSPORT" }]);
    expect(read["totals"]).toEqual(example["totals"]);
    expect(read["taxSubtotals"]).toEqual(example["taxSubtotals"]);
    expect((read["lines"] as Record<string, unknown>[])[0]?.["unitPrice"]).toEqual(price);
  });

  it("refuses a tax category the partner has no code for, rather than leave it out", async () => {
    const lines = example.lines.map((line) => ({ ...line, tax: { category: "export" } }));
    await expect(thereAndBack({ ...example, lines })).rejects.toThrow(
      /no code for the tax category export/,
    );
  });
});

describe("csv-to-desadv", () => {
  const despatch = (...changes: Change[]) => outbound("csv-to-desadv", "des-0001", ...changes);
  const second =
    "DES-0001,2030-10-20,2030-10-21,PO-0001,9520000000035,9520000000011,9520000000028,395200000000000012,2,9520000010027,24,PCE,";

  it.each<[string, string, RegExp]>([
    [
      "two orders that number their lines alike",
      second.replace("PO-0001", "PO-0002").replace(",2,9", ",1,9"),
      /line 1 is given for several orders or products/,
    ],
    [
      "two products for one line",
      second.replace(",2,9", ",1,9"),
      /line 1 is given for several orders or products/,
    ],
    [
      "two places",
      second.replace("9520000000028", "9520000000042"),
      /DES-0001 do not agree on ship_to_gln/,
    ],
    [
      "two dates",
      second.replace("2030-10-21", "2030-10-29"),
      /DES-0001 do not agree on delivery_date/,
    ],
    [
      "a place that one row does not give",
      second.replace("9520000000028", ""),
      /DES-0001 do not agree on ship_to_gln/,
    ],
  ])("refuses a file whose rows give %s", async (_, row, says) => {
    await expect(despatch([second, row])).rejects.toThrow(says);
  });

  it("refuses a product that one row of a line does not give", async () => {
    await expect(despatch([second, second.replace(",2,9520000010027", ",1,")])).rejects.toThrow(
      /line 1 is given for several orders or products/,
    );
  });

  it("refuses a canonical despatch of which a line is in no package, and would not be written", async () => {
    const flow = await loadFlow(`${folder}csv-to-desadv/flow.yaml`);
    const partner = flow.mappings.at(-1) as (typeof flow.mappings)[number];
    const advice = partner.fixtures[0]?.input as { lines: object[] };
    const loose = { lineNumber: 3, product: { gtin: "9520000010034" }, quantity: { value: "1" } };
    await expect(
      compileMapping(partner).run({ ...advice, lines: [...advice.lines, loose] }),
    ).rejects.toThrow(/some lines of the despatch DES-0001 are in no package/);
  });

  it("refuses pallets that hold less of a line than the line says (#692, libredi lint)", async () => {
    const flow = await loadFlow(`${folder}csv-to-desadv/flow.yaml`);
    const partner = flow.mappings.at(-1) as (typeof flow.mappings)[number];
    const advice = structuredClone(partner.fixtures[0]?.input) as {
      packages: { contents: { quantity: { value: string } }[] }[];
    };
    const [held] = advice.packages[0]?.contents ?? [];
    (held as { quantity: { value: string } }).quantity.value = "36";
    await expect(compileMapping(partner).run(advice)).rejects.toThrow(
      /the packages hold 36 of line 1, and the line is of 48/,
    );
  });

  it("covers two orders whose lines have numbers of their own", async () => {
    const edi = await despatch([second, second.replace("PO-0001", "PO-0002")]);
    expect(edi).toContain("RFF+ON:PO-0001'\nRFF+ON:PO-0002'");
  });

  it("counts the lines it writes when one is spread over two pallets, and the way back keeps both", async () => {
    const edi = await despatch([
      second,
      second.replace(
        "395200000000000012,2,9520000010027,24",
        "395200000000000029,1,9520000010010,24",
      ),
    ]);
    expect(edi.match(/LIN\+1\+/g)).toHaveLength(2);
    expect(edi).toContain("CNT+2:2'");
    const back = await loadFlow(`${folder}desadv-to-csv/flow.yaml`);
    const files = await convertInbound(back, Buffer.from(edi, "latin1"), registries, pool);
    const rows = new TextDecoder().decode(files[0]?.bytes).split("\r\n").slice(1, 3);
    expect(rows).toEqual([
      "L;1;9520000010010;48;PCE;395200000000000012",
      "L;1;9520000010010;24;PCE;395200000000000029",
    ]);
  });
});

describe("desadv-to-csv", () => {
  const advice = (...changes: Change[]) => inbound("desadv-to-csv", "des-0002", ...changes);

  it.each<[string, Change[], RegExp]>([
    [
      "a cancellation",
      [["BGM+351+DES-0002+9", "BGM+351+DES-0002+1"]],
      /DES-0002 is not a new one \(message function 1\)/,
    ],
    [
      "one line for two products",
      [["LIN+2++", "LIN+1++"]],
      /line 1 is given for several products: 9520000010010 \(EN\), 9520000010027 \(EN\)/,
    ],
    [
      "one line for two products, numbered in two ways (audit)",
      [["LIN+2++9520000010027:EN", "LIN+1++012345678905:UP"]],
      /line 1 is given for several products: 9520000010010 \(EN\), 012345678905 \(UP\)/,
    ],
    [
      "one package with the numbers of two (audit)",
      [["GIN+BJ+395200000000000029'", "GIN+BJ+395200000000000029+395200000000000043'"]],
      /package 1 has several SSCCs \(395200000000000029, 395200000000000043\)/,
    ],
    [
      "a package inside another that has its number (audit)",
      [["CPS+2'", "CPS+2+1'"]],
      /package 2 is inside package 1, which has an SSCC of its own/,
    ],
    [
      "one line in two units",
      [
        ["LIN+2++9520000010027", "LIN+1++9520000010010"],
        ["QTY+12:24:PCE", "QTY+12:2:CT"],
      ],
      /line 1 is in several units: PCE, CT/,
    ],
  ])("refuses %s", async (_, changes, says) => {
    await expect(advice(...changes)).rejects.toThrow(says);
  });
});

describe("csv-to-ordrsp", () => {
  const confirmation = (...changes: Change[]) => outbound("csv-to-ordrsp", "ors-1000", ...changes);
  const second = "ORS-1000;2030-10-16;2030-10-24;PO-1000;9520000000011;9520000000035;2;";

  it.each<[string, Change, RegExp]>([
    [
      "rows of two orders",
      [second, second.replace("PO-1000", "PO-1001")],
      /ORS-1000 do not agree on order_number/,
    ],
    [
      "rows with two delivery dates",
      [second, second.replace("2030-10-24", "2030-10-31")],
      /ORS-1000 do not agree on delivery_date/,
    ],
    [
      "an unknown status",
      ["9520000010027;C;", "9520000010027;X;"],
      /line 2 has an unknown status X/,
    ],
  ])("refuses %s", async (_, change, says) => {
    await expect(confirmation(change)).rejects.toThrow(says);
  });
});

describe("a confirmation with a line refused", () => {
  it("has the delivery date of the others, when that line has none (audit)", async () => {
    const third = "ORS-1000;2030-10-16;2030-10-24;PO-1000;9520000000011;9520000000035;3;";
    const first = third.replace(";3;", ";1;");
    const whole = await outbound("csv-to-ordrsp", "ors-1000");
    expect(whole).toContain("DTM+2:20301024:102'");
    const none: Change = [third, third.replace("2030-10-24", "")];
    expect(await outbound("csv-to-ordrsp", "ors-1000", none)).toBe(whole);
    // The line refused may come first.
    const change: Change[] = [
      [`${first}9520000010010;A;12;12;`, `${first.replace("2030-10-24", "")}9520000010010;R;12;0;`],
    ];
    expect(await outbound("csv-to-ordrsp", "ors-1000", ...change)).toContain("DTM+2:20301024:102'");
  });
});

describe("ordrsp-to-csv", () => {
  it.each<[string, Change, RegExp]>([
    [
      "a price for another unit than the quantity",
      ["PRI+AAA:1.00'", "PRI+AAA:1.00::::KGM'"],
      /line 1: the price is for KGM, and the quantity is in PCE/,
    ],
    [
      "an answer to two orders",
      ["RFF+ON:PO-0100'", "RFF+ON:PO-0100'\nRFF+ON:PO-0101'"],
      /answers several orders \(PO-0100, PO-0101\), and the file has one/,
    ],
  ])("refuses %s (audit)", async (_, change, says) => {
    await expect(inbound("ordrsp-to-csv", "ors-0100", change)).rejects.toThrow(says);
  });

  it("refuses a price for a hundred", async () => {
    await expect(
      inbound("ordrsp-to-csv", "ors-0100", ["PRI+AAA:1.00'", "PRI+AAA:100.00:::100:PCE'"]),
    ).rejects.toThrow(/line 1: a price for 100 units/);
  });
});
