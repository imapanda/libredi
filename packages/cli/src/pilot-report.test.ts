import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pilotCommand } from "./pilot.ts";
import { type DaySummary, type FlowSummary, settingsOf } from "./pilot-day.ts";
import { addDays, isWorkingDay } from "./pilot-days.ts";
import type { DayDifference } from "./pilot-differences.ts";
import type { Pilot } from "./pilot-file.ts";
import type { LogEntry } from "./pilot-log.ts";
import { evaluate, type Recorded, type RecordedDay, reportText } from "./pilot-report.ts";

/*
 * The exit criteria of the pilot, from recorded days: a pilot that meets them all, then each thing
 * that must make one of them, and that one only, fail.
 */

const START = "2030-10-01"; // a Tuesday

const pilot: Pilot = {
  reports: "/reports",
  timeZone: "Europe/Paris",
  flows: [
    ["orders", "retail", { flow: "flow.yaml" }],
    ["invoices", "retail", { edifact: ["INVOIC"] }],
    ["contrls", "retail", { edifact: ["CONTRL"] }],
    ["wholesale-orders", "wholesale", { flow: "flow.yaml" }],
  ].map(([name, partner, files]) => ({
    name: name as string,
    partner: partner as string,
    files: files as Pilot["flows"][number]["files"],
    ours: "/ours",
    theirs: "/theirs",
    rules: [],
    notCompared: [],
    quiet: [],
    mayBeEmpty: "as expected",
  })),
};

/** A flow of a day with `both` messages of a type that both sides have. */
const flow = (name: string, type: string, both: number, more: Partial<FlowSummary> = {}) =>
  ({
    name,
    result: both === 0 ? "empty" : "identical",
    files: { ours: both, theirs: both },
    skipped: { ours: 0, theirs: 0 },
    summary: { identical: both, different: 0, onlyOurs: 0, onlyTheirs: 0, unreadable: 0 },
    types: both === 0 ? {} : { [type]: { both, oneSide: 0 } },
    rules: [],
    settings: settingsOf(
      pilot,
      pilot.flows.find((one) => one.name === name) as Pilot["flows"][number],
    ),
    ...(both === 0 ? { emptyBecause: "as expected" } : {}),
    ...more,
  }) satisfies FlowSummary;

const summary = (date: string, flows: readonly FlowSummary[]): DaySummary => ({
  date,
  result: flows.every(({ result }) => result === "empty") ? "empty" : "identical",
  flows,
  files: flows.reduce((sum, { files }) => sum + files.ours + files.theirs, 0),
  cleanWorkingDays: 0,
  differences: { present: 0, gone: 0 },
});

/** A day on which no flow has anything to compare, as expected. */
const quietDay = (date: string) =>
  summary(
    date,
    pilot.flows.map(({ name }) => flow(name, "ORDERS", 0)),
  );

/** Five weeks, from Tuesday 1 October to Monday 4 November 2030: every criterion is met. */
function complete(): { -readonly [K in keyof Recorded]: Recorded[K] } & { days: RecordedDay[] } {
  const days = Array.from({ length: 35 }, (_, i): RecordedDay => {
    const date = addDays(START, i);
    if (!isWorkingDay(date)) return { date, differences: [] };
    const flows = [
      flow("orders", "ORDERS", 20),
      flow("invoices", "INVOIC", 20),
      flow("contrls", "CONTRL", 10),
      flow("wholesale-orders", "ORDERS", 1),
    ];
    return { date, summary: summary(date, flows), differences: [] };
  });
  return {
    pilot,
    criteria: {
      start: START,
      busiestWeekday: "monday",
      types: ["ORDERS", "INVOIC"],
      partners: [
        { name: "retail", exchanges: ["ORDERS", "INVOIC"], inbound: "/inbound/retail" },
        {
          name: "wholesale",
          exchanges: ["ORDERS"],
          noAcknowledgements: "it reads none",
          sendsNothing: "it orders by telephone",
        },
      ],
    },
    days,
    log: new Map(),
    inbound: [{ partner: "retail", folder: "/inbound/retail", waiting: 0, refused: 0 }],
    unseen: [],
    aside: [],
    repeated: [],
    before: [],
    after: [],
    elsewhere: new Set(),
    today: "2030-11-05",
  };
}

const difference = (id: string, more: Partial<DayDifference> = {}): DayDifference => ({
  id,
  flow: "invoices",
  type: "INVOIC",
  of: "INVOIC INV-1",
  place: "MOA+77 1.2",
  text: 'segment 30, MOA+77, element 1.2: ours "162.36", theirs "162.37"',
  firstSeen: "2030-10-02T04:30:00.000Z",
  present: true,
  ...more,
});
const entry = (more: Partial<LogEntry> = {}): LogEntry => ({
  ids: [],
  category: "provider",
  reason: "the provider rounds each line",
  author: "A. Example",
  agreedBy: "B. Example",
  ...more,
});

/** Changes the recorded day of this date. */
function change(
  recorded: { days: RecordedDay[] },
  date: string,
  to: (day: RecordedDay) => RecordedDay,
): void {
  const at = recorded.days.findIndex((day) => day.date === date);
  recorded.days[at] = to(recorded.days[at] as RecordedDay);
}
/** Differences on a day, as its summary counts them: the flow of the present ones differs. */
const withDifferences =
  (...differences: DayDifference[]) =>
  (day: RecordedDay): RecordedDay => {
    const present = differences.filter((one) => one.present);
    const summary = day.summary as DaySummary;
    return {
      date: day.date,
      differences,
      summary: {
        ...summary,
        result: present.length === 0 ? summary.result : "different",
        differences: { present: present.length, gone: differences.length - present.length },
      },
    };
  };
const withFlow =
  (name: string, more: Partial<FlowSummary>, result: DaySummary["result"] = "identical") =>
  (day: RecordedDay): RecordedDay => ({
    ...day,
    summary: {
      ...(day.summary as DaySummary),
      result,
      flows: (day.summary as DaySummary).flows.map((one) =>
        one.name === name ? { ...one, ...more } : one,
      ),
    },
  });

