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
  /** Without it, what follows is out of place too: it is what separates two parts of the message. */
  readonly separates?: true;
  /**
   * What is wrong in a message: what to write in place of what, and what is said. Two ways to say
   * it where the schema of the canonical document refuses it too, whichever comes first (#755).
   */
  readonly wrong: readonly (readonly [
    from: string,
    to: string,
    says: RegExp,
    /** Another fixture of the folder than `fixture`. */
    of?: string,
  ])[];
  /** The same in the ERP file of the outbound flow's fixture, everywhere it has the text. */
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
      [
        "NAD+SU+9520000000035::9",
        "NAD+SU+00042::91",
        /the party SU is known by 00042, .* not a GLN/,
      ],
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
      ["QTY+194:42:PCE'\n", "", /CANONICAL_INVALID in lines\[0\]\.acceptedQuantity: it is missing/],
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
      [
        "NAD+SU+9520000000035::9",
        "NAD+SU+00042::91",
        /the party SU is known by 00042, .* not a GLN/,
      ],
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
      ["QTY+18:12:PCE'", "QTY+18:12:PCE'\nDTM+63:20301030:102'", /line 1 gives a date .*: DTM 63/],
      ["CUX+2:EUR:9", "CUX+2:EUR:9+3:USD:9", /the change POC-0100 gives several currencies/],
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
      [
        "NAD+BY+9520000000011::9",
        "NAD+BY+00042::91",
        /the party BY is known by 00042, .* not a GLN/,
      ],
      ["BGM+9+CAT-2030-11+9", "BGM+9+CAT-2030-11+1", /message function 1 says neither/],
      ["BGM+9+CAT-2030-11+9", "BGM+9+CAT-2030-11+4", /line 1 does not say what changes/],
      ["::PRP:", "::ABA:", /unknown price type AAA:ABA/],
      ["PRI+AAA:12.00", "PRI+AAA:12.00:TU", /unknown price type AAA:type TU/],
      ["LIN+2++", "LIN+1++", /a line .* has no number, or is given more than once/],
      ["DTM+157:20301101:102", "DTM+157:2030:602", /is in format 602/],
      ["PRI+AAA:12.00'\n", "", /line 2 has no price/],
      ["RNG+4+PCE:120'\n", "", /line 1 has two prices of one type for the same quantity/],
      ["PRI+AAB:1.20::GRP", "PRI+AAA:1.20::NTP", /line 1 has two prices of one type/],
      ["LIN+2++", "LIN+2+2+", /line 2 is withdrawn in a full catalogue/],
      // What would change the prices, or their dates, if it were left out.
      ["PGI+9'", "ALC+A'\nPGI+9'", /gives an allowance, a charge or a second currency/],
      ["CUX+2:EUR:8", "CUX+2:EUR:8+3:USD:8", /the catalogue gives several currencies/],
      ["CUX+2:EUR:8'", "CUX+2:EUR:8'\nCUX+3:USD:8'", /the catalogue gives several currencies/],
      [
        "PGI+9'",
        "PGI+9'\nDTM+157:20301201:102'",
        /a date or a quantity for a whole group of lines/,
      ],
      ["PGI+9'", "PGI+9'\nPRI+AAA:1.00'", /for a whole group of lines/],
      ["PRI+AAA:12.00'", "PRI+AAA:12.00'\nALC+A'", /gives an allowance, a charge/],
      ["PRI+AAA:12.00'", "CUX+2:USD'\nPRI+AAA:12.00'", /a second currency/],
      ["PRI+AAA:12.00'", "PRI+AAA:12.00'\nCUX+2:USD'", /line 2 has a price with a currency/],
      ["PRI+AAA:12.00'", "PRI+AAA:12.00'\nAPR+X'", /line 2 has a price with .* a multiplier/],
      ["RNG+4+PCE:120", "RNG+4+PCE::119", /line 1 has a price that ends at a quantity/],
      ["RNG+4+PCE:120", "RNG+4+PCE:120:499", /line 1 has a price that ends at a quantity/],
      ["QTY+59:", "QTY+54:", /line 1 gives a quantity that this mapping does not read: QTY 54/],
      ["QTY+59:", "QTY+53:", /line 1 gives the same quantity more than once/],
      ["TAX+7+VAT", "TAX+7+ENV", /line 1 has a tax that is not VAT/],
      ["DTM+36:20310131", "DTM+7:20310131", /gives a date that this mapping does not read: DTM 7/],
      ["DTM+36:20301231", "DTM+7:20301231", /line 1 gives a date .*: DTM 7/],
      // What the ERP file could not say, and would get wrong without a word.
      ["QTY+53:12:PCE", "QTY+53:1:CT", /line 1 is in several units \(CT, PCE\)/],
      ["MEA+PD+N+KGM:0.2", "MEA+PD+N+GRM:200", /line 1: a weight in GRM/],
      ["TAX+7+VAT+++:::5.5+S", "TAX+7+VAT++++E", /line 1: a VAT of category exempt/],
      ["TAX+7+VAT+++:::5.5+S", "TAX+7+VAT+++:::0+E", /line 1: a VAT of category exempt/],
      ["LIN+2++9520000010034:EN'\nPIA+1+SUP-003:SA", "LIN+2", /line 2 gives no number of its/],
    ],
    wrongFile: [
      ["P;2;NET", "P;4;NET", /has a P row for line 4, which has no L row/],
      ["P;2;NET;12,00;1;;;\r\n", "", /line 2 has no price/],
      ["P;1;GROSS", "L;;1;9520000010027;;;;;;;;;;;;\r\nP;1;GROSS", /two L rows with the same line/],
      ["P;1;PROMO", "P;1;CLUB", /unknown kind of price CLUB/],
      ["P;1;NET;0,95;1;120", "P;1;NET;0,95;1;", /line 1 has two prices of one kind for the same/],
      ["L;CHG;1;", "L;;1;", /line 1 of a list of changes has no action/],
      ["L;;2;9520000010034", "L;ADD;2;9520000010034", /line 2 of a full list has an action/],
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
      [
        "NAD+GY+9520000000011::9",
        "NAD+GY+00042::91",
        /the party GY is known by 00042, .* not a GLN/,
      ],
      ["LOC+14+9520000000042::9", "LOC+14+DEPOT7::91", /line 2 is at DEPOT7, which is not a GLN/],
      [
        "LOC+14+9520000000042::9'",
        "LOC+14+9520000000042::9'\nDTM+366:20301030:102'",
        /a date for a line and not for its quantity, .*: DTM 366/,
      ],
      ["NAD+MR+", "NAD+WH+", /gives a party that this mapping does not read, .*: NAD WH/],
      ["QTY+66:", "QTY+999:", /unknown state of the stock: quantity qualifier 999/],
      ["BGM+35+INV-0001+9", "BGM+35+INV-0001+13", /unknown message function 13/],
      ["DTM+36:20310630:102", "DTM+36:203106:610", /an expiry date is in format 610/],
      ["LIN+2++", "LIN+1++", /a line .* has no number, or is given more than once/],
      // What would make the stock wrong if it were left out, or counted twice.
      ["QTY+60:", "QTY+145:", /line 1 gives the same state of the stock more than once/],
      ["QTY+60:", "QTY+17:", /line 1 gives the same state of the stock more than once/],
      ["QTY+66:24:PCE'", "QTY+66:24:PCE'\nINV+1'", /line 1 gives a movement or a status/],
      ["LIN+1++", "CPS+1'\nLIN+1++", /gives the stock by package/],
      ["LOC+14+9520000000042", "LOC+18+9520000000042", /line 2 gives .* does not read \(LOC 18\)/],
      ["QTY+66:24:PCE'", "QTY+66:24:PCE'\nLOC+14+9520000000059'", /a location with a quantity/],
      ["GIN+BX+LOT-0001", "GIN+BX+LOT-0001:LOT-0009", /several batches/],
      ["GIN+BX+LOT-0001", "GIN+BX+LOT-0001+LOT-0009", /several batches/],
      ["GIN+BX+LOT-0001", "GIN+BX+LOT-0001++LOT-0009", /several batches/],
      ["GIN+BX+LOT-0001", "GIN+BN+LOT-0001", /other numbers than that of a batch \(GIN BN\)/],
      ["DTM+36:20310630", "DTM+361:20310630", /a date that this mapping does not read: DTM 361/],
      // What the ERP file could not say, and would get wrong without a word.
      ["BGM+35+INV-0001+9", "BGM+35+INV-0001+5", /is a replacement, and the ERP only imports/],
      [
        "LIN+2++9520000010010:EN",
        "LIN+2",
        /line 2 names its product by neither a GTIN nor|lines\[1\]\.product: it is missing/,
      ],
    ],
    wrongFile: [
      [",RESERVED,", ",LOST,", /line 1: unknown state of the stock LOST/],
      [
        "9520000000042,2,9520000010010",
        "9520000000042,1,9520000010010",
        /rows of line 1 are about several products or locations/,
      ],
      [",AVAILABLE,", ",ON_HAND,", /line 1 gives the same state of the stock more than once/],
      [
        "2030-10-31,9520000000011,9520000000035,9520000000042",
        "2030-10-30,9520000000011,9520000000035,9520000000042",
        /do not agree on its dates or its parties/,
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
      [
        "NAD+MS+9520000000011::9",
        "NAD+MS+00042::91",
        /the party MS is known by 00042, .* not a GLN/,
      ],
      ["LOC+162+9520000000042::9", "LOC+162+STORE12::92", /the sales are at STORE12, .* not a GLN/],
      ["LOC+162+9520000000042::9", "LOC+162+:::STORE", /at a place without a number: STORE/],
      ["QTY+153:47:PCE'\n", "", /9520000010010 at 9520000000042 has no quantity sold/],
      ["QTY+153:47:", "QTY+55:47:", /has a quantity that this mapping does not read: QTY 55/],
      ["QTY+61:1:", "QTY+153:1:", /9520000010010 at 9520000000042 has the same quantity more than/],
      ["PRI+AAE:1.89::RTP", "PRI+AAA:1.20", /has several prices, or another one than that of/],
      ["PRI+AAE:1.89::RTP", "PRI+AAE:189::RTP:100:PCE", /has a price for 100 PCE, and this/],
      ["PRI+AAE:1.89::RTP", "PRI+AAE:7.56::RTP:1:CT", /has a price for 1 CT, and this mapping/],
      ["CUX+2:EUR:10'", "CUX+2:EUR:10'\nCUX+3:USD:10'", /the report gives several currencies/],
      ["MOA+203:88.83", "MOA+79:88.83", /has several amounts, or another one than that of its/],
      ["MOA+203:88.83", "MOA+203:88.83:USD", /an amount is in USD, and the report in EUR/],
      ["LOC+162+9520000000042", "LOC+7+9520000000042", /a place that this mapping .*: LOC 7/],
      ["DTM+90:20301029", "DTM+356:20301029", /a date that this mapping does not read: DTM 356/],
      ["CUX+2:EUR:10'\n", "", /gives prices or amounts, and no currency/],
      ["DTM+90:20301029:102", "DTM+90:203044:616", /the start of a period is in format 616/],
      // What the ERP file could not say, and would get wrong without a word.
      ["BGM+:::SALES REPORT+SLS-0001+9", "BGM+:::SALES REPORT+SLS-0001+1", /is a cancellation/],
      ["QTY+61:1:PCE", "QTY+61:1:CT", /line 1 is in several units \(PCE, CT\)/],
      [
        "LIN+2++9520000010034:EN",
        "LIN+2",
        /line 2 names its product by neither a GTIN nor|lines\[1\]\.product: it is missing/,
      ],
    ],
    wrongFile: [
      ["2030-11-03,EUR,", "2030-11-03,,", /gives prices or amounts, and no currency/],
      [",47,1,PCE", ",,1,PCE", /row, column sold/],
      [
        "EUR,9520000000011,9520000000035,9520000000059",
        "USD,9520000000011,9520000000035,9520000000059",
        /do not agree on its dates, its currency/,
      ],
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
    separates: true,
    wrong: [
      ["NAD+PE+", "NAD+QQQ+", /UNKNOWN_CODE/],
      [
        "NAD+PR+9520000000011::9",
        "NAD+PR+00042::91",
        /the party PR is known by 00042, .* not a GLN/,
      ],
      ["DOC+381+", "DOC+105+", /unknown kind of document 105/],
      ["AJT+3'", "AJT+44'", /unknown reason of a deduction 44/],
      ["PAI+::30", "PAI+::10", /unknown means of payment 10/],
      ["MOA+12:14.40", "MOA+12:-14.40", /CN-2030-0001 has a negative amount/],
      ["MOA+9:162.36", "MOA+9:-162.36", /INV-2030-0001 has a negative amount/],
      ["MOA+165:12.00", "MOA+165:-12.00", /INV-2030-0001 has a negative amount/],
      ["MOA+12:135.96", "MOA+12:-135.96", /the total .* is negative/],
      ["MOA+12:135.96'", "MOA+12:135.96'\nMOA+9:176.76'", /another amount than its total.*12, 9/],
      ["DTM+138:20301125:102'\n", "", /does not give the date of the payment \(DTM 138\)/],
      ["MOA+12:150.36'\n", "", /INV-2030-0001 has no amount paid \(MOA 12\)/],
      ["MOA+9:162.36", "MOA+52:162.36", /INV-2030-0001 gives an amount .* not read: MOA 52/],
      ["MOA+9:162.36", "MOA+12:162.36", /INV-2030-0001 gives the same amount more than once/],
      ["MOA+12:14.40'", "MOA+12:14.40'\nDLI+1+1'", /CN-2030-0001 gives amounts line by line/],
      ["MOA+12:150.36", "MOA+12:150.36:USD", /an amount is in USD, and the payment in EUR/],
      ["CUX+2:EUR:11", "CUX+2:EUR:11+3:USD:11", /gives a second currency/],
      ["CUX+2:EUR:11'", "CUX+2:EUR:11'\nCUX+3:USD:11'", /gives a second currency/],
      ["DTM+171:20301025:102'", "DTM+171:20301025:102'\nCUX+2:USD'", /gives a second currency/],
      ["MOA+12:135.96", "MOA+9:135.96", /does not give its total \(MOA 12\)/],
      ["CUX+2:EUR:11'\n", "", /gives no currency/],
      [
        "DTM+171:20301025:102",
        "DTM+137:20301025:102",
        /the date of a document is given as DTM 137/,
      ],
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
      [";14,40;14,40", ";14,40;-14,40", /payment REM-0101 has a negative amount/],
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
    separates: true,
    wrong: [
      ["NAD+SN+", "NAD+QQQ+", /UNKNOWN_CODE/],
      ["NAD+SN+", "NAD+GY+", /unknown role of a party GY/],
      [
        "NAD+MS+9520000000011::9",
        "NAD+MS+00042::91",
        /the party MS is known by 00042, .* not a GLN/,
      ],
      ["CTA+DL+", "CTA+HG+", /unknown purpose of a contact HG/],
      [
        "COM+orders@example.invalid:EM",
        "COM+0200:TE",
        /the contact OC of a party has several numbers of one kind/,
      ],
      ["RFF+XA:", "RFF+FC:", /unknown number of a party FC/],
      ["BGM+10+PIN-0001+9", "BGM+10+PIN-0001+6", /unknown message function 6/],
      ["DTM+157:20301101:102", "DTM+157:203011:610", /the start of the validity is in format 610/],
      ["NAD+SN+9520000000042::9", "NAD+SN+9520000000042::91", /is not a GLN \(its agency is 91/],
      ["DTM+157:20301101", "DTM+7:20301101", /9520000000042 has a date that .* not read: DTM 7/],
      [
        "++SAMPLE DEPOT NORD",
        "+DEPOT NORD+",
        /9520000000028 gives its name and address in free text/,
      ],
      // What the ERP file could not say, and would get wrong without a word.
      ["CTA+DL+:DOCK 7'", "CTA+DL+:DOCK 7'\nCTA+AP+:INVOICES'", /line 2 has several contacts/],
    ],
    wrongFile: [
      [",DEL,STORE", ",,STORE", /9520000000059 is in a list of changes and has no action/],
      [",,SHIP_TO,", ",ADD,SHIP_TO,", /9520000000028 has an action, and is in a full list/],
      [",SHIP_TO,", ",SHOP,", /unknown role SHOP of 9520000000028/],
      [",DEL,STORE", ",NOP,STORE", /PIN-0102 changes nothing/],
      [
        "FULL,9520000000011,9520000000035,,SHIP_TO",
        "CHANGES,9520000000011,9520000000035,,SHIP_TO",
        /rows of list PIN-0101 do not agree/,
      ],
    ],
    group: {
      start: "NAD+BY+",
      end: "UNT+",
      occurrence: (n) => [`NAD+DP+9520000000028::9++DEPOT ${n}'`],
      row: /,SHIP_TO,/g,
    },
  },
  {
    type: "IFTMIN",
    inbound: "iftmin-to-csv",
    fixture: "tra-0001",
    outbound: "csv-to-iftmin",
    mandatory: "BGM",
    wrong: [
      ["NAD+DP+", "NAD+QQQ+", /UNKNOWN_CODE/],
      ["NAD+DP+", "NAD+BY+", /gives a party that this mapping does not read: NAD BY/],
      ["NAD+DP+", "NAD+CN+", /gives two parties in the same role/],
      ["NAD+DP+9520000000028::9", "NAD+DP+D-07::92", /the party DP is known by D-07, which is not/],
      ["::9++SAMPLE DEPOT NORD", "::9+DEPOT NORD+SAMPLE", /name and address in free text/],
      ["BGM+610+TRA-0001+9", "BGM+610+TRA-0001+4", /unknown message function 4/],
      ["RFF+ON:", "RFF+CU:", /unknown reference CU/],
      ["TSR+++3", "TSR+++2", /unknown priority of the transport 2/],
      ["CPI+17++P", "CPI+17++A", /unknown payer of the charges A/],
      ["GID+2+1:CT", "GID+2+1:DR", /line 2: unknown type of package DR/],
      ["GID+2+", "GID+1+", /a line of goods of TRA-0001 has no number, or is given more than once/],
      ["DTM+200:20301021:102", "DTM+200:203010210800:203", /date of the collection is in format/],
      ["DTM+2:20301022:102", "DTM+2:2030102:102", /delivery date is in format 102 \(2030102\)/],
      ["DTM+2:20301022:102", "DTM+2:203010221400:203", /the delivery date is in format 203/],
      // What the carrier would do wrong if it were left out.
      ["CNT+11:3", "CNT+11:4", /is about 4 packages, and its lines have 3/],
      ["GID+2+1:CT", "GID+2+1:PX+40:CT", /line 2 has packages inside its packages/],
      ["DTM+200:", "DTM+63:", /gives a date that this mapping does not read: DTM 63/],
      ["TSR+++3", "TSR++5+3", /does not read, .*: TSR\.e2/],
      ["TSR+++3'", "TSR+++3'\nTSR+++1'", /asks for several services/],
      ["CPI+17++P'", "CPI+4++P'\nCPI+2++C'", /shares the charges between several payers/],
      ["TDT+20++30'", "TDT+10++30'\nTDT+20++20'", /another leg than the main transport/],
      ["TDT+20++30", "TDT+20++1", /or is not by road/],
      ["TSR+++3'", "TSR+++3'\nMOA+22:150.00'", /does not read, and the carrier .*: MOA/],
      ["NAD+CA+9520000000080::9'\n", "", /needs a consignor, a carrier and a consignee/],
      ["RFF+ON:", "LOC+7+9520000000059'\nRFF+ON:", /does not read, .*: SG1$/],
      ["CPI+17++P'", "CPI+17++P'\nMOA+22:150.00'", /does not read, .*: SG6\.MOA/],
      ["PCI+30'", "PCI+30+KEEP DRY'", /does not read, .*: SG18\.SG23\.PCI\.e2/],
      ["PCI+30'", "PCI+28'", /line 1 has packages that are not marked by their SSCC/],
      ["COM+0100000000:TE", "COM+0100:AL", /neither a telephone \(TE\) nor an e-mail/],
      ["CNT+11:3", "CNT+11:3:PX", /a total that this mapping does not read: CNT 11 in a unit/],
      ["MEA+VOL++MTQ", "MEA+VOL+AAX+MTQ", /line 1 gives a measure .* not read: MEA VOL AAX/],
      ["MEA+WT+G+KGM:6'", "MEA+WT+G+KGM:6'\nDGS+ADR'", /goods that are dangerous/],
      ["FTX+AAA+++SAMPLE COFFEE", "TMP+2'\nFTX+AAA+++SAMPLE COFFEE", /controlled temperature/],
      [
        "FTX+AAA+++SAMPLE COFFEE",
        "RNG+4+CEL:2:8'\nFTX+AAA+++SAMPLE COFFEE",
        /controlled temperature/,
      ],
      ["FTX+AAA+++SAMPLE COFFEE", "HAN+X'\nFTX+AAA+++SAMPLE COFFEE", /a way of their own/],
      ["MEA+WT+G+KGM:6'", "MEA+WT+G+KGM:6'\nDIM+X'", /does not read, .*: SG18\.SG21/],
      ["MEA+WT+G+KGM:6'", "MEA+WT+G+KGM:6'\nEQD+CN'", /does not read, and the carrier .*: SG37/],
      [
        "NAD+CA+9520000000080::9'",
        "NAD+CA+9520000000080::9'\nLOC+7+X'",
        /does not read, .*: SG11\.LOC/,
      ],
      ["NAD+CA+9520000000080::9'", "NAD+CA'", /and the name or the GLN of each party/],
      ["BGM+610+", "BGM+340+", /is a document of another kind/],
      ["CPI+17++P", "CPI+3++P", /says more of them than who pays them all/],
      ["CPI+17++P", "CPI+17++B", /a third party pays the charges .* when the instruction names it/],
      ["NAD+DP+", "NAD+FP+", /a third party pays the charges .* when the instruction names it/],
      ["CTA+DL+", "CTA+DL+:DOCK 8'\nCTA+DL+", /gives several contacts/],
      ["NAD+DP+", "NAD+SF+", /of a NAD CN or DP/],
      ["COM+dock7@example.invalid:EM", "COM+0200:TE", /several numbers of one kind/],
      ["FTX+SIN+++TAIL LIFT NEEDED", "FTX+SIN++X", /does not read, .*: FTX\.e3/],
      ["GID+2+1:CT", "GID+2+1:CT::91", /line 2: the type of package CT is from a list of the/],
      ["CNT+26:2.4:MTQ", "CNT+2:2", /a total that this mapping does not read: CNT 2/],
      ["CNT+26:2.4:MTQ", "CNT+11:3", /gives the same total more than once/],
      ["+395200000000000029'", "+395200000000000012'", /gives the same label to two packages/],
      ["GIN+BJ+395200000000000012+395200000000000029", "GIN+BJ+1+2+3", /more labels than packages/],
      ["FTX+AAA+++SAMPLE COFFEE", "FTX+AAC+++SAMPLE COFFEE", /line 2 has a text that is not the/],
      ["MEA+WT+G+KGM:6", "MEA+WT+N+KGM:6", /line 2 gives a measure .* not read: MEA WT N/],
      ["MEA+VOL++MTQ:2.4", "MEA+WT+G+KGM:400", /line 1 gives the same measure more than once/],
      ["+395200000000000029'", ":395200000000000029'", /line 1 gives a range of labels/],
      ["CTA+DL+", "CTA+IC+", /one that is not for the delivery/],
      // What the ERP file could not say, and would get wrong without a word.
      ["BGM+610+TRA-0001+9", "BGM+610+TRA-0001+1", /is a cancellation, and the ERP only books/],
      ["KGM:412.5", "GRM:412500", /line 1: a weight in GRM, and this file is in kilograms/],
      ["CNT+11:3'\n", "", /does not say how many packages there are in all/],
    ],
    wrongFile: [
      ["S;1;395200000000000012", "S;3;395200000000000012", /has an S row for line 3, which has no/],
      ["L;2;1;CARTON", "L;1;1;CARTON", /two L rows with the same line number/],
      ["A;SHIP_TO", "A;CONSIGNEE", /two A rows with the same role/],
      ["A;SHIP_TO", "A;WAREHOUSE", /an A row with an unknown role/],
      ["S;1;395200000000000029", "S;2;395200000000000029\r\nS;2;1", /more S rows than packages/],
      ["L;2;1;CARTON", "L;2;2;CARTON", /is of 3 packages, and its lines have 4/],
      ["STANDARD", "OVERNIGHT", /unknown service OVERNIGHT/],
      [
        "STANDARD;CONSIGNOR",
        "STANDARD;THIRD_PARTY",
        /a freight payer is named when a third|parties\.freightPayer: it is missing/,
      ],
      [
        "A;SHIP_TO",
        "A;FREIGHT_PAYER",
        /a freight payer is named when a third|parties\.freightPayer: it is not expected/,
      ],
      ["S;1;395200000000000029", "S;1;395200000000000012", /the same SSCC on two S rows/],
      ["SAMPLE BISCUITS", "S".repeat(71), /line 1: a description is longer than 70 characters/],
      ["A;CARRIER;9520000000080", "A;CARRIER;", /an A row with neither a GLN nor a name/],
      [
        "A;CARRIER;9520000000080;",
        "A;CARRIER;;SAMPLE CARRIER",
        /the party CA has no GLN, and no name/,
      ],
      ["A;CARRIER;9520000000080;;;;;\r\n", "", /needs an A row for its consignor, its carrier and/],
      ["TAIL LIFT NEEDED", "N".repeat(71), /a note is longer than 70 characters/],
    ],
    // The references, since the packages of the goods are counted.
    group: {
      start: "RFF+",
      end: "CPI+",
      occurrence: (n) => [`RFF+ON:PO-${n}'`],
      row: /^R;/gm,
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
  const { inbound, fixture, outbound, mandatory, separates, wrong, wrongFile, group } = tested;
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
    const { issues } = validate(bytes, { registries: [...corpusRegistries] });
    const missing = expect.objectContaining({
      code: "MISSING_MANDATORY_SEGMENT",
      expected: mandatory,
    });
    if (separates) expect(issues).toContainEqual(missing);
    else expect(issues).toEqual([missing]);
    await expect(read(bytes)).rejects.toThrow(`The mandatory ${mandatory} segment is missing`);
  });

  it.each([
    ["it does not read", "DTM+7:20301020:102'", /a date that this mapping does not read: DTM 7/],
    ["it has already", "DTM+137:20301020:102'", /gives the same date more than once/],
  ])("is refused with a date in its header that %s", async (_what, date, says) => {
    const more = edi.replace(/^DTM\+137:.*'\n/m, (issued) => `${issued}${date}\n`);
    expect(more).not.toBe(edi);
    await expect(read(counted(more))).rejects.toThrow(says);
  });

  it("reads the decimal comma of a partner whose UNA declares it", async () => {
    const comma = edi.replace("UNA:+.? '", "UNA:+,? '").replace(/(?<=\d)\.(?=\d)/g, ",");
    expect(comma).not.toBe(edi);
    expect(text(await read(Buffer.from(comma, "latin1")))).toBe(
      text(await read(Buffer.from(edi, "latin1"))),
    );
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
          { [file]: Buffer.from(text.replaceAll(from, to)) },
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

it("reads the name and the street of a party on several lines (PARTIN)", async () => {
  const pool = createMappingPool({ size: 1 });
  try {
    const edi = readFileSync(`${flows}partin-to-csv/fixtures/pin-0001.edi`, "latin1")
      .replace("SAMPLE DEPOT NORD", "SAMPLE RETAIL SA:DEPOT NORD")
      .replace("2 RUE FICTIVE", "ZONE FICTIVE:2 RUE FICTIVE");
    const read = await convertInbound(
      await flow("partin-to-csv"),
      Buffer.from(edi, "latin1"),
      corpusRegistries,
      pool,
    );
    expect(text(read)).toContain(",SAMPLE RETAIL SA DEPOT NORD,ZONE FICTIVE 2 RUE FICTIVE,");
  } finally {
    await pool.close();
  }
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
  /**
   * The tax categories of the European invoice that came after these directories: a partner that
   * sends them has them in its overrides (docs/partner-overrides.md).
   */
  const LATER: Readonly<Record<string, string>> = {
    "invoic-to-einvoice/cases/intra-community-supply.edi": "K",
    "invoic-to-einvoice/cases/reverse-charge.edi": "AE",
  };

  it.each(files)("%s has no issue", (file) => {
    const { issues } = validate(readFileSync(`${flows}${file}`), { registries });
    const known = issues.filter(
      ({ code, position, found }) =>
        code === "UNKNOWN_CODE" && position.tag === "TAX" && found === LATER[file],
    );
    expect(issues.filter((issue) => !known.includes(issue))).toEqual([]);
    expect(known.length > 0).toBe(file in LATER);
  });
});
