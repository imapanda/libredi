import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import type { EInvoiceFormat } from "@libredi/einvoice";
import { compileMapping } from "@libredi/mapping";
import { createMappingPool } from "@libredi/mapping/pool";
import { afterAll, describe, expect, it } from "vitest";
import { type Flow, loadFlow } from "./flow.ts";
import { convertInbound } from "./pipeline.ts";
import { longInvoic, longInvoicTotals } from "./testing/long-invoic.ts";

/*
 * The cases of examples/flows/invoic-to-einvoice/cases, from EDIFACT to both syntaxes of EN 16931.
 * What each electronic invoice says is written here by hand, and read back from the XML: the two
 * syntaxes must say the same. scripts/en16931-validate.sh gives the same files to the official
 * validation artefacts, which know the rules of an invoice but not what the message said.
 */

const folder = fileURLToPath(
  new URL("../../../examples/flows/invoic-to-einvoice/", import.meta.url),
);

/** What an electronic invoice says, in an order and in words that do not depend on its syntax. */
interface Facts {
  kind: "invoice" | "credit note";
  /** Quantity, unit, price (and what it is for), amount, and its discounts and charges. */
  lines: string[];
  /** Discounts and charges of the whole invoice. */
  adjustments?: string[];
  /** Per category and rate. */
  vat: string[];
  totals: string;
  notes?: string[];
  corrects?: string[];
}

const all = (xml: string, tag: string) =>
  [...xml.matchAll(new RegExp(`<${tag}(?: [^>]*)?>([^<]*)</${tag}>`, "g"))].map(([, text]) => text);
const one = (xml: string, tag: string) => all(xml, tag)[0];
const blocks = (xml: string, tag: string) =>
  [...xml.matchAll(new RegExp(`<${tag}(?: [^>]*)?>(.*?)</${tag}>`, "gs"))].map(
    ([, inner]) => inner ?? "",
  );
const attribute = (xml: string, tag: string, name: string) =>
  new RegExp(`<${tag} [^>]*${name}="([^"]*)"`).exec(xml)?.[1];

const lineOf = (of: {
  quantity: string | undefined;
  unit: string | undefined;
  price: string | undefined;
  basis: string | undefined;
  amount: string | undefined;
  adjustments: string[];
}) =>
  [
    `${of.quantity} ${of.unit} at ${of.price}${of.basis === undefined ? "" : ` per ${of.basis}`}`,
    ...of.adjustments,
    `= ${of.amount}`,
  ].join(" ");

const adjustmentOf = (charge: string | undefined, amount: string | undefined, reason?: string) =>
  `${charge === "true" ? "+" : "-"}${amount} ${reason}`;

const vatOf = (of: Record<"category" | "rate" | "base" | "tax" | "reason", string | undefined>) =>
  `${of.category} ${of.rate}: ${of.tax} on ${of.base}${of.reason === undefined ? "" : ` (${of.reason})`}`;

const totalsOf = (of: Record<string, string | undefined>) =>
  Object.entries(of)
    .flatMap(([name, value]) => (value === undefined ? [] : [`${name} ${value}`]))
    .join(", ");

const given = (facts: Required<Facts>): Facts =>
  Object.fromEntries(
    Object.entries(facts).filter(
      ([name, value]) =>
        !["adjustments", "notes", "corrects"].includes(name) || (value as string[]).length > 0,
    ),
  ) as unknown as Facts;

