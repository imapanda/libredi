import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compare } from "./compare.ts";
import { compareEdifact } from "./compare-edifact.ts";
import { type CliContext, EXIT } from "./context.ts";
import { dayOf, isWorkingDay, previous } from "./pilot-days.ts";
import type { Pilot, PilotFlow } from "./pilot-file.ts";
import { reason } from "./plain.ts";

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
 * what is not a file; at the top of the folder, a hidden file of that day (subfolders there are
 * the folders of the days).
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
      // A file taken away meanwhile (a rotation), or a link to nothing, is not part of the day.
      if (isMissing(error)) {
        if (dated) skipped++;
        continue;
      }
      throw error;
    }
    count++;
  }
  return { count, skipped };
}

/**
 * `empty`: no file on either side. It proves nothing: for the day, it neither counts as clean nor
 * ends the run of clean days. For a flow of a day that has other files, see `unconfirmed`.
 */
type FlowResult = "identical" | "different" | "empty" | "failed";

/** The day of a flow without any file, and whether that is as it should be. */
export interface Emptiness {
  /**
   * `unconfirmed`: the flow had files on an earlier day, and nobody said why it has none this
   * working day: a feed that stopped on both sides looks so. `never`: it had none on any day yet.
   */
  readonly why: "unconfirmed" | "never" | "expected";
  /** Why it is expected: the reason the pilot file gives, or a day that is no working day. */
  readonly reason?: string;
}

export interface FlowSummary {
  readonly name: string;
  readonly result: FlowResult;
  readonly files: { readonly ours: number; readonly theirs: number };
  /** Entries of the day that were not compared (see gather): said, never left out in silence. */
  readonly skipped: { readonly ours: number; readonly theirs: number };
  readonly summary?: Readonly<Record<string, number>>;
  readonly empty?: Emptiness;
  readonly error?: string;
  /** The rules of the pilot for this flow, each with its reason. */
  readonly rules: readonly { readonly rule: string; readonly reason: string }[];
  /** EDIFACT: how often each rule took two values as equal; the report has the values. */
  readonly absorbed?: Readonly<Record<string, number>>;
  /** EDIFACT: messages in these folders of types that no flow of the pilot compares there. */
  readonly uncompared?: Readonly<Record<string, number>>;
}

export interface DaySummary {
  readonly date: string;
  /** `unconfirmed`: nothing differs, and a flow has no file where nobody said why. */
  readonly result: FlowResult | "unconfirmed";
  readonly flows: readonly FlowSummary[];
  /** The files compared, both sides and every flow. */
  readonly files: number;
  /** The working days in a row, this one included, whose result is identical (criterion 5). */
  readonly cleanWorkingDays: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The counts every report of a comparison has. */
const COUNTS = ["identical", "different", "onlyOurs", "onlyTheirs", "unreadable"] as const;

const isCounts = (value: unknown): value is Record<string, number> =>
  isObject(value) && Object.values(value).every((count) => typeof count === "number");

/** The comparison of a flow: its command, and the arguments after the two folders. */
function comparisonOf(flow: PilotFlow): { command: typeof compare; args: string[] } {
  const args = [
    ...(flow.pairBy === undefined ? [] : [`--pair-by=${flow.pairBy}`]),
    ...flow.rules.map((rule) => rule.option),
    "--json",
    // A flow without files on either side is said as such (Emptiness): for the comparison alone,
    // it is a failure (#535).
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
      if (!compared) uncompared[type] = (uncompared[type] ?? 0) + count;
    }
  }
  return {
    ...(Object.keys(absorbed).length === 0 ? {} : { absorbed }),
    ...(Object.keys(uncompared).length === 0 ? {} : { uncompared }),
  };
}

