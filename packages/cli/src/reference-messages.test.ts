import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { type RegistryView, validate } from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { createMappingPool } from "@libredi/mapping/pool";
import { afterAll, describe, expect, it } from "vitest";
import { loadFlow } from "./flow.ts";
import { type ConvertedFile, convertInbound, convertOutbound } from "./pipeline.ts";

/*
 * The message types that have a reference flow each way (#178), put through what the fixtures of
 * their flows do not show: the ERP file comes back from its own EDIFACT as it was, and a message
 * that is wrong is refused in words that name what is wrong. The two flows of a type use the same
 * layout of the ERP file, which is what makes the round trip exact.
 */

interface MessageType {
  readonly type: string;
  /** The folder of the inbound flow and, in it, the fixture the negative tests break. */
  readonly inbound: string;
  readonly fixture: string;
  /** The folder of the outbound flow. */
  readonly outbound: string;
  /** A segment of the fixture that its message cannot do without. */
  readonly mandatory: string;
  /** What is wrong in a message: what to write in place of what, and what is said. */
  readonly wrong: readonly (readonly [
    from: string,
    to: string,
    says: RegExp,
    /** Another fixture of the folder than `fixture`. */
    of?: string,
  ])[];
  /** The same in the ERP file of the outbound flow's fixture. */
  readonly wrongFile: readonly (readonly [from: string, to: string, says: RegExp])[];
  /** The segments of one occurrence of a group that repeats, for the n-th one. */
  readonly group: {
    /** The group starts at the first segment that begins with this, and runs up to `end`. */
    readonly start: string;
    readonly end: string;
    readonly occurrence: (n: number) => string[];
    /** What one row of the ERP file looks like for it, to count them. */
    readonly row: RegExp;
  };
}