function factsOfUbl(xml: string): Facts {
  const credit = xml.includes("<cbc:CreditNoteTypeCode>381<");
  const lineTag = credit ? "cac:CreditNoteLine" : "cac:InvoiceLine";
  const quantity = credit ? "cbc:CreditedQuantity" : "cbc:InvoicedQuantity";
  const header = xml.slice(0, xml.indexOf(`<${lineTag}>`));
  const adjustments = (of: string) =>
    blocks(of, "cac:AllowanceCharge").map((a) => {
      const tax = blocks(a, "cac:TaxCategory")[0];
      const text = adjustmentOf(
        one(a, "cbc:ChargeIndicator"),
        one(a, "cbc:Amount"),
        one(a, "cbc:AllowanceChargeReason"),
      );
      return tax === undefined ? text : `${text}, ${one(tax, "cbc:ID")} ${one(tax, "cbc:Percent")}`;
    });
  const [vat = "", accounting] = blocks(header, "cac:TaxTotal");
  const total = blocks(header, "cac:LegalMonetaryTotal")[0] ?? "";
  const currency = one(header, "cbc:DocumentCurrencyCode");
  // The due date of a credit note has another place, and its text none: only the amounts are read.
  return given({
    kind: credit ? "credit note" : "invoice",
    lines: blocks(xml, lineTag).map((line) =>
      lineOf({
        quantity: one(line, quantity),
        unit: attribute(line, quantity, "unitCode"),
        price: one(line, "cbc:PriceAmount"),
        basis: one(line, "cbc:BaseQuantity"),
        amount: one(line, "cbc:LineExtensionAmount"),
        adjustments: adjustments(line),
      }),
    ),
    adjustments: adjustments(header),
    vat: blocks(vat, "cac:TaxSubtotal").map((subtotal) =>
      vatOf({
        category: one(subtotal, "cbc:ID"),
        rate: one(subtotal, "cbc:Percent"),
        base: one(subtotal, "cbc:TaxableAmount"),
        tax: one(subtotal, "cbc:TaxAmount"),
        reason: one(subtotal, "cbc:TaxExemptionReason"),
      }),
    ),
    totals: `${currency}: ${totalsOf({
      lines: one(total, "cbc:LineExtensionAmount"),
      discounts: one(total, "cbc:AllowanceTotalAmount"),
      charges: one(total, "cbc:ChargeTotalAmount"),
      net: one(total, "cbc:TaxExclusiveAmount"),
      VAT: one(vat, "cbc:TaxAmount"),
      [`VAT in ${one(header, "cbc:TaxCurrencyCode")}`]:
        accounting === undefined ? undefined : one(accounting, "cbc:TaxAmount"),
      gross: one(total, "cbc:TaxInclusiveAmount"),
      prepaid: one(total, "cbc:PrepaidAmount"),
      due: one(total, "cbc:PayableAmount"),
    })}`,
    // Before the currency: the payment terms, which are a note too, come after it.
    notes: all(
      header.slice(0, header.indexOf("<cbc:DocumentCurrencyCode")),
      "cbc:Note",
    ) as string[],
    corrects: blocks(header, "cac:BillingReference").map(
      (reference) => `${one(reference, "cbc:ID")} of ${one(reference, "cbc:IssueDate")}`,
    ),
  });
}

