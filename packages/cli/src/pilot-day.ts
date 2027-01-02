import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { compare, type ErpReport } from "./compare.ts";
import { compareEdifact, type EdifactReport } from "./compare-edifact.ts";
import { type CliContext, EXIT } from "./context.ts";
import { loadFlow } from "./flow.ts";
import { dayOf, isWorkingDay, previous } from "./pilot-days.ts";
import {
  edifactFindings,
  erpFindings,
  type Findings,
  keepDifferences,
} from "./pilot-differences.ts";
import type { Pilot, PilotFlow } from "./pilot-file.ts";
import { reason } from "./plain.ts";
import { writeWhole } from "./write-whole.ts";

/*
 * One day of the shadow pilot: for each flow, the files of both sides gathered in the reports
 * folder of the day, compared with `libredi compare` or `libredi compare-edifact` and the rules of
 * the flow, then the day summed up. What the summaries hold is counts and rules, never a value.
 */

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * Copies the files of a day into `target`: those of `<folder>/<day>/` when it exists, else the
 * files of `folder` last modified that day. Returns how many, and how many entries of the day
 * were not copied, to be said: in the folder of the day, a subfolder, a hidden entry or a link to
 * what is not a file, and the files of that day that are next to it; at the top of the folder, a
 * hidden file of that day (subfolders there are the folders of the days).
 */
async function gather(
  folder: string,
  day: string,
  timeZone: string,
  target: string,
): Promise<{ count: number; skipped: number }> {
  await mkdir(target, { recursive: true });
  const ofDay = join(folder, day);
  // Only a folder that is not there is no folder of the day: any other error is said.
  const dated = await stat(ofDay).then(
    (found) => found.isDirectory(),
    (error: unknown) => {
      if (isMissing(error)) return false;
      throw error;
    },
  );
  const source = dated ? ofDay : folder;
  let count = 0;
  let skipped = 0;
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const path = join(source, entry.name);
    if (!(entry.isFile() || entry.isSymbolicLink())) {
      if (dated) skipped++;
      continue;
    }
    try {
      // A link is followed: what counts is the file it names.
      const found = await stat(path);
      if (!dated && dayOf(found.mtime, timeZone) !== day) continue;
      if (!found.isFile() || entry.name.startsWith(".")) {
        skipped++;
        continue;
      }
      await copyFile(path, join(target, entry.name));
    } catch (error) {
      // A file taken away meanwhile (a rotation), or a link to nothing, cannot be compared.
      if (isMissing(error)) {
        if (dated || entry.isFile()) skipped++;
        continue;
      }
      throw error;
    }
    count++;
  }
  if (dated) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      const found = await stat(join(folder, entry.name)).catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      if (found?.isFile() && dayOf(found.mtime, timeZone) === day) skipped++;
    }
  }
  return { count, skipped };
}

/**
 * `empty`: nothing to compare on either side, no file or none with a message of the types of the
 * flow. Never identical: two feeds that stopped, or two folders that are not the right ones, look so.
 */
type FlowResult = "identical" | "different" | "empty" | "failed";

export interface FlowSummary {
  readonly name: string;
  readonly result: FlowResult;
  readonly files: { readonly ours: number; readonly theirs: number };
  /** Entries of the day that were not compared (see gather): said, never left out in silence. */
  readonly skipped: { readonly ours: number; readonly theirs: number };
  readonly summary?: Readonly<Record<string, number>>;
  /**
   * The messages compared, by type: those both sides have, and those that one only has. A file of
   * the ERP counts as one message.
   */
  readonly types?: Readonly<Record<string, { readonly both: number; readonly oneSide: number }>>;
  /** Why it is no surprise that the flow is empty: the pilot file says so, or nobody works. */
  readonly emptyBecause?: string;
  readonly error?: string;
  /** The rules of the pilot for this flow, each with its reason. */
  readonly rules: readonly { readonly rule: string; readonly reason: string }[];
  /** What else the pilot file said of it that day: see settingsOf. */
  readonly settings: string;
  /** How often each rule took two values as equal; the report has the values. */
  readonly absorbed?: Readonly<Record<string, number>>;
  /**
   * EDIFACT: messages in these folders of types that no flow of the pilot compares there, unless the
   * pilot file says why; `other` counts those whose type is none, as it is a value of the file.
   */
  readonly uncompared?: Readonly<Record<string, number>>;
}