const TYPES: readonly MessageType[] = [
  {
    type: "RECADV",
    inbound: "recadv-to-csv",
    fixture: "rec-0001",
    outbound: "csv-to-recadv",
    mandatory: "BGM",
    wrong: [
      ["NAD+DP+", "NAD+QQQ+", /UNKNOWN_CODE/],
      ["RFF+AAK:", "RFF+QQQ:", /unknown reference QQQ/],
      ["QVR+6:124+AF'", "QVR+6:124+QQQ'", /unknown discrepancy code QQQ/],
      ["QVR+4:119'", "QVR+4:999'", /nor a known qualifier 999/],
      ["QTY+48:48:PCE'\n", "", /line 1 has no quantity received \(QTY 48\)/],
      // Received and not accepted: to be returned, to be destroyed. Never "all accepted".
      ["QTY+194:42:PCE", "QTY+195:6:PCE", /line 1 gives a quantity .* not read: QTY 195/],
      ["QTY+194:20:PCE", "QTY+196:20:PCE", /line 2 gives a quantity .* not read: QTY 196/],
      ["QTY+194:42:PCE", "QTY+48:42:PCE", /line 1 gives the same quantity more than once/],
      ["GIN+BJ+395200000000000012'", "GIN+BJ+395200000000000012:395200000000000029'", /a range/],
      ["GIN+BX+LOT-0001'", "GIN+BX+LOT-0001+LOT-0002'", /line 1 gives several batches/],
      ["LIN+2++", "LIN+++", /a line of REC-0001 has no number/],
      ["CPS+1'", "CPS+2+1'", /the level 2 is in a level that is not there: 1/],
      ["DTM+50:20301021:102", "DTM+50:20301020-20301022:718", /is in format 718/],
      ["LIN+2++", "CPS+2'\nLIN+1++", /a line of REC-0001 .* is given more than once/],
      // What the ERP file could not say, and would get wrong without a word.
      ["BGM+632+REC-0001+9", "BGM+632+REC-0001+1", /is a cancellation, and the ERP only books/],
      ["QTY+12:48:PCE", "QTY+12:4:CT", /line 1 is in several units \(PCE, CT\)/],
      ["QTY+194:42:PCE'\n", "", /line 1 is damaged and does not say how much of it is accepted/],
    ],
    wrongFile: [
      ["D;2;SHORT", "D;3;SHORT", /REC-0101 has a D row for line 3, which has no L row/],
      ["D;1;", "L;1;9520000010034;;;1;1;PCE;;\r\nD;1;", /two L rows with the same line number/],
      ["D;1;DAMAGED", "D;1;BROKEN", /unknown reason BROKEN/],
      ["D;1;DAMAGED", "D;1;EXPIRED", /no code agreed for the reason expired/],
      ["48;48;42;PCE", "48;48;;PCE", /does not say how much of it is accepted/],
      ["D;2;SHORT;4", "D;2;SHORT;", /the reason missing needs its quantity/],
    ],
    group: {
      start: "LIN+",
      end: "CNT+",
      occurrence: (n) => [`LIN+${n}++9520000010010:EN'`, "QTY+48:1:PCE'"],
      row: /^L;/gm,
    },
  },
  {
    type: "ORDCHG",
    inbound: "ordchg-to-csv",
    fixture: "poc-0100",
    outbound: "csv-to-ordchg",
    mandatory: "UNS",
    wrong: [
      ["NAD+DP+", "NAD+QQQ+", /UNKNOWN_CODE/],
      ["BGM+230+POC-0100+4", "BGM+230+POC-0100+9", /message function 9 is not a change/],
      ["BGM+230+POC-0100+4", "BGM+230+POC-0100+5", /line 1 of a replacement has an action/],
      ["BGM+230+POC-0100+4", "BGM+230+POC-0100+1", /the cancellation POC-0100 has lines/],
      ["RFF+ON:", "RFF+CT:", /does not name its order \(RFF\+ON\)/],
      ["LIN+3+2+", "LIN+3+7+", /line 3 does not say what changes.*: 7/],
      ["LIN+3+2+", "LIN+3++", /line 3 does not say what changes/],
      ["BGM+230+POC-0101+1", "BGM+230+POC-0101+5", /POC-0101 has no line/, "poc-0101"],
      ["BGM+230+POC-0101+1", "BGM+230+POC-0101+4", /POC-0101 changes nothing/, "poc-0101"],
      ["QTY+21:36:PCE'\n", "", /line 1 is ordered without a quantity/, "poc-0102"],
      ["QTY+21:10:PCE'\n", "", /line 4 is ordered without a quantity/],
      [
        "LIN+3+2+9520000010034:EN'\nPIA+1+SUP-003:SA'\nFTX+AAI+++NO LONGER IN THE RANGE'",
        "LIN+3+3+9520000010034:EN'",
        /line 3 is changed, and nothing of it changes/,
      ],
      ["LIN+3+2+", "LIN+1+2+", /a line of the change POC-0100 .* is given more than once/],
      ["QTY+21:18:PCE", "QTY+1:18:PCE", /line 1 gives a quantity .* not read: QTY 1 /],
      ["PRI+AAA:1.00", "PRI+AAA:1.00:::1:KGM", /the price is for KGM, and the quantity is in PCE/],
      ["DTM+2:20301024:102", "DTM+2:203010240700:203", /is in format 203/],
      // What the ERP file could not say, and would get wrong without a word.
      ["QTY+18:12:PCE", "QTY+18:2:CT", /line 1 is in several units \(PCE, CT\)/],
      ["PRI+AAA:1.00", "PRI+AAA:100:::100", /line 1: a price for 100 units/],
      ["NAD+DP+", "NAD+IV+", /gives an invoicee/],
    ],
    wrongFile: [
      ["H;CAN;", "H;CHG;", /POC-0201 changes nothing/],
      ["H;CAN;", "H;REP;", /the replacement POC-0201 has no line/],
      ["H;CHG;", "H;CAN;", /the cancellation POC-0200 has lines/],
      [
        "L;CHG;1;9520000010010;SUP-001;;18;12;PCE;1,00",
        "L;CHG;1;9520000010010;SUP-001;;;;;",
        /nothing of it changes/,
      ],
      ["SAMPLE TEA 100G;10;", "SAMPLE TEA 100G;;", /line 4 is ordered without a quantity/],
      ["L;DEL;3;", "L;;3;", /line 3 has no action/],
      ["H;CHG;", "H;REP;", /line 1 of a replacement has an action/],
      ["L;DEL;3;", "L;DEL;1;", /two L rows with the same line number/],
      ["NEW PROMOTION WEEK", "N".repeat(71), /a note is longer than 70 characters/],
    ],
    group: {
      start: "LIN+",
      end: "UNS+",
      occurrence: (n) => [`LIN+${n}+2+9520000010010:EN'`],
      row: /^L;/gm,
    },
  },
  {
    type: "PRICAT",
    inbound: "pricat-to-csv",
    fixture: "cat-2030-11",
    outbound: "csv-to-pricat",
    mandatory: "BGM",
    wrong: [
      ["NAD+BY+", "NAD+QQQ+", /UNKNOWN_CODE/],
      ["BGM+9+CAT-2030-11+9", "BGM+9+CAT-2030-11+1", /message function 1 says neither/],
      ["BGM+9+CAT-2030-11+9", "BGM+9+CAT-2030-11+4", /line 1 does not say what changes/],
      ["::PRP:", "::ABA:", /unknown price type AAA:ABA/],
      ["PRI+AAA:12.00", "PRI+AAA:12.00:TU", /unknown price type AAA:type TU/],
      ["LIN+2++", "LIN+1++", /gives a line number more than once/],
      ["DTM+157:20301101:102", "DTM+157:2030:602", /is in format 602/],
      // What the ERP file could not say, and would get wrong without a word.
      ["QTY+53:12:PCE", "QTY+53:1:CT", /line 1 is in several units \(CT, PCE\)/],
      ["MEA+PD+N+KGM:0.2", "MEA+PD+N+GRM:200", /line 1: a weight in GRM/],
      ["TAX+7+VAT+++:::5.5+S", "TAX+7+VAT++++E", /line 1 has no VAT rate \(exempt\)/],
    ],
    wrongFile: [
      ["P;2;NET", "P;4;NET", /has a P row for line 4, which has no L row/],
      ["P;2;NET;12,00;1;;;\r\n", "", /line 2 has no price/],
      ["P;1;GROSS", "L;;1;9520000010027;;;;;;;;;;;;\r\nP;1;GROSS", /two L rows with the same line/],
      ["P;1;PROMO", "P;1;CLUB", /unknown kind of price CLUB/],
      ["L;CHG;1;", "L;;1;", /line 1 of a list of changes has no action/],
      ["FR;0,2;0,23;5,5", "FR;0,2;0,23;0", /no VAT category for the rate 0/],
    ],
    group: {
      start: "LIN+",
      end: "UNT+",
      occurrence: (n) => [`LIN+${n}++9520000010010:EN'`, "PRI+AAA:1.00'"],
      row: /^L;/gm,
    },
  },
  {
    type: "INVRPT",
    inbound: "invrpt-to-csv",
    fixture: "inv-0001",
    outbound: "csv-to-invrpt",
    mandatory: "BGM",
    wrong: [
      ["NAD+MR+", "NAD+QQQ+", /UNKNOWN_CODE/],
      ["QTY+66:", "QTY+999:", /unknown state of the stock: quantity qualifier 999/],
      ["BGM+35+INV-0001+9", "BGM+35+INV-0001+13", /unknown message function 13/],
      ["DTM+36:20310630:102", "DTM+36:203106:610", /an expiry date is in format 610/],
      // What the ERP file could not say, and would get wrong without a word.
      ["BGM+35+INV-0001+9", "BGM+35+INV-0001+5", /is a replacement, and the ERP only imports/],
    ],
    wrongFile: [
      [",RESERVED,", ",LOST,", /line 1: unknown state of the stock LOST/],
      [
        "9520000000042,2,9520000010010",
        "9520000000042,1,9520000010010",
        /rows of line 1 are about several products or locations/,
      ],
    ],
    group: {
      start: "LIN+",
      end: "UNT+",
      occurrence: (n) => [`LIN+${n}++9520000010010:EN'`, "QTY+145:1:PCE'"],
      row: /^INV-0001,/gm,
    },
  },
  {
    type: "SLSRPT",
    inbound: "slsrpt-to-csv",
    fixture: "sls-0001",
    outbound: "csv-to-slsrpt",
    mandatory: "BGM",
    wrong: [
      ["NAD+MR+", "NAD+QQQ+", /UNKNOWN_CODE/],
      ["QTY+153:47:", "QTY+55:47:", /9520000010010 at 9520000000042 has no quantity sold/],
      ["CUX+2:EUR:10'\n", "", /gives prices or amounts, and no currency/],
      ["DTM+90:20301029:102", "DTM+90:203044:616", /the start of a period is in format 616/],
      // What the ERP file could not say, and would get wrong without a word.
      ["BGM+:::SALES REPORT+SLS-0001+9", "BGM+:::SALES REPORT+SLS-0001+1", /is a cancellation/],
      ["QTY+61:1:PCE", "QTY+61:1:CT", /line 1 is in several units \(PCE, CT\)/],
    ],
    wrongFile: [
      ["2030-11-03,EUR,", "2030-11-03,,", /gives prices or amounts, and no currency/],
      [",47,1,PCE", ",,1,PCE", /row, column sold/],
    ],
    group: {
      start: "LIN+",
      end: "LOC+162+9520000000059::9'\nDTM+90:20301028",
      occurrence: (n) => [`LIN+${n}++9520000010010:EN'`, "QTY+153:1:PCE'"],
      row: /^SLS-0001,(?=.*,9520000000042,)/gm,
    },
  },
  {
    type: "REMADV",
    inbound: "remadv-to-csv",
    fixture: "rem-0001",
    outbound: "csv-to-remadv",
    mandatory: "UNS",
    wrong: [
      ["NAD+PE+", "NAD+QQQ+", /UNKNOWN_CODE/],
      ["DOC+381+", "DOC+105+", /unknown kind of document 105/],
      ["AJT+3'", "AJT+44'", /unknown reason of a deduction 44/],
      ["PAI+::30", "PAI+::10", /unknown means of payment 10/],
      ["MOA+12:14.40", "MOA+12:-14.40", /CN-2030-0001 has a negative amount/],
      ["MOA+12:150.36", "MOA+11:150.36", /INV-2030-0001 has no amount paid \(MOA 12\)/],
      ["MOA+12:135.96", "MOA+9:135.96", /does not give its total \(MOA 12\)/],
      ["CUX+2:EUR:11'\n", "", /gives no currency/],
      ["DTM+138:20301125:102", "DTM+138:203048:616", /the date of the payment is in format 616/],
      // What the ERP file could not say, and would get wrong without a word.
      ["BGM+481+REM-0001+9", "BGM+481+REM-0001+1", /is a cancellation, and the ERP only books/],
    ],
    wrongFile: [
      ["D;1;DAMAGED", "D;3;DAMAGED", /has a D row for line 3, which has no L row/],
      ["L;2;CRN", "L;1;CRN", /two L rows with the same line number/],
      ["L;2;CRN", "L;2;PRO", /line 2: unknown kind of document PRO/],
      ["TRANSFER", "CARD", /no code agreed for the means of payment card/],
      ["ONE CARTON CRUSHED", "N".repeat(71), /a note is longer than 70 characters/],
    ],
    group: {
      start: "DOC+380+",
      end: "UNS+",
      occurrence: (n) => [`DOC+380+INV-${n}'`, "MOA+12:1.00'"],
      row: /^L;/gm,
    },
  },
  {
    type: "PARTIN",
    inbound: "partin-to-csv",
    fixture: "pin-0001",
    outbound: "csv-to-partin",
    mandatory: "UNS",
    wrong: [
      ["NAD+SN+", "NAD+QQQ+", /UNKNOWN_CODE/],
      ["NAD+SN+", "NAD+GY+", /unknown role of a party GY/],
      ["CTA+DL+", "CTA+HG+", /unknown purpose of a contact HG/],
      ["RFF+XA:", "RFF+FC:", /unknown number of a party FC/],
      ["BGM+10+PIN-0001+9", "BGM+10+PIN-0001+6", /unknown message function 6/],
      ["DTM+157:20301101:102", "DTM+157:203011:610", /the start of the validity is in format 610/],
      // What the ERP file could not say, and would get wrong without a word.
      ["CTA+DL+:DOCK 7'", "CTA+DL+:DOCK 7'\nCTA+AP+:INVOICES'", /line 2 has several contacts/],
    ],
    wrongFile: [
      [",DEL,STORE", ",,STORE", /9520000000059 is in a list of changes and has no action/],
      [",SHIP_TO,", ",SHOP,", /unknown role SHOP of 9520000000028/],
      [",DEL,STORE", ",NOP,STORE", /PIN-0102 changes nothing/],
    ],
    group: {
      start: "NAD+BY+",
      end: "UNT+",
      occurrence: (n) => [`NAD+DP+9520000000028::9++DEPOT ${n}'`],
      row: /,SHIP_TO,/g,
    },
  },
];