describe("the exit criteria of the pilot", () => {
  it("are met by a complete pilot, with the files that show it", () => {
    const report = evaluate(complete());
    expect(report.criteria.flatMap(({ missing }) => missing)).toEqual([]);
    expect([report.met, report.start, report.until]).toEqual([true, START, "2030-11-04"]);
    expect(report.criteria.map(({ number, met }) => [number, met])).toEqual(
      [1, 2, 3, 4, 5, 6].map((number) => [number, true]),
    );
    expect(report.criteria[0]?.evidence).toEqual([
      "2030-10-01/summary.json",
      "2030-11-04/summary.json",
    ]);
    expect(report.criteria[5]?.evidence).toContain("2030-10-01/contrls.json");
  });

  const day = (date: string) => date;
  const CASES: [string, number, (recorded: ReturnType<typeof complete>) => void, string][] = [
    ["27 days", 1, (r) => r.days.splice(0, 8), "27 days, of the 28 required"],
    [
      "a working day that was not compared",
      1,
      (r) => change(r, day("2030-10-08"), ({ date }) => ({ date, differences: [] })),
      "not in a row: 1 day not compared (2030-10-08)",
    ],
    ["no month end", 1, (r) => r.days.splice(28, 7), "no month end with files"],
    [
      "a month end without files",
      1,
      (r) =>
        change(r, day("2030-10-31"), ({ date }) => ({
          date,
          differences: [],
          summary: quietDay(date),
        })),
      "no month end with files",
    ],
    [
      "the busiest weekday without files",
      1,
      (r) => {
        r.criteria = { ...r.criteria, busiestWeekday: "sunday" };
      },
      "no sunday with files, the busiest weekday",
    ],
    [
      "too few messages in all",
      2,
      (r) => {
        r.days = r.days.map((one) =>
          one.summary === undefined
            ? one
            : withFlow("invoices", { types: { INVOIC: { both: 2, oneSide: 0 } } })(
                withFlow("orders", { types: { ORDERS: { both: 10, oneSide: 0 } } })(one),
              ),
        );
      },
      "325 messages, of the 500 required",
    ],
    [
      "a type in scope that was never compared",
      2,
      (r) => {
        r.criteria = { ...r.criteria, types: ["ORDERS", "INVOIC", "DESADV"] };
      },
      "DESADV: none, and it is in scope",
    ],
    [
      "a partner without a type it exchanges",
      3,
      (r) => {
        r.criteria = {
          ...r.criteria,
          partners: r.criteria.partners.map((partner) => ({
            ...partner,
            exchanges: ["ORDERS", "INVOIC"],
          })),
        };
      },
      "wholesale: no message of a type it exchanges (INVOIC)",
    ],
    [
      "a file that one side only has, even explained",
      4,
      (r) => {
        const alone = { identical: 19, different: 0, onlyOurs: 0, onlyTheirs: 1, unreadable: 0 };
        change(r, day("2030-10-08"), (one) =>
          withDifferences(difference("d-1", { flow: "orders" }))(
            withFlow("orders", { summary: alone })(one),
          ),
        );
        r.log = new Map([["d-1", entry()]]);
      },
      "2030-10-08, orders: 1 only in theirs",
    ],
    [
      "a file that could not be read, even explained",
      4,
      (r) => {
        const broken = { identical: 19, different: 0, onlyOurs: 0, onlyTheirs: 0, unreadable: 1 };
        change(r, day("2030-10-08"), (one) =>
          withDifferences(difference("d-1", { flow: "orders" }))(
            withFlow("orders", { summary: broken })(one),
          ),
        );
        r.log = new Map([["d-1", entry()]]);
      },
      "2030-10-08, orders: 1 not readable",
    ],
    [
      "a file of a Saturday that no comparison has",
      4,
      (r) => {
        r.unseen = [{ flow: "orders", side: "theirs", date: "2030-10-12", names: ["9.csv"] }];
      },
      "2030-10-12, orders, theirs: 1 file on one side that no comparison has (9.csv)",
    ],
    [
      "later days that were not compared",
      1,
      (r) => {
        const late = (date: string) => ({ flow: "orders", side: "ours", date, names: ["9.csv"] });
        r.unseen = ["2030-11-05", "2030-11-06", "2030-11-07"].map(late) as Recorded["unseen"];
        r.today = "2030-11-07"; // what comes in today is compared tomorrow
      },
      "2 later days with files, not compared (2030-11-05, 2030-11-06)",
    ],
    [
      "a folder that may be a day written otherwise",
      4,
      (r) => {
        r.aside = [{ flow: "orders", side: "ours", folder: "2030-10-1", files: 2 }];
      },
      "orders, ours, 2030-10-1/: 2 files in a folder that is no day, compared by nobody",
    ],
    [
      "a flow with nothing to compare, whose explanation was taken back",
      4,
      (r) => {
        change(r, day("2030-10-08"), ({ date }) => ({
          date,
          differences: [],
          summary: quietDay(date),
        }));
        r.pilot = {
          ...pilot,
          flows: pilot.flows.map(({ mayBeEmpty: _, ...one }) =>
            one.name === "orders" ? one : { ...one, mayBeEmpty: "as expected" },
          ),
        };
      },
      "2030-10-08, orders: nothing to compare, and nobody said why",
    ],
    [
      "a folder of a day to come, as of another year",
      4,
      (r) => {
        r.unseen = [{ flow: "orders", side: "theirs", date: "2031-10-09", names: ["1.csv"] }];
      },
      "2031-10-09, orders, theirs: 1 file of a day to come (1.csv)",
    ],
    [
      "days compared before a rule was turned off",
      5,
      (r) => {
        const off = { rule: "batching off", reason: "one invoice each", option: "" };
        r.pilot = {
          ...pilot,
          flows: pilot.flows.map((one) =>
            one.name === "invoices" ? { ...one, rules: [off] } : one,
          ),
        };
        r.days = r.days.map((one) =>
          one.summary === undefined || one.date === "2030-10-08"
            ? one
            : withFlow("invoices", { rules: [off] })(one),
        );
      },
      "1 day compared with a rule that the pilot file turned off since: to compare again (2030-10-08)",
    ],
    [
      "clean days that are not those of now",
      5,
      (r) => {
        for (let i = 0; i < 9; i++) {
          const date = addDays("2030-11-04", -i);
          if (date === "2030-10-31" || !isWorkingDay(date)) continue;
          change(r, date, ({ date }) => ({ date, differences: [], summary: quietDay(date) }));
        }
        // The month end keeps its files, and two more weeks have none.
        for (let i = 1; i <= 10; i++) {
          const date = addDays("2030-11-04", i);
          r.days.push({ date, differences: [], summary: quietDay(date) });
        }
        r.today = "2030-11-15";
      },
      "no file in the last 14 days: the clean days are not those of now",
    ],
    [
      "later days that differ, left out by the day that was chosen",
      5,
      (r) => {
        const date = "2030-11-05";
        r.after = [{ date, differences: [], summary: { ...quietDay(date), result: "different" } }];
        r.until = "2030-11-04";
      },
      "1 later day compared, and not clean (2030-11-05)",
    ],
    [
      "an interchange with the reference of another day",
      6,
      (r) => {
        r.repeated = [
          { flow: "invoices", reference: "R1", date: "2030-10-09", first: "2030-10-08" },
        ];
      },
      "1 interchange of Libredi with the reference of an earlier one to the same recipient, who would drop it as a duplicate (R1: 2030-10-08, then 2030-10-09)",
    ],
    [
      "days compared with other folders than today's",
      5,
      (r) => change(r, day("2030-10-08"), withFlow("orders", { settings: "[]" })),
      "1 day compared with other folders, types or pairing than the pilot file has now: to compare again (2030-10-08)",
    ],
    [
      "an entry left aside",
      4,
      (r) => change(r, day("2030-10-08"), withFlow("orders", { skipped: { ours: 0, theirs: 2 } })),
      "2030-10-08, orders: 2 that could not be compared",
    ],
    [
      "messages that no flow compares",
      4,
      (r) => change(r, day("2030-10-08"), withFlow("contrls", { uncompared: { APERAK: 3 } })),
      "2030-10-08, contrls: 3 messages of a type that no flow compares",
    ],
    [
      "a difference that is not in the log",
      5,
      (r) => change(r, day("2030-10-08"), withDifferences(difference("d-1"))),
      "1 difference not settled: 1 not in the log",
    ],
    [
      "a difference that its author alone agreed with",
      5,
      (r) => {
        change(r, day("2030-10-08"), withDifferences(difference("d-1")));
        r.log = new Map([["d-1", entry({ agreedBy: "a. example" })]]);
      },
      "1 agreed by its own author",
    ],
    [
      "a fault of Libredi that is still there",
      5,
      (r) => {
        change(r, day("2030-10-08"), withDifferences(difference("d-1")));
        r.log = new Map([["d-1", entry({ category: "libredi" })]]);
      },
      "1 still there: to be fixed, and its day compared again",
    ],
    [
      "a difference that is gone, and nobody said why",
      5,
      (r) => change(r, day("2030-10-08"), withDifferences(difference("d-1", { present: false }))),
      "1 not in the log",
    ],
    [
      "a day whose differences were lost",
      5,
      (r) =>
        change(r, day("2030-10-08"), (one) => ({
          ...withDifferences(difference("d-1"))(one),
          differences: [],
        })),
      "1 day to compare again: differences.json is not what the summary counted (2030-10-08)",
    ],
    [
      "a day whose summary counts a difference that the flow does not have",
      5,
      (r) =>
        change(
          r,
          day("2030-10-08"),
          withFlow("invoices", {
            summary: { identical: 9, different: 1, onlyOurs: 0, onlyTheirs: 0, unreadable: 0 },
          }),
        ),
      "1 day to compare again",
    ],
    [
      "a fault of Libredi on a day with nothing left to compare",
      5,
      (r) => {
        change(r, day("2030-10-25"), ({ date }) =>
          withDifferences(difference("d-1", { present: false }))({
            date,
            differences: [],
            summary: quietDay(date),
          }),
        );
        r.log = new Map([["d-1", entry({ category: "libredi" })]]);
      },
      "(the one before: 2030-10-25, a day when Libredi was wrong)",
    ],
    [
      "a fault of Libredi on a weekend of the last ten days",
      5,
      (r) => {
        change(r, day("2030-10-26"), ({ date }) =>
          withDifferences(difference("d-1", { present: false }))({
            date,
            differences: [],
            summary: quietDay(date),
          }),
        );
        r.log = new Map([["d-1", entry({ category: "libredi" })]]);
      },
      "6 working days in a row without a difference at the end, of the 10 required (the one before: 2030-10-26, a day when Libredi was wrong)",
    ],
    [
      "days compared with a rule that was taken back since",
      5,
      (r) => {
        const rules = [{ rule: "ignore line.QUANTITY", reason: "a try" }];
        for (const date of ["2030-10-08", "2030-10-09"]) {
          change(r, day(date), withFlow("orders", { rules }));
        }
      },
      "2 days compared with a rule that is no longer in the pilot file: to compare again (orders: ignore line.QUANTITY)",
    ],
    [
      "an entry of the log for a difference that no day has",
      5,
      (r) => {
        r.log = new Map([["d-9", entry()]]);
      },
      "the log explains 1 difference that no day of the pilot has: d-9",
    ],
    [
      "a fault of Libredi in the last ten days, though fixed",
      5,
      (r) => {
        change(r, day("2030-10-25"), withDifferences(difference("d-1", { present: false })));
        r.log = new Map([["d-1", entry({ category: "libredi", agreedBy: "" })]]);
      },
      "6 working days in a row without a difference at the end, of the 10 required (the one before: 2030-10-25, a day when Libredi was wrong)",
    ],
    [
      "an explained difference in the last ten days",
      5,
      (r) => {
        change(r, day("2030-10-25"), withDifferences(difference("d-1")));
        r.log = new Map([["d-1", entry()]]);
      },
      "(the one before: 2030-10-25, different)",
    ],
    [
      "a partner whose acknowledgements were not compared",
      6,
      (r) => {
        r.days = r.days.map((one) =>
          one.summary === undefined ? one : withFlow("contrls", { types: {} })(one),
        );
      },
      "retail: no acknowledgement was compared",
    ],
    [
      "a copy that Libredi did not take in",
      6,
      (r) => {
        r.inbound = [{ partner: "retail", folder: "/inbound/retail", waiting: 1, refused: 0 }];
      },
      "retail, /inbound/retail: 1 file of a partner not taken in by Libredi",
    ],
    [
      "a copy that Libredi set aside",
      6,
      (r) => {
        r.inbound = [{ partner: "retail", folder: "/inbound/retail", waiting: 0, refused: 2 }];
      },
      "retail, /inbound/retail: 2 files of a partner that Libredi set aside, in error/",
    ],
  ];
  it.each(CASES)("are not met with %s", (_what, number, spoil, message) => {
    const recorded = complete();
    spoil(recorded);
    const report = evaluate(recorded);
    expect(report.met).toBe(false);
    expect(report.criteria.filter(({ met }) => !met).map((one) => one.number)).toEqual([number]);
    const missing = report.criteria[number - 1]?.missing.map(({ text }) => text) ?? [];
    expect(missing).toEqual([expect.stringContaining(message)]);
    expect(reportText(report)).toContain(message);
  });

  it.each(["2030-10-08", "2030-10-12"])(
    "are not met when the comparison of a day failed, worked or not: %s",
    (date) => {
      const recorded = complete();
      change(recorded, date, () => ({
        date,
        differences: [],
        summary: {
          ...summary(date, [
            flow("orders", "ORDERS", 1, { result: "failed" }),
            ...quietDay(date).flows.filter(({ name }) => name !== "orders"),
          ]),
          result: "failed",
        },
      }));
      const report = evaluate(recorded);
      expect(report.criteria.filter(({ met }) => !met).map(({ number }) => number)).toEqual([1, 4]);
      expect(report.criteria[0]?.missing[0]?.text).toContain(`1 day not compared (${date})`);
      expect(report.criteria[3]?.missing[0]?.text).toBe(`${date}, orders: not compared`);
    },
  );

  it("are not met by days compared before a flow joined the pilot file", () => {
    const recorded = complete();
    const without = (one: RecordedDay): RecordedDay => {
      const flows = (one.summary as DaySummary).flows.filter(({ name }) => name !== "orders");
      return { ...one, summary: { ...(one.summary as DaySummary), flows } };
    };
    change(recorded, "2030-10-08", without);
    change(recorded, "2030-11-01", without);
    const report = evaluate(recorded);
    const missing = (number: number) =>
      report.criteria[number - 1]?.missing.map(({ text }) => text) ?? [];
    expect(missing(1)).toEqual(["not in a row: 2 days not compared (2030-10-08, 2030-11-01)"]);
    expect(missing(4)[0]).toBe(
      "2030-10-08, orders: not compared that day, when the pilot file did not have the flow",
    );
    expect(missing(5)).toEqual([
      expect.stringContaining("1 working day in a row without a difference at the end"),
    ]);
  });

  it("are not met by a day compared before it was over, nor by one called identical without a file", () => {
    const recorded = complete();
    change(recorded, "2030-10-08", (one) => ({
      ...one,
      summary: { ...(one.summary as DaySummary), result: "unconfirmed", unfinished: true },
    }));
    const missing = evaluate(recorded).criteria.map(({ missing }) => missing.length);
    expect(missing).toEqual([1, 0, 0, 1, 0, 0]);

    const old = complete();
    change(old, "2030-11-01", ({ date }) => ({
      date,
      differences: [],
      summary: { ...quietDay(date), result: "identical" },
    }));
    expect(evaluate(old).criteria[4]?.missing[0]?.text).toContain("1 working day in a row");
  });

  it("say of a last day that was chosen what came after it, and how old it is", () => {
    const recorded = complete();
    recorded.unseen = [{ flow: "orders", side: "ours", date: "2030-11-05", names: ["9.csv"] }];
    recorded.today = "2030-11-10";
    recorded.until = "2030-11-04";
    const report = evaluate(recorded);
    expect(report.met).toBe(true);
    expect(report.criteria[0]?.facts.map(({ text }) => text)).toEqual(
      expect.arrayContaining([
        "the last day compared was 6 days ago",
        "1 later day with files, not compared (2030-11-05)",
      ]),
    );
  });

  it("say what was empty and why, what is before the first day, and the weekends nobody compared", () => {
    const recorded = complete();
    change(recorded, "2030-10-08", (one) => {
      const { flows } = one.summary as DaySummary;
      const empty = flow("orders", "ORDERS", 0);
      const now = flows.map((of) => (of.name === "orders" ? empty : of));
      return { ...one, summary: { ...(one.summary as DaySummary), flows: now } };
    });
    recorded.before = ["2029-10-09", "2029-10-09"].map((date) => ({
      ...{ flow: "orders", date },
      side: "ours" as const,
    }));
    const report = evaluate(recorded);
    expect(report.met).toBe(true);
    const facts = report.criteria.flatMap(({ facts }) => facts.map(({ text }) => text));
    expect(facts).toEqual(
      expect.arrayContaining([
        "orders: nothing to compare on 1 working day, as expected",
        "2 files of 1 day before the first one, which nobody looks at (2029-10-09)",
        expect.stringContaining("10 Saturdays and Sundays not compared, and no file of theirs"),
      ]),
    );
    expect(reportText(report, true)).not.toMatch(/2029|orders/);
  });

  it("list every rule that a day used, with its days, and leave to a person what no file says", () => {
    const recorded = complete();
    const rule = (rule: string, reason: string) => ({ rule, reason });
    const now = rule("ignore UNB.7", "nobody reads it");
    recorded.pilot = {
      ...pilot,
      flows: pilot.flows.map((one) =>
        one.name === "invoices" ? { ...one, rules: [{ ...now, option: "" }] } : one,
      ),
    };
    change(
      recorded,
      "2030-10-08",
      withFlow("invoices", { rules: [rule("batching off", "a try")] }),
    );
    change(recorded, "2030-10-09", withFlow("invoices", { rules: [now] }));
    const report = evaluate(recorded);
    expect(report.rules).toEqual([
      {
        flow: "invoices",
        ...rule("batching off", "a try"),
        days: ["2030-10-08"],
        current: false,
      },
      { flow: "invoices", ...now, days: ["2030-10-09"], current: true },
    ]);
    const text = reportText(report);
    expect(text).toContain(
      "- invoices: batching off, because a try (on 1 day, 2030-10-08 to 2030-10-08, no longer in the pilot file)",
    );
    for (const shown of [text, reportText(report, true)]) {
      expect(shown).toContain("- [ ] the copies of both sides are complete");
    }
  });

  it("take an explanation of a day before the first one, when the pilot was started again", () => {
    const recorded = complete();
    recorded.log = new Map([["d-9", entry()]]);
    recorded.elsewhere = new Set(["d-9"]);
    expect(evaluate(recorded).met).toBe(true);
  });

  it("do not take acknowledgements for messages of a partner", () => {
    const recorded = complete();
    recorded.days = recorded.days.map((one) =>
      one.summary === undefined || one.date === "2030-10-01"
        ? one
        : withFlow("wholesale-orders", { types: { CONTRL: { both: 5, oneSide: 0 } } })(one),
    );
    expect(evaluate(recorded).criteria[2]?.facts.map(({ text }) => text)).toContain(
      "with fewer than 10 messages: wholesale (1)",
    );
  });

  it("say which messages do not count, when a flow is no longer in the pilot file", () => {
    const recorded = complete();
    recorded.pilot = { ...pilot, flows: pilot.flows.filter(({ name }) => name !== "invoices") };
    const volume = evaluate(recorded).criteria[1];
    expect(volume?.facts.map(({ text }) => text)).toContain(
      "500 messages of flows that are no longer in the pilot file, not counted",
    );
  });

  it("count a difference in an acknowledgement against the acknowledgements too", () => {
    const recorded = complete();
    const inContrl = difference("d-1", { type: "CONTRL", flow: "contrls" });
    change(recorded, "2030-10-08", withDifferences(inContrl));
    const notMet = () =>
      evaluate(recorded)
        .criteria.filter(({ met }) => !met)
        .map(({ number }) => number);
    expect(notMet()).toEqual([5, 6]);
    recorded.log = new Map([["d-1", entry()]]);
    expect(notMet()).toEqual([]);
  });

  it("take few messages of a type when they are all that there were", () => {
    const recorded = complete();
    const few = (oneSide: number) => {
      recorded.days = recorded.days.map((one) => {
        if (one.summary === undefined) return one;
        const both = one.date === "2030-10-08" ? 3 : 0;
        const types = { INVOIC: { both, oneSide: both === 0 ? 0 : oneSide } };
        const orders = withFlow("orders", { types: { ORDERS: { both: 30, oneSide: 0 } } })(one);
        return withFlow("invoices", { types })(orders);
      });
      return evaluate(recorded).criteria[1];
    };
    expect(few(0)).toMatchObject({ met: true });
    expect(few(0)?.facts.map(({ text }) => text)).toContain("INVOIC: 3, all that there were");
    expect(few(2)).toMatchObject({ met: false });
  });

  it("let one person who works alone agree with their own explanation, when the pilot file says so", () => {
    const recorded = complete();
    change(recorded, "2030-10-08", withDifferences(difference("d-1")));
    recorded.log = new Map([["d-1", entry({ author: "C. Example", agreedBy: "C. Example" })]]);
    expect(evaluate(recorded).met).toBe(false);
    recorded.criteria = { ...recorded.criteria, alone: "C. Example" };
    expect(evaluate(recorded).met).toBe(true);
  });

  it("say nothing of a partner, a document or a value outside the private environment", () => {
    const recorded = complete();
    change(recorded, "2030-10-08", (one) =>
      withDifferences(difference("d-1"))(
        withFlow("orders", { skipped: { ours: 0, theirs: 2 } })(one),
      ),
    );
    change(recorded, "2030-10-09", ({ date }) => ({ date, differences: [] }));
    recorded.inbound = [{ partner: "retail", folder: "/inbound/retail", waiting: 1, refused: 1 }];
    recorded.unseen = [
      { flow: "orders", side: "theirs", date: "2030-10-12", names: ["INV-1.csv"] },
    ];
    recorded.pilot = {
      ...pilot,
      flows: pilot.flows.map((one) => ({
        ...one,
        rules: [{ rule: "ignore UNB.7", option: "", reason: "SAMPLE RETAIL SA reads it" }],
      })),
    };
    const report = evaluate(recorded);
    const inside = reportText(report);
    const outside = reportText(report, true);
    for (const name of ["retail", "wholesale", "SAMPLE"]) {
      expect(inside).toContain(name);
      expect(outside).not.toContain(name);
    }
    expect(outside).toContain("| 4 | Same files | **no** |");
    expect(outside).not.toMatch(/162|INV-1|d-1|\/inbound|20[0-9]{2}/);
  });
});

