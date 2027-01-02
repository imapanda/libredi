import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ErpReport } from "./compare.ts";
import { erpFindings, keepDifferences } from "./pilot-differences.ts";

type File = ErpReport["files"][number];

/** An ERP file as a report has it: the same on both sides, unless said. */
const file = (name: string, more: Partial<File> = {}): File =>
  ({
    result: "identical",
    reference: null,
    ours: `ours/${name}`,
    theirs: `theirs/${name}`,
    ...more,
  }) as File;

const wrong: Partial<File> = {
  result: "different",
  differences: [
    {
      kind: "field",
      record: "line",
      column: "QTY",
      columnNumber: 3,
      ours: { line: 2, value: "7" },
      theirs: { line: 2, value: "234" },
    },
  ],
};

describe("the differences kept of a day, for ERP files", () => {
  const day = "2030-10-15";
  let reports: string;
  beforeEach(async () => {
    reports = await mkdtemp(join(tmpdir(), "libredi-pilot-differences-"));
    await mkdir(join(reports, day));
  });
  afterEach(() => rm(reports, { recursive: true, force: true }));

  /** What is kept after each comparison of the day, with these files. */
  const compared = async (...files: File[]) => {
    const found = new Map([["orders", erpFindings({ files } as unknown as ErpReport)]]);
    const kept = await keepDifferences(reports, day, found, "2030-10-16T06:00:00Z");
    return kept.map(({ of, present, away = false }) => ({ of, present, away }));
  };

  it("are gone when the file is right on both sides, and not when it was taken away", async () => {
    await compared(file("a.csv", wrong), file("b.csv"));
    const there = { of: "a.csv", present: true };
    expect(await compared(file("b.csv"))).toEqual([{ ...there, away: true }]);
    expect(await compared()).toEqual([{ ...there, away: true }]);
    expect(await compared(file("a.csv", wrong))).toEqual([{ ...there, away: false }]);
    expect(await compared(file("a.csv"))).toEqual([{ ...there, present: false, away: false }]);
  });

  it("are gone when the file is paired by a reference since", async () => {
    await compared(file("a.csv", wrong));
    const paired = file("a.csv", { reference: "PO-1", theirs: "theirs/9.csv" });
    expect(await compared(paired)).toEqual([{ of: "a.csv", present: false, away: false }]);
  });

  it("are not gone with a file of the same name on the other side", async () => {
    await compared(file("a.csv", { result: "onlyTheirs", reference: "PO-1", ours: null }));
    const other = file("a.csv", { reference: "PO-2" });
    expect(await compared(other)).toEqual([{ of: "PO-1", present: true, away: true }]);
  });

  it("are left to a person when only Libredi had the file", async () => {
    await compared(file("a.csv", { result: "onlyOurs", theirs: null }), file("b.csv"));
    expect(await compared(file("b.csv"))).toEqual([{ of: "a.csv", present: false, away: true }]);
  });
});
