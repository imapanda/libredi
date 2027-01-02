import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DaySummary } from "./pilot-day.ts";
import { addDays, isWorkingDay, weekdayOf } from "./pilot-days.ts";
import { type DayDifference, differencesOf } from "./pilot-differences.ts";
import type { Criteria, Pilot } from "./pilot-file.ts";
import { CATEGORIES, type Category, type LogEntry, missingOf } from "./pilot-log.ts";

/*
 * `libredi pilot report`: whether the shadow pilot may end. It computes each criterion of
 * docs/pilot-exit-criteria.md from what the days recorded (their summaries, the differences kept,
 * the log of differences), and says whether it is met, why not, and which files show it. What
 * cannot be established is not met: nothing is taken for granted.
 */

/** The figures decided on 2026-12-04 (docs/pilot-exit-criteria.md, "Decisions"). */
export const REQUIRED = {
  days: 28,
  messages: 500,
  messagesOfType: 50,
  /** A partner with fewer messages is listed by name. */
  messagesOfPartner: 10,
  cleanWorkingDays: 10,
} as const;

const ACKNOWLEDGEMENTS: ReadonlySet<string> = new Set(["CONTRL", "APERAK"]);

/** A day of the pilot, as it was recorded. */
export interface RecordedDay {
  readonly date: string;
  /** None: the day was not compared. */
  readonly summary?: DaySummary;
  readonly differences: readonly DayDifference[];
}

/** What is left in a folder that the copies of the partners' files come into. */
export interface Inbound {
  readonly folder: string;
  /** Files that Libredi has not taken in. */
  readonly waiting: number;
  /** Files that it set aside, in `error/`. */
  readonly refused: number;
}

/** Everything the criteria are computed from. */
export interface Recorded {
  readonly pilot: Pilot;
  readonly criteria: Criteria;
  /** Every day from the first one of the pilot, in order. */
  readonly days: readonly RecordedDay[];
  readonly log: ReadonlyMap<string, LogEntry>;
  readonly inbound: readonly Inbound[];
}

/** A line of the report. */
export interface Statement {
  readonly text: string;
  /**
   * The same for outside the private environment: counts and types of messages, and no name, date,
   * document, file or value. Always written on purpose, never `text` by default.
   */
  readonly outside: string;
}

export interface CriterionResult {
  readonly number: number;
  readonly name: string;
  readonly met: boolean;
  /** What was found, and why it is not met. */
  readonly facts: readonly Statement[];
  readonly missing: readonly Statement[];
  /** The files that show it, in the reports folder. */
  readonly evidence: readonly string[];
}

