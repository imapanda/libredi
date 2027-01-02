import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays } from "../pilot-days.ts";
import type { DayDifference } from "../pilot-differences.ts";
import type { PilotReport } from "../pilot-report.ts";
import { cli, corpusRegistryFolder } from "../testing.ts";
import type { Order } from "./business.ts";
import { layOut, type Rehearsal } from "./rehearse.ts";

/*
 * Two weeks of a pilot on a fictitious business: Libredi's side by its own engine, the provider's
 * by a second implementation that differs in every way the rules allow, and is wrong twice. The
 * report must name those two differences, and no other.
 */

const START = "2030-10-14"; // a Monday
const DAYS = 14;

describe("a rehearsal of the pilot, two weeks", () => {
  let registry: { folder: string; remove: () => Promise<void> };
  let folder: string;
  let wrongInvoice = "";
  let wrongOrder = "";
  let orderCut: Order;

  const now = () => new Date(`${addDays(START, DAYS)}T06:00:00Z`);
  const pilot = (...args: string[]) => cli(["pilot", ...args], { cwd: folder, now });
  const openDifferences = async () => {
    const ran = await pilot("differences", "pilot.yaml", "--json");
    return JSON.parse(ran.out) as (DayDifference & { date: string; why: string })[];
  };
  const report = async () => {
    const ran = await pilot("report", "pilot.yaml", "--json");
    expect(ran.err).toBe("");
    return { status: ran.status, report: JSON.parse(ran.out) as PilotReport };
  };

  beforeAll(async () => {
    registry = await corpusRegistryFolder();
    folder = await mkdtemp(join(tmpdir(), "libredi-rehearsal-"));
    const rehearsal: Rehearsal = {
      folder,
      registry: registry.folder,
      views: corpusRegistries,
      start: START,
      days: DAYS,
      customers: 2,
      orders: 1,
      mistakes: (days) => {
        // The second Wednesday's invoice, and the first Thursday's order, of the first customer.
        orderCut = days[3]?.orders[0] as Order;
        wrongOrder = orderCut.number;
        wrongInvoice = days[9]?.invoices[0]?.number as string;
        return { order: wrongOrder, invoice: wrongInvoice };
      },
    };
    await layOut(rehearsal);
    for (let i = 0; i < DAYS; i++) {
      const ran = await pilot("day", "pilot.yaml", "--date", addDays(START, i));
      // 0 or 1: every day could be compared.
      expect([ran.err, [0, 1].includes(ran.status)], ran.out).toEqual(["", true]);
    }
  }, 120_000);
  afterAll(async () => {
    await registry.remove();
    await rm(folder, { recursive: true, force: true });
  });

  it("finds the two mistakes of the provider, and nothing else", async () => {
    const open = await openDifferences();
    const [line] = orderCut.lines;
    const cut = String(line?.quantity).slice(0, -1);
    expect(
      open.map(({ date, flow, of, place, text }) => ({ date, flow, of, place, text })),
    ).toEqual([
      {
        date: "2030-10-17",
        flow: "orders-retail-1",
        of: wrongOrder,
        place: "line.QUANTITY",
        text: `line 2, line.QUANTITY: ours "${line?.quantity}", theirs "${cut}"`,
      },
      {
        date: "2030-10-23",
        flow: "invoices-retail-1",
        of: `INVOIC ${wrongInvoice}`,
        place: "MOA+176 1.2",
        text: expect.stringMatching(/MOA\+176, element 1\.2: ours "[0-9.]+", theirs "[0-9,]+"$/),
      },
    ]);
  });

  it("took as equal only what the rules are for, and says how often", async () => {
    const { report: found } = await report();
    expect(Object.keys(found.absorbed).sort()).toEqual([
      "document-time",
      "interchange-reference",
      "message-reference",
      "numbers",
      "preparation-time",
      "qualified-order",
      "separators",
      "trailing-separators",
      "writing",
    ]);
  });

  it("does not let the pilot end after two weeks, and says all that is missing", async () => {
    const { status, report: found } = await report();
    expect(status).toBe(1);
    const missing = Object.fromEntries(
      found.criteria.map(({ number, missing }) => [number, missing.map(({ text }) => text)]),
    );
    // Two customers, ten working days, one order a day each: despatched and invoiced the next day.
    expect(missing).toEqual({
      1: ["14 days, of the 28 required", "no month end with files"],
      2: ["56 messages, of the 500 required"],
      3: [],
      4: [],
      5: [
        "2 differences not settled: 2 not in the log",
        "2 working days in a row without a difference at the end, of the 10 required (the one before: 2030-10-23, different)",
      ],
      6: [],
    });
  });

  it("settles the two once they are explained and someone else agreed", async () => {
    const ids = (await openDifferences()).map(({ id }) => id);
    const entry = (id: string | undefined, reason: string, agreed: string) =>
      `- { ids: [${id}], category: provider, reason: ${reason}, author: A. Example${agreed} }\n`;
    const write = (agreed: string) =>
      writeFile(
        join(folder, "differences.yaml"),
        entry(ids[0], "it cut the quantity to its first digits", agreed) +
          entry(ids[1], "it rounds the tax of each line", agreed),
      );
    await write("");
    expect((await openDifferences()).map(({ why }) => why)).toEqual([
      "nobody agreed",
      "nobody agreed",
    ]);
    await write(", agreedBy: B. Example");
    expect(await openDifferences()).toEqual([]);
    const { report: found } = await report();
    expect(found.criteria[4]?.missing.map(({ text }) => text)).toEqual([
      expect.stringContaining("2 working days in a row"),
    ]);
    expect(found.categories).toMatchObject({ provider: 2, open: 0 });
    const outside = await readFile(join(folder, "reports/end/outside.md"), "utf8");
    expect(outside).not.toMatch(/retail|PO-|INV-|952/);
  });
});