function factsOfCii(xml: string): Facts {
  const settlement = blocks(xml, "ram:ApplicableHeaderTradeSettlement")[0] ?? "";
  const total = blocks(settlement, "ram:SpecifiedTradeSettlementHeaderMonetarySummation")[0] ?? "";
  const adjustments = (of: string) =>
    blocks(of, "ram:SpecifiedTradeAllowanceCharge").map((a) => {
      const text = adjustmentOf(
        one(a, "udt:Indicator"),
        one(a, "ram:ActualAmount"),
        one(a, "ram:Reason"),
      );
      const rate = one(a, "ram:RateApplicablePercent");
      return rate === undefined ? text : `${text}, ${one(a, "ram:CategoryCode")} ${rate}`;
    });
  const [tax, accounting] = all(total, "ram:TaxTotalAmount");
  return given({
    kind: xml.includes("<ram:TypeCode>381<") ? "credit note" : "invoice",
    lines: blocks(xml, "ram:IncludedSupplyChainTradeLineItem").map((line) =>
      lineOf({
        quantity: one(line, "ram:BilledQuantity"),
        unit: attribute(line, "ram:BilledQuantity", "unitCode"),
        price: one(line, "ram:ChargeAmount"),
        basis: one(line, "ram:BasisQuantity"),
        amount: one(line, "ram:LineTotalAmount"),
        adjustments: adjustments(line),
      }),
    ),
    adjustments: adjustments(settlement),
    vat: blocks(settlement, "ram:ApplicableTradeTax").map((subtotal) =>
      vatOf({
        category: one(subtotal, "ram:CategoryCode"),
        rate: one(subtotal, "ram:RateApplicablePercent"),
        base: one(subtotal, "ram:BasisAmount"),
        tax: one(subtotal, "ram:CalculatedAmount"),
        reason: one(subtotal, "ram:ExemptionReason"),
      }),
    ),
    totals: `${one(settlement, "ram:InvoiceCurrencyCode")}: ${totalsOf({
      lines: one(total, "ram:LineTotalAmount"),
      discounts: one(total, "ram:AllowanceTotalAmount"),
      charges: one(total, "ram:ChargeTotalAmount"),
      net: one(total, "ram:TaxBasisTotalAmount"),
      VAT: tax,
      [`VAT in ${one(settlement, "ram:TaxCurrencyCode")}`]: accounting,
      gross: one(total, "ram:GrandTotalAmount"),
      prepaid: one(total, "ram:TotalPrepaidAmount"),
      due: one(total, "ram:DuePayableAmount"),
    })}`,
    notes: all(blocks(xml, "rsm:ExchangedDocument")[0] ?? "", "ram:Content") as string[],
    corrects: blocks(settlement, "ram:InvoiceReferencedDocument").map(
      (reference) =>
        `${one(reference, "ram:IssuerAssignedID")} of ${one(
          reference,
          "qdt:DateTimeString",
        )?.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3")}`,
    ),
  });
}

/** What the format of the flow adds to every invoice, after the notes of the message. */
const ADDED_NOTES = [
  "Late payment: a fictitious rate of 0 %, and a fictitious fixed charge of 0 EUR",
  "Livraisons de biens",
];

