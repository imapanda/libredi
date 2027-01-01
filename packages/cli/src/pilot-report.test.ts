import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pilotCommand } from "./pilot.ts";
import type { DaySummary, FlowSummary } from "./pilot-day.ts";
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
        { name: "retail", exchanges: ["ORDERS", "INVOIC"] },
        { name: "wholesale", exchanges: ["ORDERS"], noAcknowledgements: "it reads none" },
      ],
      inbound: ["/inbound/retail"],
    },
    days,
    log: new Map(),
    inbound: [{ folder: "/inbound/retail", waiting: 0, refused: 0 }],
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
          summary: summary(date, [flow("orders", "ORDERS", 0)]),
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
            summary: summary(date, [flow("orders", "ORDERS", 0)]),
          }),
        );
        r.log = new Map([["d-1", entry({ category: "libredi" })]]);
      },
      "(the one before: 2030-10-25, a day when Libredi was wrong)",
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
        r.inbound = [{ folder: "/inbound/retail", waiting: 1, refused: 0 }];
      },
      "/inbound/retail: 1 file of a partner not taken in by Libredi",
    ],
    [
      "a copy that Libredi set aside",
      6,
      (r) => {
        r.inbound = [{ folder: "/inbound/retail", waiting: 0, refused: 2 }];
      },
      "/inbound/retail: 2 files of a partner that Libredi set aside, in error/",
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
          ...summary(date, [flow("orders", "ORDERS", 1, { result: "failed" })]),
          result: "failed",
        },
      }));
      const report = evaluate(recorded);
      expect(report.criteria.filter(({ met }) => !met).map(({ number }) => number)).toEqual([1, 4]);
      expect(report.criteria[0]?.missing[0]?.text).toContain(`1 day not compared (${date})`);
      expect(report.criteria[3]?.missing[0]?.text).toBe(`${date}, orders: not compared`);
    },
  );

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
    recorded.inbound = [{ folder: "/inbound/retail", waiting: 1, refused: 1 }];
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
  const run = (...args: string[]) => {
    out = "";
    err = "";
    return pilotCommand(args, {
      env: {},
      cwd: root,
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
  partners: [{ name: retail, exchanges: [INVOIC], noAcknowledgements: it reads none }]
  inbound: [inbound]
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
    ["pilot.yaml", PILOT.replace("[inbound]", "[nowhere]"), "criteria.inbound cannot be read"],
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
      ["inbound: [inbound]", "inbound: [link]"],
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
    const partner = "{ name: retail, exchanges: [INVOIC], noAcknowledgements: it reads none }";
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
        const text = invoice("162.36").replace("INV-1", number);
        await write(`ours/${date}/${number}.edi`, text);
        await write(`theirs/${date}/${number}.edi`, text.replaceAll("R1", "77001"));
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