/** Groups may occur 99 times in the hand-written registries of the sample corpus. */
const LIMIT = 99;

const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const flow = (name: string) => loadFlow(`${flows}${name}/flow.yaml`);
const text = (files: readonly ConvertedFile[]) => Buffer.from(files[0]?.bytes ?? []).toString();

/** An interchange of one message, with the segment count of its UNT as its segments say. */
function counted(edi: string): Uint8Array {
  const segments = edi.slice(edi.indexOf("UNH+"), edi.indexOf("UNT+")).match(/'/g)?.length ?? 0;
  return Buffer.from(edi.replace(/UNT\+\d+\+/, `UNT+${segments + 1}+`), "latin1");
}

describe.each(TYPES)("$type", (tested) => {
  const { inbound, fixture, outbound, mandatory, wrong, wrongFile, group } = tested;
  const pool = createMappingPool({ size: 1 });
  afterAll(() => pool.close());
  const edi = readFileSync(`${flows}${inbound}/fixtures/${fixture}.edi`, "latin1");
  const read = async (bytes: Uint8Array) =>
    convertInbound(await flow(inbound), bytes, corpusRegistries, pool);

  it("comes back from EDIFACT as the ERP wrote it", async () => {
    const out = await flow(outbound);
    for (const { input, reference, preparedAt, name } of out.fixtures) {
      const [[file, path] = ["", ""]] = Object.entries(input as Record<string, string>);
      const written = await readFile(`${out.folder}/${path}`);
      const message = await convertOutbound(out, { [file]: written }, corpusRegistries, pool, {
        reference: reference as string,
        preparedAt: preparedAt as string,
      });
      expect(text(await read(message)), name).toBe(written.toString());
    }
  });

  it(`is refused without its ${mandatory}, which is missing`, async () => {
    const without = edi.replace(new RegExp(`^${mandatory}\\+.*'\n`, "m"), "");
    expect(without).not.toBe(edi);
    const bytes = counted(without);
    // The section separator gone, what follows it is out of place too: this is what it is for.
    expect(validate(bytes, { registries: [...corpusRegistries] }).issues).toContainEqual(
      expect.objectContaining({ code: "MISSING_MANDATORY_SEGMENT", expected: mandatory }),
    );
    await expect(read(bytes)).rejects.toThrow(`The mandatory ${mandatory} segment is missing`);
  });

  it.each(wrong.map(([from, to, says, of = fixture]) => ({ from, to, says, of })))(
    "is refused with $from changed to $to",
    async ({ from, to, says, of }) => {
      const message = readFileSync(`${flows}${inbound}/fixtures/${of}.edi`, "latin1");
      expect(message).toContain(from);
      await expect(read(counted(message.replace(from, to)))).rejects.toThrow(says);
    },
  );

  it.each(wrongFile)(
    "is not written from an ERP file with %s changed to %s",
    async (from, to, says) => {
      const out = await flow(outbound);
      const [{ input, reference, preparedAt } = { input: {} }] = out.fixtures;
      const [[file, path] = ["", ""]] = Object.entries(input as Record<string, string>);
      const text = await readFile(`${out.folder}/${path}`, "utf8");
      expect(text).toContain(from);
      await expect(
        convertOutbound(
          out,
          { [file]: Buffer.from(text.replace(from, to)) },
          corpusRegistries,
          pool,
          {
            reference: reference as string,
            preparedAt: preparedAt as string,
          },
        ),
      ).rejects.toThrow(says);
    },
  );

  it("holds a repeated group up to its limit, and is refused past it", async () => {
    const start = edi.indexOf(group.start);
    const end = edi.indexOf(group.end, start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const repeated = (times: number) =>
      counted(
        edi.slice(0, start) +
          Array.from({ length: times }, (_, i) => `${group.occurrence(i + 1).join("\n")}\n`).join(
            "",
          ) +
          edi.slice(end),
      );
    expect(text(await read(repeated(LIMIT))).match(group.row)).toHaveLength(LIMIT);
    await expect(read(repeated(LIMIT + 1))).rejects.toThrow(/TOO_MANY_REPETITIONS/);
  });
});

/*
 * Every EDIFACT file of the reference flows against registries generated from the real UN/EDIFACT
 * directories, which are never committed (ADR 7): it runs only when their paths are given, as in
 * packages/edifact/src/registry.real.test.ts (see docs/registry-generator.md):
 *
 *   LIBREDI_REGISTRIES=/path/to/d96a.json,/path/to/d01b.json pnpm --filter @libredi/cli test
 */
const paths = (process.env["LIBREDI_REGISTRIES"] ?? "").split(",").filter((path) => path !== "");

describe.skipIf(paths.length === 0)("the files of the reference flows, real directories", () => {
  const registries = paths.map((path) => JSON.parse(readFileSync(path, "utf8")) as RegistryView);
  const files = readdirSync(flows, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".edi"))
    .sort();

  it.each(files)("%s has no issue", (file) => {
    expect(validate(readFileSync(`${flows}${file}`), { registries }).issues).toEqual([]);
  });
});