export interface DaySummary {
  readonly date: string;
  /**
   * `empty`: every flow is, as expected (a holiday). It proves nothing: the day neither counts as
   * clean nor ends the run of clean days. `unconfirmed`: nothing differs, and something was not
   * compared that nobody explained (see isSettled): the day is not clean.
   */
  readonly result: FlowResult | "unconfirmed";
  readonly flows: readonly FlowSummary[];
  /** The files compared, both sides and every flow. */
  readonly files: number;
  /** The day was compared before it was over: files may have come in since. */
  readonly unfinished?: true;
  /**
   * The differences of the day, and those of its earlier comparisons that are gone since; `away`:
   * those, of both, of a message that is no longer on both sides.
   */
  readonly differences: { readonly present: number; readonly gone: number; readonly away?: number };
  /** The working days in a row, this one included, whose result is identical (criterion 5). */
  readonly cleanWorkingDays: number;
  /** The working day before them that is not clean, and what it is. */
  readonly stoppedBy?: { readonly date: string; readonly why: string };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The counts every report of a comparison has. */
const COUNTS = ["identical", "different", "onlyOurs", "onlyTheirs", "unreadable"] as const;

const isCounts = (value: unknown): value is Record<string, number> =>
  isObject(value) && Object.values(value).every((count) => typeof count === "number");

/**
 * What a flow compares and how, its rules apart: the report asks for the days to be compared again
 * when it changes. The folders are written from the reports, so that the pilot may be moved.
 */
export function settingsOf({ reports }: Pilot, flow: PilotFlow): string {
  const from = (path: string) => relative(reports, path);
  return JSON.stringify([
    ...[from(flow.ours), from(flow.theirs), flow.pairBy ?? ""],
    "flow" in flow.files ? from(flow.files.flow) : flow.files.edifact.toSorted(),
    flow.notCompared.map(({ type }) => type).sort(),
  ]);
}

/** The comparison of a flow: its command, and the arguments after the two folders. */
function comparisonOf(flow: PilotFlow): { command: typeof compare; args: string[] } {
  const args = [
    ...(flow.pairBy === undefined ? [] : [`--pair-by=${flow.pairBy}`]),
    ...flow.rules.map((rule) => rule.option),
    "--json",
    // A flow with nothing to compare is said as such (`empty`): for the comparison alone, it is a
    // failure (#535).
    "--allow-empty",
  ];
  return "flow" in flow.files
    ? { command: compare, args: [`--flow=${flow.files.flow}`, ...args] }
    : { command: compareEdifact, args: [...flow.files.edifact.map((t) => `--type=${t}`), ...args] };
}

/** What a comparison reports besides its counts: see FlowSummary. */
function detailsOf(report: Record<string, unknown>, pilot: Pilot, flow: PilotFlow) {
  const absorbed: Record<string, number> = {};
  for (const rule of [report["rules"], report["ignore"]].flat()) {
    if (!isObject(rule) || typeof rule["applied"] !== "number" || rule["applied"] === 0) continue;
    absorbed[String(rule["rule"] ?? `ignore ${String(rule["place"])}`)] = rule["applied"];
  }
  const uncompared: Record<string, number> = {};
  const others = isObject(report["otherTypes"]) ? report["otherTypes"] : {};
  for (const side of ["ours", "theirs"] as const) {
    const counts = others[side];
    if (!isCounts(counts)) continue;
    for (const [type, count] of Object.entries(counts)) {
      const compared = pilot.flows.some(
        (other) =>
          other[side] === flow[side] &&
          "edifact" in other.files &&
          other.files.edifact.includes(type),
      );
      if (compared || flow.notCompared.some((other) => other.type === type)) continue;
      const name = /^[A-Z]{6}$/.test(type) ? type : "other";
      uncompared[name] = (uncompared[name] ?? 0) + count;
    }
  }
  return {
    ...(Object.keys(absorbed).length === 0 ? {} : { absorbed }),
    ...(Object.keys(uncompared).length === 0 ? {} : { uncompared }),
  };
}

/** The messages of a report by their type: see FlowSummary. */
function typesOf(reports: Iterable<{ type: string; result: string }>) {
  // By a text of the files: without a prototype, so that `constructor` is a type as another.
  const types: Record<string, { both: number; oneSide: number }> = Object.create(null);
  for (const { type, result } of reports) {
    const counts = types[type] ?? { both: 0, oneSide: 0 };
    types[type] = counts;
    if (result === "identical" || result === "different") counts.both++;
    else counts.oneSide++;
  }
  return types;
}

/** What the comparison of a flow gives: its summary, and its differences unless it failed. */
interface Compared {
  readonly summary: FlowSummary;
  readonly findings?: Findings;
}

/** Compares one flow on one day, on the files gathered. */
async function compareFlow(
  pilot: Pilot,
  flow: PilotFlow,
  day: string,
  context: CliContext,
): Promise<Compared> {
  const folder = join(pilot.reports, day, flow.name);
  const rules = flow.rules.map(({ rule, reason }) => ({ rule, reason }));
  const settings = settingsOf(pilot, flow);
  const none = { ours: 0, theirs: 0 };
  const failed = (error: string, files = none, skipped = none): Compared => ({
    summary: { name: flow.name, result: "failed", files, skipped, error, rules, settings },
  });
  let files: { ours: number; theirs: number };
  let skipped: { ours: number; theirs: number };
  try {
    // A day compared again is gathered again: a late file comes in, none stays from before.
    await rm(folder, { recursive: true, force: true });
    await rm(join(pilot.reports, day, `${flow.name}.json`), { force: true });
    const ours = await gather(flow.ours, day, pilot.timeZone, join(folder, "ours"));
    const theirs = await gather(flow.theirs, day, pilot.timeZone, join(folder, "theirs"));
    files = { ours: ours.count, theirs: theirs.count };
    skipped = { ours: ours.skipped, theirs: theirs.skipped };
  } catch (error) {
    return failed(`cannot gather the files of the day: ${reason(error)}`);
  }
  const { command, args } = comparisonOf(flow);
  let report = "";
  const errors: string[] = [];
  let status: number;
  try {
    status = await command([join(folder, "ours"), join(folder, "theirs"), ...args], {
      ...context,
      stdout: (chunk) => {
        report += chunk;
      },
      stderr: (chunk) => {
        const [first = ""] = chunk.split("\n\n");
        errors.push(first.replace(/^libredi: /, "").trim());
      },
    });
  } catch (error) {
    return failed(`the comparison failed: ${reason(error)}`, files, skipped);
  }
  if (status !== EXIT.ok && status !== EXIT.invalid) {
    const why = errors.join(" ") || `the comparison ended with status ${status}`;
    return failed(why, files, skipped);
  }
  try {
    const parsed: unknown = JSON.parse(report);
    const summary = isObject(parsed) ? parsed["summary"] : undefined;
    if (
      !isObject(parsed) ||
      !isCounts(summary) ||
      !COUNTS.every((key) => summary[key] !== undefined)
    ) {
      return failed("the comparison gave a report without its summary", files, skipped);
    }
    await writeFile(join(pilot.reports, day, `${flow.name}.json`), report);
    // What was compared, not the files: two folders may hold files, and no message of the flow.
    const nothing = COUNTS.every((key) => summary[key] === 0);
    const compared = {
      name: flow.name,
      result: nothing ? "empty" : status === EXIT.ok ? "identical" : "different",
      files,
      skipped,
      summary,
      rules,
      settings,
      ...detailsOf(parsed, pilot, flow),
    } as const;
    if ("edifact" in flow.files) {
      const edifact = parsed as unknown as EdifactReport;
      return {
        summary: { ...compared, types: typesOf(edifact.messages) },
        findings: edifactFindings(edifact),
      };
    }
    const erp = parsed as unknown as ErpReport;
    const { type } = (await loadFlow(flow.files.flow)).message;
    return {
      summary: { ...compared, types: typesOf(erp.files.map(({ result }) => ({ type, result }))) },
      findings: erpFindings(erp),
    };
  } catch (error) {
    return failed(`the report cannot be kept: ${reason(error)}`, files, skipped);
  }
}

/**
 * Whether everything of a flow was compared, or what was not is explained: nothing to compare has
 * its reason, no entry of the day was left aside, and no message is of a type that no flow compares.
 */
const isSettled = (flow: FlowSummary) =>
  (flow.result !== "empty" || flow.emptyBecause !== undefined) &&
  flow.skipped.ours + flow.skipped.theirs === 0 &&
  flow.uncompared === undefined;

/** Why a flow may have nothing to compare this day, as far as the pilot file says. */
export function emptyBecause(flow: PilotFlow, day: string): string | undefined {
  const quiet = flow.quiet.find(({ date }) => date === day);
  return quiet?.reason ?? flow.mayBeEmpty ?? (isWorkingDay(day) ? undefined : "not a working day");
}

/** The result in the summary of an earlier day, for the flows of today; or why it says nothing. */
async function resultOf({ reports, flows }: Pilot, day: string): Promise<string> {
  let summary: unknown;
  try {
    summary = JSON.parse(await readFile(join(reports, day, "summary.json"), "utf8"));
  } catch (error) {
    return isMissing(error) ? "no summary" : "a summary that cannot be read";
  }
  const result = isObject(summary) ? summary["result"] : undefined;
  if (!isObject(summary) || typeof result !== "string" || !Array.isArray(summary["flows"])) {
    return "a summary that cannot be read";
  }
  const names = new Set(summary["flows"].map((flow) => (isObject(flow) ? flow["name"] : "")));
  const missing = flows.filter(({ name }) => !names.has(name)).map(({ name }) => name);
  if (missing.length > 0) return `compared without ${missing.join(", ")}: compare it again`;
  // Summaries of an earlier version called a day without a file identical.
  return result === "identical" && summary["files"] === 0 ? "unconfirmed" : result;
}

/**
 * How many working days in a row up to `day` are clean, from the summaries of the reports, and the
 * one that stops them. A working day not compared, or not identical, ends the run; a day without
 * anything to compare, and Saturdays and Sundays, are passed over.
 */
async function cleanStreak(
  pilot: Pilot,
  day: string,
  result: DaySummary["result"],
): Promise<Pick<DaySummary, "cleanWorkingDays" | "stoppedBy">> {
  if (result !== "identical" && result !== "empty") return { cleanWorkingDays: 0 };
  let cleanWorkingDays = isWorkingDay(day) && result === "identical" ? 1 : 0;
  // A year of days at most: the pilot lasts weeks.
  for (let d = previous(day), seen = 0; seen < 366; d = previous(d), seen++) {
    if (!isWorkingDay(d)) continue;
    const before = await resultOf(pilot, d);
    if (before === "identical") cleanWorkingDays++;
    else if (before !== "empty") {
      const why = Object.hasOwn(RESULT_TEXT, before)
        ? RESULT_TEXT[before as DaySummary["result"]]
        : before;
      return { cleanWorkingDays, stoppedBy: { date: d, why } };
    }
  }
  return { cleanWorkingDays };
}

const RESULT_TEXT: Record<DaySummary["result"], string> = {
  identical: "identical",
  different: "different",
  empty: "nothing to compare",
  unconfirmed: "not confirmed",
  failed: "not compared",
};

/** What to look at first: the flows with nothing to compare, and the messages that none compares. */
function* notes(summary: DaySummary): Generator<string> {
  const { stoppedBy } = summary;
  if (stoppedBy !== undefined) {
    yield `The day before these working days, ${stoppedBy.date}: ${stoppedBy.why}.`;
  }
  if (summary.unfinished === true) {
    yield "**The day is not over**: files may still come in. Compare it again once it is.";
  }
  const empty = summary.flows.filter((flow) => flow.result === "empty");
  const unexplained = empty.filter((flow) => flow.emptyBecause === undefined);
  if (summary.result === "empty") {
    yield "No flow has anything to compare: the day proves nothing, and neither counts nor ends the clean days.";
  }
  if (unexplained.length > 0) {
    const names = unexplained.map(({ name, files }) =>
      files.ours + files.theirs === 0 ? name : `${name} (files, and no message of its types)`,
    );
    yield `**Nothing to compare on either side, and nobody said why: ${names.join(", ")}.** Two feeds that stopped, or two folders that are not the right ones, look so. Look at both sides, say what you found in the pilot file (\`quiet\` for a day, \`mayBeEmpty\` for a flow) and compare the day again.`;
  }
  const expected = empty.filter((flow) => flow.emptyBecause !== undefined);
  if (expected.length > 0) {
    yield `Nothing to compare on either side, as expected: ${expected.map((flow) => `${flow.name} (${flow.emptyBecause})`).join(", ")}.`;
  }
  const uncompared = summary.flows.filter((flow) => flow.uncompared !== undefined);
  if (uncompared.length > 0) {
    yield `Messages that no flow compares: ${uncompared
      .map(
        (flow) =>
          `${Object.entries(flow.uncompared ?? {})
            .map(([type, n]) => `${type} ${n}`)
            .join(", ")} in the folders of ${flow.name}`,
      )
      .join("; ")}. Add a flow for them, or say why they are left out (\`notCompared\`).`;
  }
}

/** The summary of a day as Markdown, for a person: counts and rules, no value of a file. */
export function summaryText(summary: DaySummary): string {
  const lines = [
    `# Pilot comparison of ${summary.date}`,
    "",
    `Result: **${RESULT_TEXT[summary.result]}**. Working days in a row without a difference: ${summary.cleanWorkingDays} (10 are needed to end the pilot).`,
    ...[...notes(summary)].flatMap((note) => ["", note]),
    "",
    "| Flow | Result | Files (ours, theirs) | Identical | Different | Only ours | Only theirs | Not readable |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...summary.flows.map((flow) => {
      const count = (key: string) => String(flow.summary?.[key] ?? "-");
      return `| ${flow.name} | ${RESULT_TEXT[flow.result]} | ${flow.files.ours}, ${flow.files.theirs} | ${count("identical")} | ${count("different")} | ${count("onlyOurs")} | ${count("onlyTheirs")} | ${count("unreadable")} |`;
    }),
  ];
  const withSkipped = summary.flows.filter((f) => f.skipped.ours + f.skipped.theirs > 0);
  if (withSkipped.length > 0) {
    lines.push(
      "",
      `Not compared, in the files of the day: ${withSkipped.map((f) => `${f.name} (${f.skipped.ours} ours, ${f.skipped.theirs} theirs)`).join(", ")}: a subfolder, a hidden file, a link to no file, or a file next to the folder of the day. Move what belongs to the day into its folder, and the rest out of it, then compare the day again.`,
    );
  }
  // Why is in summary.json: an error can name a file, and a file name can hold a reference.
  const failed = summary.flows.filter((flow) => flow.error !== undefined);
  if (failed.length > 0) {
    lines.push(
      "",
      `Not compared: ${failed.map((flow) => flow.name).join(", ")}. Why is in summary.json, next to this file.`,
    );
  }
  const rules = summary.flows.flatMap((flow) =>
    flow.rules.map(({ rule, reason }) => `- ${flow.name}: ${rule}, because ${reason}`),
  );
  if (rules.length > 0) lines.push("", "Rules of the pilot:", "", ...rules);
  const absorbed = summary.flows.flatMap((flow) =>
    flow.absorbed === undefined
      ? []
      : [
          `- ${flow.name}: ${Object.entries(flow.absorbed)
            .map(([rule, count]) => `${rule} ${count}`)
            .join(", ")}`,
        ],
  );
  if (absorbed.length > 0) {
    lines.push(
      "",
      "Values that the rules took as equal, each pair in the report of its flow:",
      "",
      ...absorbed,
    );
  }
  const { present, gone, away = 0 } = summary.differences;
  if (present + gone > 0) {
    lines.push(
      "",
      `Differences: ${present}${gone === 0 ? "" : `, and ${gone} of earlier comparisons of this day that are gone`}. Each goes in the log of differences today, with its category and decision (docs/pilot-exit-criteria.md): \`libredi pilot differences\` lists those that are not settled.${away === 0 ? "" : ` ${away} of them ${away === 1 ? "is" : "are"} of a message that is no longer on both sides, which shows nothing of them: put its files back and compare the day again, or, for a message that Libredi should not have written, have someone else agree in the log.`}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The exit status of a day: 0 when nobody has to look at it. */
export function exitOf({ result }: DaySummary): number {
  if (result === "failed") return EXIT.unreadable;
  return result === "identical" || result === "empty" ? EXIT.ok : EXIT.invalid;
}

/** Another run compares the same day: the two would replace each other's files. */
export class PilotBusy extends Error {
  constructor(lock: string) {
    super(
      `another run compares this day (${lock} exists): wait for it, or remove that folder if none runs`,
    );
    this.name = "PilotBusy";
  }
}

/**
 * Compares a day and writes its reports; returns its summary. One run at a time for a day, and
 * its summary goes first: a run that stops half-way leaves no summary saying the day was clean,
 * which the count of the next days would believe.
 */
export async function compareDay(
  pilot: Pilot,
  day: string,
  context: CliContext,
  now: Date,
): Promise<DaySummary> {
  await mkdir(pilot.reports, { recursive: true });
  const lock = join(pilot.reports, `.run-${day}`);
  try {
    await mkdir(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PilotBusy(lock);
    throw error;
  }
  try {
    return await compareDayAlone(pilot, day, context, now);
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

async function compareDayAlone(
  pilot: Pilot,
  day: string,
  context: CliContext,
  now: Date,
): Promise<DaySummary> {
  const folder = join(pilot.reports, day);
  await rm(join(folder, "summary.json"), { force: true });
  await rm(join(folder, "summary.md"), { force: true });
  const flows: FlowSummary[] = [];
  const found = new Map<string, Findings>();
  for (const flow of pilot.flows) {
    const { summary, findings } = await compareFlow(pilot, flow, day, context);
    const because = summary.result === "empty" ? emptyBecause(flow, day) : undefined;
    flows.push(because === undefined ? summary : { ...summary, emptyBecause: because });
    if (findings !== undefined) found.set(flow.name, findings);
  }
  await mkdir(folder, { recursive: true });
  const differences = await keepDifferences(pilot.reports, day, found, now.toISOString());
  const present = differences.filter((difference) => difference.present).length;
  const away = differences.filter((difference) => difference.away).length;
  const some = (result: FlowResult) => flows.some((flow) => flow.result === result);
  const unfinished = day >= dayOf(now, pilot.timeZone);
  const result: DaySummary["result"] = some("failed")
    ? "failed"
    : some("different") || present > 0
      ? "different"
      : unfinished || !flows.every(isSettled)
        ? "unconfirmed"
        : some("identical")
          ? "identical"
          : "empty";
  const summary: DaySummary = {
    date: day,
    result,
    flows,
    files: flows.reduce((sum, flow) => sum + flow.files.ours + flow.files.theirs, 0),
    ...(unfinished ? { unfinished } : {}),
    differences: { present, gone: differences.length - present, ...(away === 0 ? {} : { away }) },
    ...(await cleanStreak(pilot, day, result)),
  };
  await writeWhole(join(folder, "summary.md"), summaryText(summary));
  // summary.json last: it is what the next days read.
  await writeWhole(join(folder, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}
