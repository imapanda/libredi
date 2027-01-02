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
    expect(
      validate(bytes, { registries: [...corpusRegistries] }).issues.map((issue) => issue.code),
    ).toEqual(["MISSING_MANDATORY_SEGMENT"]);
    await expect(read(bytes)).rejects.toThrow(
      new RegExp(`MISSING_MANDATORY_SEGMENT[^]*${mandatory}`),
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
