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
  /** Qualifiers the partner does not use: what to write in place of what, and what is said. */
  readonly wrong: readonly (readonly [from: string, to: string, says: RegExp])[];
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
      ["QVR+6:124+AF'", "QVR+6:124+QQQ'\nQVR+6:999'", /unknown discrepancy 999/],
      ["QTY+48:48:PCE", "QTY+46:48:PCE", /line 1 has no quantity received \(QTY 48\)/],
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
      ["BGM+230+POC-0100+4", "BGM+230+POC-0100+9", /message function 9 is neither a change/],
      ["RFF+ON:", "RFF+CT:", /does not name its order \(RFF\+ON\)/],
      ["LIN+3+2+", "LIN+3+7+", /line 3: unknown action 7/],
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

describe.each(TYPES)("$type", ({ inbound, fixture, outbound, mandatory, wrong, group }) => {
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

  it.each(wrong)("is refused with %s changed to %s", async (from, to, says) => {
    expect(edi).toContain(from);
    await expect(read(counted(edi.replace(from, to)))).rejects.toThrow(says);
  });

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