export interface PilotReport {
  readonly start: string;
  readonly until: string;
  readonly met: boolean;
  readonly criteria: readonly CriterionResult[];
  /** The rules of the pilot file, each with its reason. */
  readonly rules: readonly {
    readonly flow: string;
    readonly rule: string;
    readonly reason: string;
  }[];
  /** How often each rule took two values as equal, over the whole pilot. */
  readonly absorbed: Readonly<Record<string, number>>;
  readonly categories: Readonly<Record<Category, number>>;
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** A list for a person: the first ones, and how many more. */
function some(items: readonly string[], limit = 10): string {
  const more = items.length - limit;
  return `${items.slice(0, limit).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** A criterion while it is computed: met while nothing is missing. */
class Criterion {
  readonly facts: Statement[] = [];
  readonly missing: Statement[] = [];
  readonly evidence = new Set<string>();

  found(text: string, outside: string): void {
    this.facts.push({ text, outside });
  }
  lacks(text: string, outside: string): void {
    this.missing.push({ text, outside });
  }
  /** What names nothing is the same everywhere. */
  foundCount(text: string): void {
    this.found(text, text);
  }
  lacksCount(text: string): void {
    this.lacks(text, text);
  }
  result(number: number, name: string): CriterionResult {
    const { facts, missing, evidence } = this;
    return { number, name, met: missing.length === 0, facts, missing, evidence: [...evidence] };
  }
}

const hasFiles = ({ summary }: RecordedDay) => summary !== undefined && summary.files > 0;

/** 1: at least four weeks in a row, with a month end and the busiest weekday. */
function duration({ days, criteria }: Recorded): CriterionResult {
  const criterion = new Criterion();
  const [first, last] = [days[0], days.at(-1)];
  if (first === undefined || last === undefined) {
    criterion.lacksCount("no day was compared");
    return criterion.result(1, "Duration");
  }
  const length = plural(days.length, "day");
  criterion.found(`from ${first.date} to ${last.date}, ${length}`, length);
  for (const day of [first, last]) criterion.evidence.add(`${day.date}/summary.json`);
  if (days.length < REQUIRED.days) {
    criterion.lacksCount(`${length}, of the ${REQUIRED.days} required`);
  }
  // A day that nobody works may have no summary; one whose comparison failed is a hole anyway.
  const holes = days.filter(({ date, summary }) =>
    summary === undefined ? isWorkingDay(date) : summary.result === "failed",
  );
  if (holes.length > 0) {
    const what = `not in a row: ${plural(holes.length, "day")} not compared`;
    criterion.lacks(`${what} (${some(holes.map(({ date }) => date))})`, what);
  }
  // A month that ends within the pilot, with files on its last working day.
  const monthEnds = days.filter(({ date }, i) => {
    if (!addDays(date, 1).endsWith("-01")) return false;
    const lastWorked = days.slice(0, i + 1).findLast((day) => isWorkingDay(day.date));
    return lastWorked?.date.slice(0, 7) === date.slice(0, 7) && hasFiles(lastWorked);
  });
  if (monthEnds.length === 0) criterion.lacksCount("no month end with files");
  for (const { date } of monthEnds) {
    criterion.found(`the month end of ${date.slice(0, 7)}`, "a month end");
  }
  const weekday = criteria.busiestWeekday;
  const busiest = days.filter((day) => weekdayOf(day.date) === weekday && hasFiles(day));
  const what = "the busiest weekday";
  if (busiest.length === 0) criterion.lacks(`no ${weekday} with files, ${what}`, `not ${what}`);
  else criterion.found(`${plural(busiest.length, weekday)} with files, ${what}`, what);
  return criterion.result(1, "Duration");
}

type Counts = Map<string, { both: number; oneSide: number }>;

/** The messages compared, by partner and type; and those of flows no longer in the pilot file. */
function volumes({ pilot, days }: Recorded): { byPartner: Map<string, Counts>; dropped: number } {
  const partnerOf = new Map(pilot.flows.map((flow) => [flow.name, flow.partner ?? ""]));
  const byPartner = new Map<string, Counts>();
  let dropped = 0;
  for (const { name, types = {} } of days.flatMap(({ summary }) => summary?.flows ?? [])) {
    const partner = partnerOf.get(name);
    // A flow that is no longer in the pilot file: what it compared proves nothing of today's.
    if (partner === undefined) {
      for (const { both } of Object.values(types)) dropped += both;
      continue;
    }
    const counts: Counts = byPartner.get(partner) ?? new Map();
    byPartner.set(partner, counts);
    for (const [type, { both, oneSide }] of Object.entries(types)) {
      const sum = counts.get(type) ?? { both: 0, oneSide: 0 };
      counts.set(type, { both: sum.both + both, oneSide: sum.oneSide + oneSide });
    }
  }
  return { byPartner, dropped };
}

const everyDayWithFiles = (days: readonly RecordedDay[], criterion: Criterion) => {
  for (const day of days) if (hasFiles(day)) criterion.evidence.add(`${day.date}/summary.json`);
};

/** 2: enough messages, in all and of each type in scope. */
function volume(recorded: Recorded): CriterionResult {
  const criterion = new Criterion();
  everyDayWithFiles(recorded.days, criterion);
  const { byPartner, dropped } = volumes(recorded);
  const all = [...byPartner.values()];
  const counts = recorded.criteria.types.map((type) => {
    const of = all.map((partner) => partner.get(type) ?? { both: 0, oneSide: 0 });
    const sum = (side: "both" | "oneSide") => of.reduce((total, count) => total + count[side], 0);
    return { type, both: sum("both"), oneSide: sum("oneSide") };
  });
  const total = counts.reduce((sum, { both }) => sum + both, 0);
  criterion.foundCount(`${plural(total, "message")} that both sides have, of the types in scope`);
  if (dropped > 0) {
    const what = "of flows that are no longer in the pilot file, not counted";
    criterion.foundCount(`${plural(dropped, "message")} ${what}`);
  }
  if (total < REQUIRED.messages) {
    criterion.lacksCount(`${plural(total, "message")}, of the ${REQUIRED.messages} required`);
  }
  for (const { type, both, oneSide } of counts) {
    if (both === 0) criterion.lacksCount(`${type}: none, and it is in scope`);
    else if (both >= REQUIRED.messagesOfType) criterion.foundCount(`${type}: ${both}`);
    else if (oneSide === 0) criterion.foundCount(`${type}: ${both}, all that there were`);
    else {
      criterion.lacksCount(
        `${type}: ${both}, fewer than ${REQUIRED.messagesOfType} and not all of them: ${oneSide} more on one side only`,
      );
    }
  }
  return criterion.result(2, "Volume");
}

/** 3: every partner, with every type it exchanges. */
function partners(recorded: Recorded): CriterionResult {
  const criterion = new Criterion();
  everyDayWithFiles(recorded.days, criterion);
  const { byPartner } = volumes(recorded);
  const all = recorded.criteria.partners;
  criterion.foundCount(plural(all.length, "partner"));
  const few: string[] = [];
  for (const { name, exchanges } of all) {
    const counts = byPartner.get(name);
    const none = exchanges.filter((type) => (counts?.get(type)?.both ?? 0) === 0);
    if (none.length > 0) {
      const what = `no message of a type it exchanges (${none.join(", ")})`;
      criterion.lacks(`${name}: ${what}`, `a partner: ${what}`);
    }
    const total = [...(counts?.values() ?? [])].reduce((sum, { both }) => sum + both, 0);
    if (total < REQUIRED.messagesOfPartner) few.push(`${name} (${total})`);
  }
  if (few.length > 0) {
    const what = `with fewer than ${REQUIRED.messagesOfPartner} messages`;
    criterion.found(`${what}: ${few.join(", ")}`, `${plural(few.length, "partner")} ${what}`);
  }
  return criterion.result(3, "Partners");
}

/** 4: nothing that one side only has, and nothing left aside without a reason. */
function sameFiles({ days }: Recorded): CriterionResult {
  const criterion = new Criterion();
  let compared = 0;
  for (const { date, summary } of days) {
    for (const flow of summary?.flows ?? []) {
      const count = (key: string) => flow.summary?.[key] ?? 0;
      compared += count("identical") + count("different");
      const others = Object.values(flow.uncompared ?? {}).reduce((sum, n) => sum + n, 0);
      const skipped = flow.skipped.ours + flow.skipped.theirs;
      const unexplained = flow.result === "empty" && flow.emptyBecause === undefined;
      const problems = [
        ...(flow.result === "failed" ? ["not compared"] : []),
        ...(count("onlyOurs") === 0 ? [] : [`${count("onlyOurs")} only in ours`]),
        ...(count("onlyTheirs") === 0 ? [] : [`${count("onlyTheirs")} only in theirs`]),
        ...(skipped === 0 ? [] : [`${skipped} that could not be compared`]),
        ...(others === 0 ? [] : [`${plural(others, "message")} of a type that no flow compares`]),
        ...(unexplained ? ["nothing to compare, and nobody said why"] : []),
      ].join(", ");
      if (problems === "") continue;
      criterion.lacks(`${date}, ${flow.name}: ${problems}`, problems);
      criterion.evidence.add(`${date}/${flow.name}.json`);
    }
  }
  const both = plural(compared, "file or message", "files and messages");
  criterion.foundCount(`${both} that both sides have`);
  if (compared === 0) criterion.lacksCount("nothing was compared");
  if (criterion.evidence.size === 0) everyDayWithFiles(days, criterion);
  return criterion.result(4, "Same files");
}

/** A difference that the log does not settle, and why. */
export interface Unsettled {
  readonly date: string;
  readonly difference: DayDifference;
  readonly why: string;
}

export function unsettled(
  days: readonly RecordedDay[],
  log: ReadonlyMap<string, LogEntry>,
  alone: string | undefined,
): Unsettled[] {
  return days.flatMap(({ date, differences }) =>
    differences.flatMap((difference) => {
      const why = missingOf(log.get(difference.id), difference.present, alone);
      return why === "" ? [] : [{ date, difference, why }];
    }),
  );
}

/** How many there are, by why. */
function reasons(items: readonly Unsettled[]): string {
  const counts = new Map<string, number>();
  for (const { why } of items) counts.set(why, (counts.get(why) ?? 0) + 1);
  return [...counts].map(([why, count]) => `${count} ${why}`).join(", ");
}

/**
 * Whether the differences kept of a day are those its summary counted. They are not when
 * `differences.json` was lost or edited: then nobody knows what was found that day, and it has to be
 * compared again.
 */
function isWhole({ summary, differences }: RecordedDay): boolean {
  if (summary === undefined) return differences.length === 0;
  const present = differences.filter((difference) => difference.present);
  const counted = summary.differences;
  if (counted.present !== present.length) return false;
  if (counted.present + counted.gone !== differences.length) return false;
  return summary.flows.every(({ name, summary: counts }) => {
    const found = ["different", "onlyOurs", "onlyTheirs", "unreadable"].some(
      (key) => (counts?.[key] ?? 0) > 0,
    );
    return !found || present.some(({ flow }) => flow === name);
  });
}

/** The working days in a row that are clean at the end, and the one before them. */
function cleanAtTheEnd({ days, log }: Recorded): { clean: number; before?: string } {
  let clean = 0;
  for (const { date, summary, differences } of days.toReversed()) {
    if (!isWorkingDay(date)) continue;
    // What was Libredi's fault starts the count again, even fixed since.
    if (differences.some(({ id }) => log.get(id)?.category === "libredi")) {
      return { clean, before: `${date}, a day when Libredi was wrong` };
    }
    const present = differences.some((difference) => difference.present);
    if (summary?.result === "empty" && !present) continue;
    if (summary?.result !== "identical" || present) {
      return { clean, before: `${date}, ${summary?.result ?? "not compared"}` };
    }
    clean++;
  }
  return { clean };
}

/** 5: every difference fixed or explained, and the last ten working days clean. */
function differences(recorded: Recorded): CriterionResult {
  const { days, log, criteria } = recorded;
  const criterion = new Criterion();
  const all = days.flatMap((day) => day.differences);
  const open = unsettled(days, log, criteria.alone);
  const settled = all.length - open.length;
  criterion.foundCount(
    `${plural(all.length, "difference")} reported, ${settled} of them fixed or explained and agreed`,
  );
  if (open.length > 0) {
    criterion.lacksCount(`${plural(open.length, "difference")} not settled: ${reasons(open)}`);
  }
  const torn = days.filter((day) => !isWhole(day)).map(({ date }) => date);
  if (torn.length > 0) {
    const what = `${plural(torn.length, "day")} to compare again: differences.json is not what the summary counted`;
    criterion.lacks(`${what} (${some(torn)})`, what);
    for (const date of torn) criterion.evidence.add(`${date}/summary.json`);
  }
  const known = new Set(all.map(({ id }) => id));
  const strangers = [...log.keys()].filter((id) => !known.has(id));
  if (strangers.length > 0) {
    const what = `the log explains ${plural(strangers.length, "difference")} that no day of the pilot has`;
    criterion.lacks(`${what}: ${some(strangers)}`, what);
  }
  const { clean, before } = cleanAtTheEnd(recorded);
  const inARow = `${plural(clean, "working day")} in a row without a difference at the end`;
  if (clean >= REQUIRED.cleanWorkingDays) criterion.foundCount(inARow);
  else {
    const what = `${inARow}, of the ${REQUIRED.cleanWorkingDays} required`;
    criterion.lacks(before === undefined ? what : `${what} (the one before: ${before})`, what);
  }
  for (const day of days) {
    if (day.differences.length > 0) criterion.evidence.add(`${day.date}/differences.json`);
  }
  return criterion.result(5, "Zero unexplained differences");
}

/** 6: every message received, and every acknowledgement as the one sent. */
function nothingLost(recorded: Recorded): CriterionResult {
  const { pilot, criteria, days, log, inbound } = recorded;
  const criterion = new Criterion();
  const { byPartner } = volumes(recorded);
  for (const { name, noAcknowledgements } of criteria.partners) {
    if (noAcknowledgements !== undefined) {
      const what = "no acknowledgement to compare";
      criterion.found(`${name}: ${what}, ${noAcknowledgements}`, `a partner: ${what}`);
      continue;
    }
    const count = [...(byPartner.get(name) ?? [])]
      .filter(([type]) => ACKNOWLEDGEMENTS.has(type))
      .reduce((sum, [, { both }]) => sum + both, 0);
    const what = count === 0 ? "no acknowledgement was compared" : plural(count, "acknowledgement");
    if (count === 0) criterion.lacks(`${name}: ${what}`, `a partner: ${what}`);
    else criterion.found(`${name}: ${what}`, `a partner: ${what}`);
  }
  const open = unsettled(days, log, criteria.alone).filter(({ difference }) =>
    ACKNOWLEDGEMENTS.has(difference.type ?? ""),
  );
  if (open.length > 0) {
    criterion.lacksCount(
      `${plural(open.length, "difference")} in the acknowledgements not settled: ${reasons(open)}`,
    );
  }
  for (const { folder, waiting, refused } of inbound) {
    for (const [count, what] of [
      [waiting, "not taken in by Libredi"],
      [refused, "that Libredi set aside, in error/"],
    ] as const) {
      if (count === 0) continue;
      const files = `${plural(count, "file")} of a partner ${what}`;
      criterion.lacks(`${folder}: ${files}`, files);
    }
  }
  if (inbound.every(({ waiting, refused }) => waiting + refused === 0)) {
    criterion.foundCount(`every copy taken in, of ${plural(inbound.length, "folder")}`);
  }
  const acknowledged = pilot.flows.filter(
    ({ files }) => "edifact" in files && files.edifact.some((type) => ACKNOWLEDGEMENTS.has(type)),
  );
  for (const { date, summary } of days) {
    for (const { name } of acknowledged) {
      const flow = summary?.flows.find((other) => other.name === name);
      if (flow !== undefined && flow.result !== "empty") {
        criterion.evidence.add(`${date}/${name}.json`);
      }
    }
  }
  return criterion.result(6, "Nothing lost");
}

/** Computes every criterion from what was recorded. */
export function evaluate(recorded: Recorded): PilotReport {
  const { pilot, days, log, criteria } = recorded;
  const results = [duration, volume, partners, sameFiles, differences, nothingLost].map(
    (criterion) => criterion(recorded),
  );
  const absorbed: Record<string, number> = {};
  for (const flow of days.flatMap(({ summary }) => summary?.flows ?? [])) {
    for (const [rule, count] of Object.entries(flow.absorbed ?? {})) {
      absorbed[rule] = (absorbed[rule] ?? 0) + count;
    }
  }
  const categories: Record<Category, number> = {
    libredi: 0,
    provider: 0,
    convention: 0,
    timing: 0,
    open: 0,
  };
  for (const { id } of days.flatMap((day) => day.differences)) {
    categories[log.get(id)?.category ?? "open"]++;
  }
  return {
    start: days[0]?.date ?? criteria.start,
    until: days.at(-1)?.date ?? criteria.start,
    met: results.every(({ met }) => met),
    criteria: results,
    rules: pilot.flows.flatMap((flow) =>
      flow.rules.map(({ rule, reason }) => ({ flow: flow.name, rule, reason })),
    ),
    absorbed,
    categories,
  };
}

/** The days that have reports, in order. */
export async function daysWithReports(reports: string): Promise<string[]> {
  const names = await readdir(reports).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return names.filter((name) => /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(name)).sort();
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const areCounts = (value: unknown, ...keys: string[]) =>
  isObject(value) &&
  keys.every((key) => key in value) &&
  Object.values(value).every((count) => typeof count === "number" && count >= 0);

const isFlowSummary = (flow: unknown) =>
  isObject(flow) &&
  typeof flow["name"] === "string" &&
  typeof flow["result"] === "string" &&
  areCounts(flow["skipped"], "ours", "theirs") &&
  (flow["uncompared"] === undefined || areCounts(flow["uncompared"])) &&
  (flow["absorbed"] === undefined || areCounts(flow["absorbed"])) &&
  (flow["result"] === "failed" ||
    (areCounts(flow["summary"], "identical", "different", "onlyOurs", "onlyTheirs", "unreadable") &&
      isObject(flow["types"]) &&
      Object.values(flow["types"]).every((type) => areCounts(type, "both", "oneSide"))));

/** The summary of a day, when a text is one, with all that the criteria are computed from. */
function summaryOf(text: string): DaySummary | undefined {
  let summary: unknown;
  try {
    summary = JSON.parse(text);
  } catch {
    return undefined;
  }
  const whole =
    isObject(summary) &&
    typeof summary["result"] === "string" &&
    typeof summary["files"] === "number" &&
    areCounts(summary["differences"], "present", "gone") &&
    Array.isArray(summary["flows"]) &&
    summary["flows"].every(isFlowSummary);
  return whole ? (summary as unknown as DaySummary) : undefined;
}

/** What was recorded of a day. Throws on a file that cannot be read: it is evidence. */
export async function recordedDay(reports: string, date: string): Promise<RecordedDay> {
  const differences = await differencesOf(reports, date);
  let text: string;
  try {
    text = await readFile(join(reports, date, "summary.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { date, differences };
  }
  const summary = summaryOf(text);
  if (summary === undefined) {
    throw new Error(
      `${date}/summary.json is not what this version of libredi pilot day writes: compare the day again`,
    );
  }
  return { date, summary, differences };
}

/** Every day from `start` to `until`, or to the last one that has a report. */
export async function recordedDays(
  reports: string,
  start: string,
  until?: string,
): Promise<RecordedDay[]> {
  const last = until ?? (await daysWithReports(reports)).at(-1) ?? "";
  const days: RecordedDay[] = [];
  for (let date = start; date <= last; date = addDays(date, 1)) {
    days.push(await recordedDay(reports, date));
  }
  return days;
}

/** What is left in the folders that the copies of the partners' files come into. */
export async function inboundOf(folders: readonly string[]): Promise<Inbound[]> {
  // Everything but the folders of the connectors: a hidden file, or another folder, is no copy
  // that was taken in either.
  const count = async (folder: string) =>
    (await readdir(folder)).filter((name) => name !== "done" && name !== "error").length;
  return Promise.all(
    folders.map(async (folder) => ({
      folder,
      waiting: await count(folder),
      // Made by the connectors when they first set a file aside.
      refused: await count(join(folder, "error")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return 0;
        throw error;
      }),
    })),
  );
}

/** The same line several times, without the names that told them apart: once, with how many. */
function counted(lines: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return [...counts].map(([line, count]) => (count === 1 ? line : `${line} (${count} times)`));
}

/**
 * The report as Markdown, for the private environment; or `outside`, for an issue: the criteria and
 * the counts, without a name, a date of a difference, a rule's reason or a file.
 */
export function reportText(report: PilotReport, outside = false): string {
  const show = (statements: readonly Statement[]) => {
    const lines = statements.map((line) => (outside ? line.outside : line.text));
    return outside ? counted(lines) : lines;
  };
  const notMet = report.criteria.filter(({ met }) => !met);
  const lines = [
    outside ? "# Shadow pilot" : `# Shadow pilot, ${report.start} to ${report.until}`,
    "",
    report.met
      ? "Every criterion is **met**: the switch can be decided."
      : `**Not met**: ${notMet.map(({ number, name }) => `${number}. ${name}`).join("; ")}.`,
    "",
    "| # | Criterion | Met | Found |",
    "| --- | --- | --- | --- |",
    ...report.criteria.map(
      ({ number, name, met, facts }) =>
        `| ${number} | ${name} | ${met ? "yes" : "**no**"} | ${show(facts).join("; ")} |`,
    ),
  ];
  for (const { number, name, missing } of notMet) {
    lines.push("", `## ${number}. ${name}: not met`, "", ...show(missing).map((l) => `- ${l}`));
  }
  lines.push("", "## Differences by category", "");
  for (const [category, text] of Object.entries(CATEGORIES)) {
    lines.push(`- ${category}: ${report.categories[category as Category]} (${text})`);
  }
  const { rules } = report;
  lines.push("", "## Rules", "");
  if (outside || rules.length === 0) {
    lines.push(`${plural(rules.length, "rule")} in the pilot file, each with its reason.`);
  } else {
    lines.push(...rules.map(({ flow, rule, reason }) => `- ${flow}: ${rule}, because ${reason}`));
  }
  const absorbed = Object.entries(report.absorbed)
    .filter(([rule]) => !outside || !rule.startsWith("ignore "))
    .map(([rule, count]) => `${rule} ${count}`);
  if (absorbed.length > 0) {
    lines.push("", `Values that the rules took as equal: ${absorbed.join(", ")}.`);
  }
  if (!outside) {
    lines.push("", "## Evidence", "", "In the reports folder:", "");
    for (const { number, name, evidence } of report.criteria) {
      lines.push(`- ${number}. ${name}: ${evidence.length === 0 ? "none" : some(evidence, 8)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