const CASES: Record<string, Facts> = {
  // The third line has a net price: the discount that its price already counts is not written.
  "discounts-and-charges": {
    kind: "invoice",
    lines: [
      "120 H87 at 1.15 -6.90 PROMOTION -3.10 VOLUME = 128.00",
      "48 H87 at 2.35 +4.80 DEPOSIT ON BOTTLES = 117.60",
      "30 H87 at 4.99 = 149.70",
    ],
    adjustments: [
      "-12.50 LOYALTY, S 5.5",
      "-7.25 LOYALTY, S 20",
      "+18.00 TRANSPORT, S 20",
      "+6.00 PALLETS, S 20",
    ],
    vat: ["S 5.5: 12.82 on 233.10", "S 20: 33.29 on 166.45"],
    totals:
      "EUR: lines 395.30, discounts 19.75, charges 24.00, net 399.55, VAT 46.11, gross 445.66, due 445.66",
    notes: ["SAMPLE NOTE OF THE SUPPLIER"],
  },
  "vat-rates-and-exemption": {
    kind: "invoice",
    lines: [
      "10 H87 at 12 = 120.00",
      "10 H87 at 8 = 80.00",
      "10 H87 at 2.5 = 25.00",
      "10 H87 at 1.2 = 12.00",
      "1 H87 at 50 = 50.00",
    ],
    vat: [
      "S 20: 24.00 on 120.00",
      "S 10: 8.00 on 80.00",
      "S 5.5: 1.38 on 25.00",
      "S 2.1: 0.25 on 12.00",
      "E 0: 0.00 on 50.00 (FICTITIOUS EXEMPTION, ARTICLE 000)",
    ],
    totals: "EUR: lines 287.00, net 287.00, VAT 33.63, gross 320.63, due 320.63",
  },
  "partly-prepaid": {
    kind: "invoice",
    lines: ["10 H87 at 12 = 120.00", "10 H87 at 2.5 = 25.00"],
    vat: ["S 20: 24.00 on 120.00", "S 5.5: 1.38 on 25.00"],
    totals: "EUR: lines 145.00, net 145.00, VAT 25.38, gross 170.38, prepaid 100.00, due 70.38",
  },
  // Nothing is due: no due date is given, and none is asked for.
  "fully-prepaid": {
    kind: "invoice",
    lines: ["10 H87 at 12 = 120.00"],
    vat: ["S 20: 24.00 on 120.00"],
    totals: "EUR: lines 120.00, net 120.00, VAT 24.00, gross 144.00, prepaid 144.00, due 0.00",
  },
  // 40 times 0.02 of tax, when 13.20 at 5.5 % is 0.73: the amount of the message is kept.
  "vat-rounded-by-line": {
    kind: "invoice",
    lines: Array(40).fill("1 H87 at 0.33 = 0.33"),
    vat: ["S 5.5: 0.80 on 13.20"],
    totals: "EUR: lines 13.20, net 13.20, VAT 0.80, gross 14.00, due 14.00",
  },
  "prices-with-a-basis": {
    kind: "invoice",
    lines: [
      "2500 H87 at 13.4275 per 1000 = 33.57",
      "1250.5 KGM at 0.4567 = 571.10",
      "0.75 LTR at 10.3333 per 1 = 7.75",
    ],
    vat: ["S 20: 6.71 on 33.57", "S 5.5: 31.84 on 578.85"],
    totals: "EUR: lines 612.42, net 612.42, VAT 38.55, gross 650.97, due 650.97",
  },
  "foreign-currency": {
    kind: "invoice",
    lines: ["100 H87 at 13.2 = 1320.00", "40 H87 at 2.75 = 110.00"],
    vat: ["S 20: 264.00 on 1320.00", "S 5.5: 6.05 on 110.00"],
    totals:
      "USD: lines 1430.00, net 1430.00, VAT 270.05, VAT in EUR 243.05, gross 1700.05, due 1700.05",
  },
  "credit-note-with-adjustments": {
    kind: "credit note",
    lines: ["12 H87 at 1.15 -0.69 PROMOTION = 13.11", "3 H87 at 4.99 = 14.97"],
    adjustments: ["-0.73 LOYALTY, S 20", "+2.40 RETURN COSTS, S 20"],
    vat: ["S 5.5: 0.72 on 13.11", "S 20: 3.33 on 16.64"],
    totals:
      "EUR: lines 28.08, discounts 0.73, charges 2.40, net 29.75, VAT 4.05, gross 33.80, due 33.80",
    notes: ["GOODS RETURNED"],
    corrects: ["INV-2030-0301 of 2030-10-25"],
  },
  "credit-note-of-a-prepaid-invoice": {
    kind: "credit note",
    lines: ["10 H87 at 12 = 120.00"],
    vat: ["S 20: 24.00 on 120.00"],
    totals: "EUR: lines 120.00, net 120.00, VAT 24.00, gross 144.00, due 144.00",
    corrects: ["INV-2030-0304 of 2030-10-25"],
  },
  "intra-community-supply": {
    kind: "invoice",
    lines: ["10 H87 at 12 -2.00 PROMOTION = 118.00"],
    adjustments: ["+15.00 TRANSPORT, K 0"],
    vat: ["K 0: 0.00 on 133.00 (FICTITIOUS EXEMPTION, ARTICLE 001)"],
    totals: "EUR: lines 118.00, charges 15.00, net 133.00, VAT 0.00, gross 133.00, due 133.00",
  },
  "export-in-swiss-francs": {
    kind: "invoice",
    lines: ["10 H87 at 12 = 120.00"],
    vat: ["G 0: 0.00 on 120.00 (FICTITIOUS EXEMPTION, ARTICLE 002)"],
    totals: "CHF: lines 120.00, net 120.00, VAT 0.00, gross 120.00, due 120.00",
  },
  // Its net price counts a discount that the message does not detail: the gross price is left.
  "long-texts-and-packages": {
    kind: "invoice",
    lines: ["10 XCS at 12 = 120.00"],
    vat: ["S 20: 24.00 on 120.00"],
    totals: "EUR: lines 120.00, net 120.00, VAT 24.00, gross 144.00, due 144.00",
    notes: ["A NOTE OF THE SUPPLIER IN FIVE PARTS THE SECOND THE THIRD THE FOURTH THE FIFTH"],
  },
  "reverse-charge": {
    kind: "invoice",
    lines: ["1500 KGM at 0.2 = 300.00"],
    vat: ["AE 0: 0.00 on 300.00 (Autoliquidation)"],
    totals: "EUR: lines 300.00, net 300.00, VAT 0.00, gross 300.00, due 300.00",
  },
};