describe("libredi pilot report and differences", () => {
  let root: string;
  let out = "";
  let err = "";
  let now = new Date();
  const run = (...args: string[]) => {
    out = "";
    err = "";
    return pilotCommand(args, {
      env: {},
      cwd: root,
      now: () => now,
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    });
  };
  const PILOT = `reports: reports
log: differences.yaml
criteria:
  start: 2030-10-15
  busiestWeekday: monday
  types: [INVOIC]
  partners: [{ name: retail, exchanges: [INVOIC], noAcknowledgements: it reads none, inbound: inbound }]
flows:
  - { name: invoices, partner: retail, edifact: [INVOIC], ours: ours, theirs: theirs }
`;
  const invoice = (amount: string, name = "SAMPLE") =>
    `UNB+UNOA:3+9520000000035:14+9520000000011:14+301015:1000+R1'UNH+1+INVOIC:D:96A:UN:EAN008'BGM+380+INV-1+9'FTX+AAI+++${name}'MOA+77:${amount}'UNT+5+1'UNZ+1+R1'`;
  const write = async (path: string, content: string) => {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  };

  beforeEach(async () => {
    now = new Date("2030-12-01T06:00:00Z");
    root = await mkdtemp(join(tmpdir(), "libredi-pilot-report-"));
    await write("pilot.yaml", PILOT);
    await write("differences.yaml", "");
    await mkdir(join(root, "inbound"));
    await write("ours/2030-10-15/a.edi", invoice("162.36"));
    await write("theirs/2030-10-15/1.edi", invoice("162.37", "SAMPLE?'S"));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));
  const compareDay = () => run("day", "pilot.yaml", "--date", "2030-10-15");
  const ids = async () =>
    (
      JSON.parse(
        await readFile(join(root, "reports/2030-10-15/differences.json"), "utf8"),
      ) as DayDifference[]
    ).map(({ id, place, present }) => ({ id, place, present }));

  it("keep every difference that was ever reported, until the log settles it", async () => {
    expect(await compareDay()).toBe(1);
    expect(out).toContain("Differences: 2. Each goes in the log of differences today");
    const found = await ids();
    expect(found.map(({ place }) => place)).toEqual(["FTX+AAI 4.1", "MOA+77 1.2"]);
    const [name, amount] = found.map(({ id }) => id) as [string, string];

    expect(await run("differences", "pilot.yaml")).toBe(1);
    expect(out).toContain("invoices, MOA+77 1.2: 1, not in the log\n");
    expect(out).toContain(`  ${amount}  2030-10-15  INVOIC INV-1: segment 4, MOA+77`);
    expect(out).toContain("2 of 2 differences not settled");
    expect(await run("differences", "pilot.yaml", "--yaml")).toBe(1);
    // What it writes is an entry to fill in, which settles nothing as it is.
    await write("differences.yaml", out);
    expect(await run("differences", "pilot.yaml")).toBe(1);
    expect(out).toContain("invoices, MOA+77 1.2: 1, not understood yet\n");

    // The name is fixed: gone from the comparison, and still to be explained. The amount stays.
    await write("ours/2030-10-15/a.edi", invoice("162.36", "SAMPLE?'S"));
    expect(await compareDay()).toBe(1);
    expect(out).toContain(
      "Differences: 1, and 1 of earlier comparisons of this day that are gone.",
    );
    expect(await ids()).toEqual([
      { id: amount, place: "MOA+77 1.2", present: true },
      { id: name, place: "FTX+AAI 4.1", present: false },
    ]);
    await write(
      "differences.yaml",
      `- { ids: [${name}], category: libredi, reason: an apostrophe was lost, author: A. Example }
- { ids: [${amount}], category: provider, reason: it rounds each line, author: A. Example, agreedBy: B. Example }
`,
    );
    expect(await run("differences", "pilot.yaml")).toBe(0);
    expect(out).toBe("0 of 2 differences not settled.\n");

    // Another amount is another difference: what explains the first does not cover it.
    await write("theirs/2030-10-15/1.edi", invoice("126.36", "SAMPLE?'S"));
    await compareDay();
    expect(await run("differences", "pilot.yaml")).toBe(1);
    expect(out).toContain("1 of 3 differences not settled");
  });

  it("write the report, whole and for outside, and say what is not met", async () => {
    await compareDay();
    expect(await run("report", "pilot.yaml")).toBe(1);
    expect(out).toContain("# Shadow pilot, 2030-10-15 to 2030-10-15");
    expect(out).toContain("- 1 day, of the 28 required");
    expect(out).toContain("- 2 differences not settled: 2 not in the log");
    const file = (name: string) => readFile(join(root, "reports/end", name), "utf8");
    expect(await file("report.md")).toBe(out);
    expect(JSON.parse(await file("report.json"))).toMatchObject({ met: false });
    expect(await run("report", "pilot.yaml", "--outside", "--until", "2030-10-15")).toBe(1);
    expect(await file("outside.md")).toBe(out);
    expect(out).not.toMatch(/retail|INV-1|162/);
  });

  it.each([
    ["differences.yaml", "ids: [d-000000000000]", "the log of differences is a list"],
    ["differences.yaml", "- { ids: [1] }", "ids is a list of ids such as"],
    [
      "differences.yaml",
      "- { ids: [d-000000000000], category: ours }",
      "category is one of libredi, provider",
    ],
    ["differences.yaml", "- { ids: [d-000000000000], agreed: B }", "has no agreed"],
    [
      "differences.yaml",
      "- { ids: [d-000000000000] }\n- { ids: [d-000000000000] }",
      "d-000000000000 is explained twice",
    ],
    ["pilot.yaml", PILOT.replace("log: differences.yaml\n", ""), "needs `criteria` and `log`"],
    [
      "pilot.yaml",
      PILOT.replace("partner: retail", "partner: other"),
      "flows[0].partner is not one of criteria.partners",
    ],
    ["pilot.yaml", PILOT.replace("monday", "Monday"), "busiestWeekday is a day such as monday"],
    [
      "pilot.yaml",
      PILOT.replace("inbound: inbound", "inbound: nowhere"),
      "the inbound folder of a partner cannot be read",
    ],
    ["pilot.yaml", PILOT.replace(", inbound: inbound", ""), "criteria.partners[0] has inbound"],
    [
      "pilot.yaml",
      PILOT.replace(
        "inbound: inbound }",
        "inbound: inbound }, { name: wholesale, exchanges: [INVOIC], inbound: inbound/ }",
      ),
      "criteria.partners[1].inbound is the folder of criteria.partners[0]",
    ],
    [
      "pilot.yaml",
      PILOT.replace("inbound: inbound", "inbound: inbound, sendsNothing: no"),
      "criteria.partners[0] has inbound",
    ],
    [
      "pilot.yaml",
      PILOT.replace("theirs: theirs", "theirs: gone"),
      "flows[0].theirs cannot be read",
    ],
    ["pilot.yaml", PILOT.replace("types: [INVOIC]", "types: []"), "criteria.types is a list"],
  ])("refuse a %s that holds %j", async (path, content, message) => {
    await write(path, content);
    expect(await run("report", "pilot.yaml")).toBe(3);
    expect(err).toContain(message);
  });

  it("stop on evidence that cannot be read, rather than report without it", async () => {
    await compareDay();
    await write("reports/2030-10-15/differences.json", "[{}]");
    expect(await run("report", "pilot.yaml")).toBe(4);
    expect(err).toContain("2030-10-15/differences.json");
    // Nor does a new comparison of the day write over it.
    expect(await compareDay()).toBe(4);
    expect(await readFile(join(root, "reports/2030-10-15/differences.json"), "utf8")).toBe("[{}]");
  });

  it("refuse folders that are in a Git checkout, by a link too", async () => {
    const checkout = join(root, "checkout");
    await mkdir(join(checkout, ".git"), { recursive: true });
    await mkdir(join(checkout, "files"));
    for (const [from, to] of [
      ["ours: ours", "ours: checkout/files"],
      ["reports: reports", "reports: checkout/not/there/yet"],
      ["inbound: inbound", "inbound: link"],
      ["log: differences.yaml", "log: link/differences.yaml"],
    ] as const) {
      await symlink(join(checkout, "files"), join(root, "link")).catch(() => {});
      await write("pilot.yaml", PILOT.replace(from, to));
      for (const command of ["day", "differences", "report"]) {
        expect(await run(command, "pilot.yaml"), to).toBe(3);
        expect(err).toContain("is in a Git checkout");
      }
    }
    // Nor with the pilot file itself in one.
    await write("pilot.yaml", PILOT);
    await mkdir(join(root, ".git"));
    expect(await run("day", "pilot.yaml")).toBe(3);
    expect(err).toContain("the pilot file is in a Git checkout");
  });

  it("list the folders again, and name the files that no day was compared with", async () => {
    await write("ours/2030-10-15/b.edi", invoice("1.00").replace("INV-1", "INV-2"));
    await write("theirs/2030-10-15/2.edi", invoice("1.00").replace("INV-1", "INV-2"));
    await compareDay();
    const missing = async (...args: string[]) => {
      await run("report", "pilot.yaml", "--json", ...args);
      const { criteria } = JSON.parse(out) as { criteria: { missing: { text: string }[] }[] };
      return [criteria[0], criteria[3]].flatMap((one) =>
        (one?.missing ?? [])
          .map(({ text }) => text)
          .filter((text) => /no comparison|later/.test(text)),
      );
    };
    expect(await missing()).toEqual([]);

    // After the comparison, a file that came late, and one that changed; next to the folders of the
    // days, one of a time in the pilot; and two days that nobody compared, with a file each.
    await write("theirs/2030-10-15/late.edi", invoice("2.00"));
    await write("ours/2030-10-15/b.edi", invoice("3.00"));
    await write("theirs/top.edi", invoice("4.00"));
    await utimes(
      join(root, "theirs/top.edi"),
      new Date("2030-10-15T09:00Z"),
      new Date("2030-10-15T09:00Z"),
    );
    await write("theirs/2030-10-17/3.edi", invoice("5.00"));
    await write("theirs/2030-10-19/4.edi", invoice("6.00"));
    await write("theirs/2030-10-01/5.edi", invoice("7.00")); // before the pilot
    expect(await missing()).toEqual([
      "2 later days with files, not compared (2030-10-17, 2030-10-19)",
      "2030-10-15, invoices, ours: 1 file on one side that no comparison has (b.edi)",
      "2030-10-15, invoices, theirs: 2 files on one side that no comparison has (late.edi, top.edi)",
    ]);
    expect(await missing("--until", "2030-10-18")).toEqual([
      "2030-10-15, invoices, ours: 1 file on one side that no comparison has (b.edi)",
      "2030-10-15, invoices, theirs: 2 files on one side that no comparison has (late.edi, top.edi)",
      "2030-10-17, invoices, theirs: 1 file on one side that no comparison has (3.edi)",
    ]);
    // Put in the folder of its day, and the day compared again: nothing is left. What a fix replaced
    // is set aside, in a folder that is no day: said, and not compared.
    await rename(join(root, "theirs/top.edi"), join(root, "theirs/2030-10-15/top.edi"));
    await write("ours/replaced/a.edi", invoice("162.35"));
    await compareDay();
    expect(await missing("--until", "2030-10-16")).toEqual([]);
    expect(out).toContain(
      "invoices, ours, replaced/: 1 file in a folder that is no day, compared by nobody",
    );
  });

  it("count a file of the day that is next to its folder, in the summary of the day", async () => {
    await write("theirs/2030-10-15/1.edi", invoice("162.36"));
    expect(await compareDay()).toBe(0);
    await write("theirs/lost.edi", invoice("9.99"));
    await utimes(
      join(root, "theirs/lost.edi"),
      new Date("2030-10-15T09:00Z"),
      new Date("2030-10-15T09:00Z"),
    );
    expect(await compareDay()).toBe(1);
    expect(out).toContain("Result: **not confirmed**");
    expect(out).toContain("invoices (0 ours, 1 theirs)");
  });

  it("do not take a fault for fixed because its day was emptied, whoever explains it", async () => {
    await write(
      "pilot.yaml",
      PILOT.replace("theirs: theirs }", "theirs: theirs, mayBeEmpty: rare }"),
    );
    await compareDay();
    const before = await ids();
    expect(before.every(({ present }) => present)).toBe(true);
    await rm(join(root, "ours/2030-10-15/a.edi"));
    await rm(join(root, "theirs/2030-10-15/1.edi"));
    expect(await compareDay()).toBe(1);
    expect(out).toContain("Result: **different**");
    expect(await ids()).toEqual(before);
  });

  describe("of a message whose files were taken away since", () => {
    /** Another interchange, with the message of a document. */
    const another = (reference: string, document: string, amount: string) =>
      invoice(amount).replace("+INV-1+", `+${document}+`).replaceAll("R1'", `${reference}'`);
    const entry = async (agreedBy = "") => {
      const list = (await ids()).map(({ id }) => id).join(", ");
      await write(
        "differences.yaml",
        `- { ids: [${list}], category: libredi, reason: it is fixed, author: A. Example, agreedBy: ${agreedBy} }\n`,
      );
    };
    /** What is not settled, by what it lacks; the log has every difference so far. */
    const open = async (agreedBy?: string) => {
      await entry(agreedBy);
      await run("differences", "pilot.yaml", "--json");
      return (JSON.parse(out) as { why: string }[]).map(({ why }) => why);
    };
    const AWAY =
      "its message is no longer on both sides: put its files back, and its day compared again";

    beforeEach(async () => {
      await write("ours/2030-10-15/b.edi", another("R2", "INV-2", "10.00"));
      await write("theirs/2030-10-15/2.edi", another("R2", "INV-2", "10.00"));
    });

    it("stay, with a message of the day left on both sides", async () => {
      await compareDay();
      expect(await ids()).toHaveLength(2);
      await rm(join(root, "ours/2030-10-15/a.edi"));
      await rm(join(root, "theirs/2030-10-15/1.edi"));
      expect(await compareDay()).toBe(1);
      expect(out).toContain("Result: **different**");
      expect(out).toContain(
        "2 of them are of a message that is no longer on both sides, which shows nothing of them",
      );
      expect(await open("B. Example")).toEqual([AWAY, AWAY]);
      // Back, and right: they are gone.
      await write("ours/2030-10-15/a.edi", invoice("162.36"));
      await write("theirs/2030-10-15/1.edi", invoice("162.36"));
      expect(await compareDay()).toBe(0);
      expect(out).not.toContain("no longer on both sides");
      expect(await open()).toEqual([]);
    });

    it("stay when one of two messages with the same number is taken away", async () => {
      await write("ours/2030-10-15/c.edi", another("R3", "INV-1", "5.00"));
      await write("theirs/2030-10-15/3.edi", another("R3", "INV-1", "5.00"));
      await compareDay();
      await rm(join(root, "ours/2030-10-15/a.edi"));
      await rm(join(root, "theirs/2030-10-15/1.edi"));
      expect(await compareDay()).toBe(1);
      expect(await open()).toEqual([AWAY, AWAY]);
    });

    it("stay when the provider's message, which Libredi lacked, is taken away", async () => {
      await rm(join(root, "ours/2030-10-15/a.edi"));
      await compareDay();
      await rm(join(root, "theirs/2030-10-15/1.edi"));
      expect(await compareDay()).toBe(1);
      expect(await open("B. Example")).toEqual([AWAY]);
    });

    it("need someone else to agree, for a message that Libredi should not have written", async () => {
      await rm(join(root, "theirs/2030-10-15/1.edi"));
      await compareDay();
      await rm(join(root, "ours/2030-10-15/a.edi"));
      expect(await compareDay()).toBe(0);
      expect(await open()).toEqual(["nobody agreed"]);
      expect(await open("A. Example")).toEqual(["agreed by its own author"]);
      expect(await open("B. Example")).toEqual([]);
    });

    it("are gone when Libredi wrote it twice, and the second is taken away", async () => {
      await write("theirs/2030-10-15/1.edi", invoice("162.36"));
      await write("ours/2030-10-15/c.edi", another("R3", "INV-1", "162.36"));
      await compareDay();
      expect(await ids()).toHaveLength(1);
      await rm(join(root, "ours/2030-10-15/c.edi"));
      expect(await compareDay()).toBe(0);
      expect(await open()).toEqual([]);
    });

    it("are gone when a file that could not be read is there, and its message on both sides", async () => {
      await write("theirs/2030-10-15/1.edi", invoice("162.36"));
      await write("ours/2030-10-15/a.edi", "not an interchange");
      await compareDay();
      await write("ours/2030-10-15/a.edi", invoice("162.36"));
      expect(await compareDay()).toBe(0);
      expect(await open()).toEqual([]);
    });
  });

  it("do not take a file sent again on a day that nobody compared for the one of before", async () => {
    await compareDay();
    await write(
      "theirs/2030-10-19/1.edi",
      await readFile(join(root, "theirs/2030-10-15/1.edi"), "utf8"),
    );
    await run("report", "pilot.yaml");
    expect(out).toContain("1 later day with files, not compared (2030-10-19)");
    // One whose time changed since its comparison is the same file.
    await write("ours/2.edi", invoice("1.00"));
    const at = (path: string, time: string) =>
      utimes(join(root, path), new Date(time), new Date(time));
    await at("ours/2.edi", "2030-10-16T09:00Z");
    await run("day", "pilot.yaml", "--date", "2030-10-16");
    await at("ours/2.edi", "2030-10-18T09:00Z");
    await run("report", "pilot.yaml", "--until", "2030-10-18");
    expect(out).not.toContain("that no comparison has");
  });

  it("see a reference that Libredi gives again on another day, which no comparison of a day can", async () => {
    const numbered = (number: string, reference: string) =>
      invoice("1.00").replace("INV-1", number).replaceAll("R1", reference);
    for (const [day, ours, theirs] of [
      ["2030-10-15", "R1", "501"],
      ["2030-10-16", "R1", "502"],
    ] as const) {
      await rm(join(root, "ours", day), { recursive: true, force: true });
      await rm(join(root, "theirs", day), { recursive: true, force: true });
      await write(`ours/${day}/a.edi`, numbered(`INV-${day}`, ours));
      await write(`theirs/${day}/1.edi`, numbered(`INV-${day}`, theirs));
      expect(await run("day", "pilot.yaml", "--date", day)).toBe(0);
    }
    await run("report", "pilot.yaml");
    expect(out).toContain(
      "1 interchange of Libredi with the reference of an earlier one to the same recipient, who would drop it as a duplicate (R1: 2030-10-15, then 2030-10-16)",
    );
  });

  it("know the differences of the days after the last one that was chosen", async () => {
    await compareDay();
    const entries = (await ids()).map(
      ({ id }) =>
        `- { ids: [${id}], category: provider, reason: it rounds, author: A. Example, agreedBy: B. Example }\n`,
    );
    await write("differences.yaml", entries.join(""));
    await write("pilot.yaml", PILOT.replace("start: 2030-10-15", "start: 2030-10-14"));
    await run("report", "pilot.yaml", "--until", "2030-10-14");
    expect(out).not.toContain("that no day of the pilot has");
    // And says that the day after it was compared, and differs: in what may leave too.
    expect(out).toContain("1 later day compared, and not clean (2030-10-15)");
    await run("report", "pilot.yaml", "--until", "2030-10-14", "--outside");
    expect(out).toContain("- 1 later day compared, and not clean\n");
  });

  it("do not take a day that is not over for a clean one", async () => {
    await write("theirs/2030-10-15/1.edi", invoice("162.36"));
    now = new Date("2030-10-15T16:00:00Z");
    expect(await compareDay()).toBe(1);
    expect(out).toContain("Result: **not confirmed**");
    expect(out).toContain("**The day is not over**");
    now = new Date("2030-10-15T22:05:00Z"); // the day after, in Paris
    await write("pilot.yaml", `timeZone: Europe/Paris\n${PILOT}`);
    expect(await compareDay()).toBe(0);
  });

  it("start the clean days again when a flow joins the pilot file", async () => {
    for (const day of ["2030-10-15", "2030-10-16"]) {
      await write(`ours/${day}/a.edi`, invoice("162.36"));
      await write(`theirs/${day}/1.edi`, invoice("162.36"));
    }
    expect(await compareDay()).toBe(0);
    await mkdir(join(root, "more"));
    await write(
      "pilot.yaml",
      `${PILOT}  - { name: more, partner: retail, edifact: [DESADV], ours: ours, theirs: more, mayBeEmpty: rare }\n`,
    );
    await run("day", "pilot.yaml", "--date", "2030-10-16");
    expect(out).toContain("Working days in a row without a difference: 1 (");
    expect(out).toContain("2030-10-15: compared without more: compare it again.");
  });

  it("refuse two flows that read the same messages: each would count twice", async () => {
    const second = (types: string, folders = "ours: ours, theirs: theirs") =>
      `${PILOT}  - { name: again, partner: retail, edifact: [${types}], ${folders} }\n`;
    await write("pilot.yaml", second("CONTRL, INVOIC"));
    expect(await run("day", "pilot.yaml")).toBe(3);
    expect(err).toContain("flows[0] and flows[1] read the same folder ours for INVOIC");
    await write("pilot.yaml", second("INVOIC", "ours: other, theirs: theirs"));
    expect(await run("day", "pilot.yaml")).toBe(3);
    expect(err).toContain("read the same folder theirs for INVOIC");
    await write("pilot.yaml", second("CONTRL"));
    expect(await run("differences", "pilot.yaml")).toBe(0);
  });

  it("name a place of the pilot file, and never a partner, when a name is wrong", async () => {
    const partner =
      "{ name: retail, exchanges: [INVOIC], noAcknowledgements: it reads none, inbound: inbound }";
    const flow = PILOT.slice(PILOT.indexOf("flows:\n") + "flows:\n".length);
    for (const [content, message] of [
      [PILOT.replace(partner, `${partner}, ${partner}`), "criteria.partners[1].name is taken"],
      [`${PILOT}${flow}`, "flows[1].name is taken by flows[0]"],
      [PILOT.replace("partner: retail", "partner: retale"), "flows[0].partner is not one of"],
    ] as const) {
      expect(content).not.toBe(PILOT);
      await write("pilot.yaml", content);
      expect(await run("day", "pilot.yaml")).toBe(3);
      expect(err).toContain(message);
      expect(err).not.toMatch(/retail|retale|invoices/);
    }
  });

  it("say nothing of what a file holds when it cannot be read", async () => {
    await compareDay();
    const broken = {
      "differences.yaml": "- { reason: SAMPLE SECRET: x }}",
      "pilot.yaml": `${PILOT}  SAMPLE SECRET`,
    };
    for (const [path, content] of Object.entries(broken)) {
      await write(path, content);
      expect(await run("report", "pilot.yaml")).toBe(3);
      expect(err).toMatch(/not valid YAML, line \d+ \([A-Z_]+\)/);
      expect(err).not.toContain("SECRET");
      await write(path, path === "pilot.yaml" ? PILOT : "");
    }
    for (const name of ["differences.json", "summary.json"]) {
      await write(`reports/2030-10-15/${name}`, '[{"text":"SAMPLE SECRET"');
      expect(await run("report", "pilot.yaml")).toBe(4);
      expect(err).toContain(name);
      expect(err).not.toContain("SECRET");
      await rm(join(root, "reports"), { recursive: true });
      await compareDay();
    }
  });

  it("keep the same difference of two days apart", async () => {
    await compareDay();
    const first = (await ids()).map(({ id }) => id);
    for (const side of ["ours/2030-10-15/a.edi", "theirs/2030-10-15/1.edi"]) {
      const text = await readFile(join(root, side), "utf8");
      await write(side.replace("10-15", "10-16"), text);
    }
    await run("day", "pilot.yaml", "--date", "2030-10-16");
    const second = JSON.parse(
      await readFile(join(root, "reports/2030-10-16/differences.json"), "utf8"),
    ) as DayDifference[];
    expect(second).toHaveLength(2);
    for (const { id } of second) expect(first).not.toContain(id);
  });

  it("say that the pilot may end, once four weeks are compared and alike", async () => {
    const start = "2030-10-07";
    await write("pilot.yaml", PILOT.replace("start: 2030-10-15", `start: ${start}`));
    await rm(join(root, "ours"), { recursive: true });
    await rm(join(root, "theirs"), { recursive: true });
    for (let i = 0; i < 28; i++) {
      const date = addDays(start, i);
      for (const side of ["ours", "theirs"])
        await mkdir(join(root, side, date), { recursive: true });
      const numbers = Array.from(
        { length: isWorkingDay(date) ? 25 : 0 },
        (_, n) => `INV-${i}-${n}`,
      );
      for (const number of numbers) {
        const text = invoice("162.36").replace("INV-1", number).replaceAll("R1", number);
        await write(`ours/${date}/${number}.edi`, text);
        await write(
          `theirs/${date}/${number}.edi`,
          text.replaceAll(`+${number}'`, `+7${number.slice(4)}'`),
        );
      }
      expect(await run("day", "pilot.yaml", "--date", date), out).toBe(0);
    }
    expect(await run("report", "pilot.yaml")).toBe(0);
    expect(out).toContain("Every criterion is **met**: the switch can be decided.");
    expect(await run("report", "pilot.yaml", "--outside")).toBe(0);
    expect(out).toContain("INVOIC: 500");
  }, 30_000);

  it("refuse a command line they do not know", async () => {
    expect(await run()).toBe(2);
    expect(await run("night", "pilot.yaml")).toBe(2);
    expect(await run("report")).toBe(2);
    expect(await run("report", "pilot.yaml", "--until", "tomorrow")).toBe(2);
    expect(await run("differences", "pilot.yaml", "--date", "2030-10-15")).toBe(2);
    expect(await run("report", "pilot.yaml", "--outside", "--json")).toBe(2);
    for (const command of ["day", "differences", "report"]) {
      expect(await run(command, "--help")).toBe(0);
      expect(out).toContain(`Usage: libredi pilot ${command} <pilot.yaml>`);
      for (const line of out.split("\n")) expect(line.length).toBeLessThanOrEqual(100);
    }
  });
});