/** Compares one flow on one day, on the files gathered. */
async function compareFlow(
  pilot: Pilot,
  flow: PilotFlow,
  day: string,
  context: CliContext,
): Promise<FlowSummary> {
  const folder = join(pilot.reports, day, flow.name);
  const rules = flow.rules.map(({ rule, reason }) => ({ rule, reason }));
  const none = { ours: 0, theirs: 0 };
  const failed = (error: string, files = none, skipped = none): FlowSummary => ({
    name: flow.name,
    result: "failed",
    files,
    skipped,
    error,
    rules,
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
    return {
      name: flow.name,
      result:
        files.ours + files.theirs === 0 ? "empty" : status === EXIT.ok ? "identical" : "different",
      files,
      skipped,
      summary,
      rules,
      ...detailsOf(parsed, pilot, flow),
    };
  } catch (error) {
    return failed(`the report cannot be kept: ${reason(error)}`, files, skipped);
  }
}

/** The summaries of the days before `day`, the last one first; undefined for a day without one. */
async function* earlier(
  reports: string,
  day: string,
): AsyncGenerator<{ day: string; summary: Record<string, unknown> | undefined }> {
  // A year of days at most: the pilot lasts weeks.
  for (let d = previous(day), seen = 0; seen < 366; d = previous(d), seen++) {
    let summary: unknown;
    try {
      summary = JSON.parse(await readFile(join(reports, d, "summary.json"), "utf8"));
    } catch {
      summary = undefined;
    }
    yield { day: d, summary: isObject(summary) ? summary : undefined };
  }
}

/** Which of these flows had a file on a day before `day`: one pass over the summaries for all. */
async function hadFiles(
  reports: string,
  day: string,
  names: ReadonlySet<string>,
): Promise<Set<string>> {
  const found = new Set<string>();
  if (names.size === 0) return found;
  for await (const { summary } of earlier(reports, day)) {
    for (const flow of Array.isArray(summary?.["flows"]) ? summary["flows"] : []) {
      if (!isObject(flow) || typeof flow["name"] !== "string" || !names.has(flow["name"])) continue;
      const files = flow["files"];
      if (isCounts(files) && Object.values(files).some((count) => count > 0)) {
        found.add(flow["name"]);
      }
    }
    if (found.size === names.size) break;
  }
  return found;
}

/** Why a flow may have no file this day, as far as the pilot file says. */
function expectedEmpty(flow: PilotFlow, day: string): string | undefined {
  const quiet = flow.quiet.find(({ date }) => date === day);
  return quiet?.reason ?? flow.mayBeEmpty ?? (isWorkingDay(day) ? undefined : "not a working day");
}

/**
 * How many working days in a row up to `day` are clean, from the summaries of the reports. A
 * working day not compared, or not identical, ends the run; a day without any file, and Saturdays
 * and Sundays, are passed over.
 */
async function cleanStreak(
  reports: string,
  day: string,
  result: DaySummary["result"],
): Promise<number> {
  if (result !== "identical" && result !== "empty") return 0;
  let count = isWorkingDay(day) && result === "identical" ? 1 : 0;
  for await (const before of earlier(reports, day)) {
    if (!isWorkingDay(before.day) || before.summary?.["result"] === "empty") continue;
    if (before.summary?.["result"] !== "identical") break;
    count++;
  }
  return count;
}

const RESULT_TEXT: Record<DaySummary["result"], string> = {
  identical: "identical",
  different: "different",
  empty: "no file",
  unconfirmed: "not confirmed",
  failed: "not compared",
};

/** What to look at first: the flows without files, and the messages that nothing compares. */
function* notes(summary: DaySummary): Generator<string> {
  const empty = (why: Emptiness["why"]) => summary.flows.filter((flow) => flow.empty?.why === why);
  const names = (flows: readonly FlowSummary[]) => flows.map((flow) => flow.name).join(", ");
  if (summary.result === "empty") {
    yield "No file on either side: the day proves nothing and does not count. Check that both sides delivered.";
  } else if (empty("unconfirmed").length > 0) {
    yield `**No file on either side, where there were some before: ${names(empty("unconfirmed"))}.** A feed that stopped on both sides looks so. Look at both, then say what you found in the pilot file (\`quiet\`, or \`mayBeEmpty\`) and compare the day again.`;
  }
  if (empty("never").length > 0) {
    yield `No file on either side, on any day so far: ${names(empty("never"))}. Check the folders that the pilot file gives.`;
  }
  const expected = empty("expected");
  if (summary.result !== "empty" && expected.length > 0) {
    yield `No file on either side, as expected: ${expected.map((flow) => `${flow.name} (${flow.empty?.reason})`).join(", ")}.`;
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
      .join("; ")}. Add a flow for them, or their type to one.`;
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
      `Not compared, in the files of the day: ${withSkipped.map((f) => `${f.name} (${f.skipped.ours} ours, ${f.skipped.theirs} theirs)`).join(", ")}: a subfolder, a hidden file or a link to no file. Move what belongs to the day into its folder.`,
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
  if (summary.result === "different") {
    lines.push(
      "",
      "Each difference goes in the log of differences today, with its category and decision",
      "(docs/pilot-exit-criteria.md). The reports of each flow are next to this file.",
    );
  }
  return `${lines.join("\n")}\n`;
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

/** Writes a file whole or not at all: a reader never finds half of it. */
async function writeWhole(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content);
  await rename(temporary, path);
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
    return await compareDayAlone(pilot, day, context);
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

async function compareDayAlone(
  pilot: Pilot,
  day: string,
  context: CliContext,
): Promise<DaySummary> {
  const folder = join(pilot.reports, day);
  await rm(join(folder, "summary.json"), { force: true });
  await rm(join(folder, "summary.md"), { force: true });
  const compared: FlowSummary[] = [];
  const expected = new Map<string, string>();
  const unexplained = new Set<string>();
  for (const flow of pilot.flows) {
    const summary = await compareFlow(pilot, flow, day, context);
    compared.push(summary);
    if (summary.result !== "empty") continue;
    const reason = expectedEmpty(flow, day);
    if (reason === undefined) unexplained.add(flow.name);
    else expected.set(flow.name, reason);
  }
  const before = await hadFiles(pilot.reports, day, unexplained);
  const flows = compared.map((summary): FlowSummary => {
    const { name } = summary;
    const reason = expected.get(name);
    if (reason !== undefined) return { ...summary, empty: { why: "expected", reason } };
    if (!unexplained.has(name)) return summary;
    return { ...summary, empty: { why: before.has(name) ? "unconfirmed" : "never" } };
  });
  const some = (result: FlowResult) => flows.some((flow) => flow.result === result);
  const result: DaySummary["result"] = some("failed")
    ? "failed"
    : some("different")
      ? "different"
      : !some("identical")
        ? "empty"
        : flows.some((flow) => flow.empty?.why === "unconfirmed")
          ? "unconfirmed"
          : "identical";
  const summary: DaySummary = {
    date: day,
    result,
    flows,
    files: flows.reduce((sum, flow) => sum + flow.files.ours + flow.files.theirs, 0),
    cleanWorkingDays: await cleanStreak(pilot.reports, day, result),
  };
  await mkdir(folder, { recursive: true });
  await writeWhole(join(folder, "summary.md"), summaryText(summary));
  // summary.json last: it is what the next days read.
  await writeWhole(join(folder, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}