describe("the cases of invoic-to-einvoice", () => {
  // The long invoice may need more than the second a document has by default, on a slow machine.
  const pool = createMappingPool({ size: 1, limits: { timeoutMs: 60_000 } });
  afterAll(() => pool.close());

  const convert = async (edifact: string, syntax: "ubl" | "cii" = "ubl") => {
    const flow = await loadFlow(`${folder}flow.yaml`);
    const format = flow.format as EInvoiceFormat;
    const inSyntax: Flow = { ...flow, format: { ...format, syntax } };
    const files = await convertInbound(
      inSyntax,
      Buffer.from(edifact, "latin1"),
      corpusRegistries,
      pool,
    );
    expect(files).toHaveLength(1);
    return Buffer.from(files[0]?.bytes ?? []).toString();
  };
  const source = (name: string) => readFileSync(`${folder}cases/${name}.edi`, "latin1");
  /** A case with some of its text replaced, wherever it is. */
  const changed = (name: string, ...changes: readonly (readonly [from: string, to: string])[]) =>
    changes.reduce((text, [from, to]) => {
      expect(text).toContain(from);
      return text.replaceAll(from, to);
    }, source(name));

  it("are all told here", () => {
    const names = readdirSync(`${folder}cases`).map((file) => file.replace(/\.edi$/, ""));
    expect(Object.keys(CASES).sort()).toEqual(names.sort());
  });

  it.each(Object.entries(CASES))("%s", async (name, facts) => {
    const expected = { ...facts, notes: [...(facts.notes ?? []), ...ADDED_NOTES] };
    expect(factsOfUbl(await convert(source(name), "ubl"))).toEqual(expected);
    expect(factsOfCii(await convert(source(name), "cii"))).toEqual(expected);
  });

  it("puts together the texts that EDIFACT cuts in parts, and gives both item numbers", async () => {
    const edifact = source("long-texts-and-packages");
    const ubl = await convert(edifact, "ubl");
    const cii = await convert(edifact, "cii");
    for (const [xml, texts] of [
      [
        ubl,
        [
          "<cbc:RegistrationName>SAMPLE SUPPLIER OF EVERY KIND OF GOODS AND SERVICES SARL<",
          "<cbc:StreetName>1 RUE FICTIVE BATIMENT B<",
          "<cbc:Name>SAMPLE BISCUITS WITH A NAME LONGER THAN 35 CHARACTERS<",
          "<cbc:Note>BATCH 42 BEST BEFORE THE END OF 2031<",
          "<cac:BuyersItemIdentification><cbc:ID>BUY-900<",
          "<cac:SellersItemIdentification><cbc:ID>SUP-001<",
          "<cbc:DueDate>2030-11-24<",
        ],
      ],
      [
        cii,
        [
          "<ram:Name>SAMPLE SUPPLIER OF EVERY KIND OF GOODS AND SERVICES SARL<",
          "<ram:LineOne>1 RUE FICTIVE BATIMENT B<",
          "<ram:Name>SAMPLE BISCUITS WITH A NAME LONGER THAN 35 CHARACTERS<",
          "<ram:Content>BATCH 42 BEST BEFORE THE END OF 2031<",
          "<ram:BuyerAssignedID>BUY-900<",
          "<ram:SellerAssignedID>SUP-001<",
          '<udt:DateTimeString format="102">20301124<',
        ],
      ],
    ] as const) {
      for (const text of texts) expect(xml).toContain(text);
    }
  });

  // The mapping alone, on a message as it receives it: the sample registry has none of these
  // segments, and the real directory has them all.
  describe("what it does not read", () => {
    type Group = Record<string, unknown>;
    type Message = Record<string, Group[]>;
    /** What the mapping says of its own sample with a change, or nothing. */
    const errorOf = async (change: (message: Message) => void) => {
      const [mapping] = (await loadFlow(`${folder}flow.yaml`)).mappings;
      if (mapping === undefined) throw new Error("the flow has no mapping");
      const input = structuredClone(mapping.fixtures[0]?.input) as Message;
      change(input);
      try {
        await compileMapping(mapping).run(input);
      } catch (error) {
        return (error as Error).message;
      }
      return undefined;
    };
    const first = (groups: Group[] | undefined) => groups?.[0] as Group;

    it("is nothing in its own sample", async () => {
      expect(await errorOf(() => {})).toBeUndefined();
    });

    it.each<[what: string, change: (message: Message) => void, place: string]>([
      [
        "the place of delivery of a line",
        (m) => {
          first(m["SG25"])["SG34"] = [{ NAD: { e1: "DP" } }];
        },
        "SG25 SG34",
      ],
      [
        "a free quantity",
        (m) => {
          (first(m["SG25"])["QTY"] as Group[]).push({ e1: { c1: "192", c2: "1" } });
        },
        "SG25 QTY 192",
      ],
      [
        "a tax on the charge of a line",
        (m) => {
          first(m["SG25"])["SG38"] = [{ ALC: { e1: "C" }, SG43: [{ TAX: { e1: "7" } }] }];
        },
        "SG25 SG38 SG43",
      ],
      [
        "another item number",
        (m) => {
          first(m["SG25"])["PIA"] = [
            { e1: "1", e2: { c1: "1", c2: "SA" }, e4: { c1: "2", c2: "MF" } },
          ];
        },
        "SG25 PIA MF",
      ],
      [
        "an item number without its type",
        (m) => {
          first(m["SG25"])["PIA"] = [{ e1: "1", e2: { c1: "SUP-001" } }];
        },
        "SG25 PIA without type",
      ],
      [
        "a GTIN without its type",
        (m) => {
          Object.assign(first(m["SG25"]), { LIN: { e1: "1", e3: { c1: "9520000010010" } } });
        },
        "SG25 LIN without type",
      ],
      [
        "a period invoiced",
        (m) => {
          m["DTM"]?.push({ e1: { c1: "263", c2: "2030100120301031", c3: "718" } });
        },
        "DTM 263",
      ],
      [
        "a tax of the whole invoice",
        (m) => {
          m["SG6"] = [{ TAX: { e1: "7" } }];
        },
        "SG6",
      ],
      [
        "the bank account of the seller",
        (m) => {
          first(m["SG2"])["FII"] = [{ e1: "RB" }];
        },
        "SG2 FII",
      ],
      [
        "a discount for paying early",
        (m) => {
          m["SG8"] = [{ PAT: { e1: "22" }, PCD: { e1: { c1: "12", c2: "2" } } }];
        },
        "SG8 PAT 22, SG8 PCD",
      ],
      [
        "another number of a party",
        (m) => {
          first(m["SG2"])["SG3"] = [{ RFF: { e1: { c1: "XA", c2: "1" } } }];
        },
        "SG2 SG3 RFF XA",
      ],
      [
        "another total",
        (m) => {
          m["SG48"]?.push({ MOA: { e1: { c1: "129", c2: "1.00" } } });
        },
        "SG48 MOA 129",
      ],
    ])("is refused and named: %s", async (_what, change, place) => {
      expect(await errorOf(change)).toMatch(
        new RegExp(`the invoice has what this mapping does not read: ${place}( \\(|$)`),
      );
    });

    it("may be a date: only a day is one", async () => {
      expect(
        await errorOf((m) => {
          m["DTM"]?.push({ e1: { c1: "35", c2: "2030100120301031", c3: "718" } });
        }),
      ).toContain("a date is not a day (DTM 35, format 718)");
    });

    it.each([
      ["92", "92"],
      [undefined, "not given"],
    ])("may be a party's code that is no GLN (agency %s)", async (c3, said) => {
      const error = await errorOf((m) => {
        const { NAD } = (m["SG2"] as Group[])[1] as { NAD: Group };
        NAD["e2"] = { c1: "1000012345678", ...(c3 === undefined ? {} : { c3 }) };
      });
      expect(error).toContain(
        `the party BY has a code that is not a GLN (NAD C082, agency ${said})`,
      );
    });

    it("may be a second day to pay by, and not the same one twice", async () => {
      const due = (...days: string[]) =>
        errorOf((m) => {
          const [header, ...terms] = days.map((c2) => ({ e1: { c1: "13", c2, c3: "102" } }));
          m["DTM"]?.push(header as Group);
          m["SG8"] = terms.map((DTM) => ({ PAT: { e1: "3" }, DTM: [DTM] }));
        });
      expect(await due("20301124", "20301124")).toBeUndefined();
      expect(await due("20301124", "20301231")).toContain(
        "the invoice gives several days to pay by: 20301124, 20301231",
      );
    });

    it("may be a name and an address in one block", async () => {
      expect(
        await errorOf((m) => {
          Object.assign(first(m["SG2"])["NAD"] as Group, { e3: { c1: "SAMPLE SUPPLIER" } });
        }),
      ).toContain("a party has its name and address in one block");
    });

    it("goes through when the table `leftOut` lists it", async () => {
      expect(
        await errorOf((m) => {
          first(m["SG2"])["SG5"] = [{ CTA: { e1: "IC" } }];
          first(m["SG25"])["MEA"] = [{ e1: "AAA" }];
        }),
      ).toBeUndefined();
    });
  });

  it("refuses a price per another unit than that of the quantity", async () => {
    await expect(
      convert(changed("prices-with-a-basis", [":::1000:PCE", ":::1000:KGM"])),
    ).rejects.toThrow(/line 1 has its price per KGM, which is not the unit of its quantity/);
  });

  it("refuses a price per a unit when the quantity has none", async () => {
    await expect(
      convert(changed("prices-with-a-basis", ["QTY+47:2500:PCE'", "QTY+47:2500'"])),
    ).rejects.toThrow(/line 1 has its price per PCE, which is not the unit of its quantity/);
  });

  // What the mapping would misread, or leave out, without a word.
  it.each([
    [
      "a cancellation",
      "INV-2030-0303+9'",
      "INV-2030-0303+1'",
      /not an original \(BGM function 1\)/,
    ],
    ["a copy", "INV-2030-0303+9'", "INV-2030-0303+7'", /not an original \(BGM function 7\)/],
    [
      "a total in another currency",
      "MOA+9:70.38'",
      "MOA+9:70.38:GBP'",
      /is in EUR and has amounts in GBP/,
    ],
    ["a line in another currency", "MOA+203:25.00'", "MOA+203:25.00:GBP'", /has amounts in GBP/],
    [
      "a tax that is not VAT",
      "TAX+7+VAT+++:::5.5+S'",
      "TAX+7+ENV+++:::5.5+S'",
      /a tax that is not VAT/,
    ],
    ["a duty", "TAX+7+VAT+++:::5.5+S'", "TAX+5+VAT+++:::5.5+S'", /a tax that is not VAT/],
  ])("refuses %s", async (_what, from, to, message) => {
    await expect(convert(changed("partly-prepaid", [from, to]))).rejects.toThrow(message);
  });

  /** A case with more segments after one of its own, and the count of its segments. */
  const withMore = (name: string, after: string, ...segments: string[]) =>
    changed(name, [after, [after, ...segments].join("\n")]).replace(
      /UNT\+(\d+)\+/,
      (_, count) => `UNT+${Number(count) + segments.length}+`,
    );

  it("refuses a line, and a discount, with two taxes", async () => {
    const tax = "TAX+7+VAT+++:::10+S'";
    for (const after of [
      "PRI+AAB:1.15'\nTAX+7+VAT+++:::5.5+S'",
      "ALC+A++++:::LOYALTY'\nMOA+8:12.50'\nTAX+7+VAT+++:::5.5+S'",
    ]) {
      await expect(convert(withMore("discounts-and-charges", after, tax))).rejects.toThrow(
        /a line, a discount or a charge has several taxes/,
      );
    }
  });

  it("refuses a text given by a code, and writes that of the tax when nothing is exempt", async () => {
    const date = "DTM+13:20301124:102'";
    await expect(
      convert(withMore("partly-prepaid", date, "FTX+AAI++001+SAMPLE TEXT'")),
    ).rejects.toThrow(/a text is given by a code \(FTX C107\)/);
    const xml = await convert(withMore("partly-prepaid", date, "FTX+TXD+++SAMPLE TAX NOTE'"));
    expect(factsOfUbl(xml).notes).toEqual(["SAMPLE TAX NOTE", ...ADDED_NOTES]);
  });

  it("gives the code of a charge that has no words", async () => {
    const xml = await convert(
      changed("discounts-and-charges", ["ALC+C++++:::TRANSPORT'", "ALC+C++++FC'"]),
    );
    expect(factsOfUbl(xml).adjustments).toContain("+18.00 FC, S 20");
  });

  it("refuses a line amount that its quantity and price do not give", async () => {
    // The price is for 1,000 screws, and the message does not say so.
    await expect(
      convert(changed("prices-with-a-basis", ["13.4275:::1000:PCE", "13.4275"])),
    ).rejects.toThrow(/\(1 problem\):\nLINE_AMOUNT_MISMATCH at lines\[0\]\.lineAmount: /);
  });

  it("gives the reason of an exemption to the category it is for, and to no other", async () => {
    const vat = "TAX+7+VAT+++:::";
    const withZero = changed(
      "vat-rates-and-exemption",
      [`${vat}2.1+S'`, `${vat}0+Z'`],
      ["MOA+124:0.25'", "MOA+124:0.00'"],
      ["33.63'", "33.38'"],
      ["320.63'", "320.38'"],
    );
    expect(factsOfUbl(await convert(withZero)).vat.slice(3)).toEqual([
      "Z 0: 0.00 on 12.00",
      "E 0: 0.00 on 50.00 (FICTITIOUS EXEMPTION, ARTICLE 000)",
    ]);
    // For two categories, the message does not say which one the reason is for.
    await expect(
      convert(changed("vat-rates-and-exemption", [`${vat}2.1+S'`, `${vat}0+AE'`])),
    ).rejects.toThrow(/one reason of exemption \(FTX TXD\) for several categories without tax/);
  });

  // A time of its own: thousands of lines take seconds on a machine that does something else.
  it.each([
    ["ubl", factsOfUbl],
    ["cii", factsOfCii],
  ] as const)(
    "writes an invoice of 2,000 lines in %s, none lost",
    async (syntax, factsOf) => {
      const lines = 2000;
      const totals = longInvoicTotals(lines);
      const facts = factsOf(await convert(longInvoic(lines), syntax));
      expect(facts.lines).toHaveLength(lines);
      expect(new Set(facts.lines)).toEqual(new Set(["10 H87 at 1.2 = 12.00"]));
      expect(facts.vat).toEqual([
        `S 20: ${totals.standard.tax} on ${totals.standard.base}`,
        `S 5.5: ${totals.reduced.tax} on ${totals.reduced.base}`,
      ]);
      expect(facts.totals).toBe(
        `EUR: lines ${totals.net}, net ${totals.net}, VAT ${totals.tax}, gross ${totals.gross}, due ${totals.gross}`,
      );
    },
    60_000,
  );
});
