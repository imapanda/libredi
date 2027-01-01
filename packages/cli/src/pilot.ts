import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { compare } from "./compare.ts";
import { type CliContext, EXIT } from "./context.ts";
import { reason } from "./plain.ts";

/*
 * `libredi pilot day`: the daily comparison of the shadow pilot (#161, docs/pilot-exit-criteria.md).
 * For each flow of the pilot file, the ERP files of the day from both sides are gathered in the
 * reports folder of the day, compared with `libredi compare` and its rules, and the day is summed
 * up: what was identical or different per flow, the rules applied with their reasons, and how many
 * working days in a row are clean (criterion 5). Run every morning by cron, on the day before.
 */

export const PILOT_USAGE = `Usage: libredi pilot day <pilot.yaml> [--date <YYYY-MM-DD>] [--json]

Compares the ERP files that Libredi and the EDI provider wrote on one day, for each flow of the
pilot file, and writes the reports of the day (docs/pilot-exit-criteria.md):

  <reports>/<date>/<flow>/ours/, theirs/    the files of the day, as they were compared
  <reports>/<date>/<flow>.json              the report of libredi compare --json
  <reports>/<date>/summary.json, summary.md
                                            each flow's counts, the rules and their reasons, and
                                            the working days in a row without a difference

The files of a day are those of the folder <ours>/<date>/ (or <theirs>/<date>/) when there is
one, else the files of <ours> (or <theirs>) last modified on that day, in the time zone of the
pilot file. What the folder of a day holds and is not a file (a subfolder, a hidden file) is not
compared, and counted in the summary. Run it again for a day to compare it again: its reports are
replaced; the days after keep their count until they are compared again.

Options:
  --date <YYYY-MM-DD>   The day. Default: yesterday, in the time zone of the pilot file.
  --json                Write the summary as JSON instead of text.
  -h, --help            Show this help.

The pilot file (YAML; paths are relative to it):

  reports: reports              # where the reports go
  timeZone: Europe/Paris        # which day a file belongs to (default UTC)
  flows:
    - name: orders              # lowercase letters, digits and dashes
      flow: flows/orders-to-csv/flow.yaml
      ours: libredi/orders      # the folder Libredi delivers to
      theirs: provider/orders   # the copy of the folder the provider delivers to
      pairBy: header.ORDER_NO   # optional: pair the files by this reference
      sort:                     # optional, each with its reason
        - { records: line=LINE, reason: the provider numbers lines its own way }
      ignore:                   # optional, each with its reason
        - { column: header.CREATED, reason: the time of creation differs by nature }

Exit status: 0 when every flow is identical, 1 when one differs, 2 on a usage error, 3 when the
pilot file cannot be read or a flow could not be compared (its summary says why), 4 when the
reports cannot be written or another run compares the same day (<reports>/.run-<date>/, which a
killed run leaves behind: remove it).
`;

class PilotError extends Error {}

interface Rule {
  readonly value: string;
  readonly reason: string;
}

interface PilotFlow {
  readonly name: string;
  readonly flow: string;
  readonly ours: string;
  readonly theirs: string;
  readonly pairBy?: string;
  readonly sort: readonly Rule[];
  readonly ignore: readonly Rule[];
}

export interface Pilot {
  readonly reports: string;
  readonly timeZone: string;
  readonly flows: readonly PilotFlow[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, where: string): string => {
  if (value === undefined) throw new PilotError(`${where} is missing`);
  if (typeof value !== "string" || value.trim() === "") {
    throw new PilotError(`${where} is a text that is not empty`);
  }
  return value;
};

/** Names a flow may not take: the files of the day's summary are named so. */
const RESERVED = new Set(["summary"]);

/** The rules of a flow, each with its reason: a rule without one fails criterion 5. */
function rules(value: unknown, key: "records" | "column", where: string): Rule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PilotError(`${where} is a list`);
  return value.map((rule, i) => {
    if (!isObject(rule)) throw new PilotError(`${where}[${i}] is { ${key}, reason }`);
    return {
      value: text(rule[key], `${where}[${i}].${key}`),
      reason: text(
        rule["reason"],
        `${where}[${i}].reason (a rule of the pilot is written with its reason)`,
      ),
    };
  });
}

/** Reads and checks a pilot file; its paths become absolute. */
export async function readPilot(path: string): Promise<Pilot> {
  let document: unknown;
  try {
    document = parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new PilotError(`cannot read the pilot file: ${reason(error)}`);
  }
  if (!isObject(document)) throw new PilotError("the pilot file is not a YAML mapping");
  const folder = dirname(path);
  const timeZone =
    document["timeZone"] === undefined ? "UTC" : text(document["timeZone"], "timeZone");
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new PilotError(`timeZone ${timeZone} is not a time zone such as Europe/Paris`);
  }
  const flows = document["flows"];
  if (!Array.isArray(flows) || flows.length === 0) {
    throw new PilotError("flows is a list of at least one flow");
  }
  const names = new Set<string>();
  const reports = resolve(folder, text(document["reports"], "reports"));
  /** A folder to read from, never inside the reports, which each run replaces. */
  const source = (value: unknown, where: string) => {
    const path = resolve(folder, text(value, where));
    if (path === reports || path.startsWith(`${reports}${sep}`)) {
      throw new PilotError(`${where} is inside the reports folder, which each run replaces`);
    }
    return path;
  };
  return {
    reports,
    timeZone,
    flows: flows.map((flow, i) => {
      const where = `flows[${i}]`;
      if (!isObject(flow)) throw new PilotError(`${where} is not a mapping`);
      const name = text(flow["name"], `${where}.name`);
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
        throw new PilotError(`${where}.name is lowercase letters, digits and dashes`);
      }
      if (RESERVED.has(name)) {
        throw new PilotError(`${where}.name ${name} is the name of the summary of each day`);
      }
      if (names.has(name)) throw new PilotError(`two flows are named ${name}`);
      names.add(name);
      const ours = source(flow["ours"], `${where}.ours`);
      const theirs = source(flow["theirs"], `${where}.theirs`);
      if (ours === theirs) throw new PilotError(`${where}.ours and .theirs are the same folder`);
      return {
        name,
        flow: resolve(folder, text(flow["flow"], `${where}.flow`)),
        ours,
        theirs,
        ...(flow["pairBy"] === undefined
          ? {}
          : { pairBy: text(flow["pairBy"], `${where}.pairBy`) }),
        sort: rules(flow["sort"], "records", `${where}.sort`),
        ignore: rules(flow["ignore"], "column", `${where}.ignore`),
      };
    }),
  };
}

/** The day of an instant in a time zone: 2030-10-15. */
export function dayOf(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const part = (type: string) => {
    const value = parts.find((p) => p.type === type)?.value;
    if (value === undefined) throw new Error(`no ${type} in a date of ${timeZone}`);
    return value;
  };
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Whether a text is a day of the calendar: 2030-10-15, not 2030-02-31. */
export function isDay(text: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text)) return false;
  const date = new Date(`${text}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

/** The day before `day`, and whether a day is a working day (Monday to Friday). */
const previous = (day: string) => {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
};
const isWorkingDay = (day: string) => {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  return weekday !== 0 && weekday !== 6;
};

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

type FlowResult = "identical" | "different" | "failed";

interface FlowSummary {
  readonly name: string;
  readonly result: FlowResult;
  readonly files: { readonly ours: number; readonly theirs: number };
  /** Entries of the day that were not compared (see gather): said, never left out in silence. */
  readonly skipped: { readonly ours: number; readonly theirs: number };
  readonly summary?: Record<string, number>;
  readonly error?: string;
  readonly rules: { readonly sort: readonly Rule[]; readonly ignore: readonly Rule[] };
}

export interface DaySummary {
  readonly date: string;
  readonly result: FlowResult;
  readonly flows: readonly FlowSummary[];
  /**
   * The files compared, both sides and every flow. A day without any (a holiday, nothing
   * delivered) proves nothing: it neither counts as clean nor ends the run of clean days.
   */
  readonly files: number;
  /** The working days in a row, this one included, whose result is identical (criterion 5). */
  readonly cleanWorkingDays: number;
}

/** The counts every report of `libredi compare` has. */
const COUNTS = ["identical", "different", "onlyOurs", "onlyTheirs", "unreadable"] as const;

/** Compares one flow on one day, with `libredi compare` on the files gathered. */
async function compareFlow(
  pilot: Pilot,
  flow: PilotFlow,
  day: string,
  context: CliContext,
): Promise<FlowSummary> {
  const folder = join(pilot.reports, day, flow.name);
  const rulesOf = { sort: flow.sort, ignore: flow.ignore };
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
    return {
      name: flow.name,
      result: "failed",
      files: { ours: 0, theirs: 0 },
      skipped: { ours: 0, theirs: 0 },
      error: `cannot gather the files of the day: ${reason(error)}`,
      rules: rulesOf,
    };
  }
  let report = "";
  const errors: string[] = [];
  const failed = (error: string): FlowSummary => ({
    name: flow.name,
    result: "failed",
    files,
    skipped,
    error,
    rules: rulesOf,
  });
  let status: number;
  try {
    status = await compare(
      [
        join(folder, "ours"),
        join(folder, "theirs"),
        `--flow=${flow.flow}`,
        ...(flow.pairBy === undefined ? [] : [`--pair-by=${flow.pairBy}`]),
        ...flow.sort.map((rule) => `--sort=${rule.value}`),
        ...flow.ignore.map((rule) => `--ignore=${rule.value}`),
        "--json",
        // A day without files on either side is said as such by its counts, and left out of the
        // clean days (cleanStreak): for compare alone it is a failure (#535).
        "--allow-empty",
      ],
      {
        ...context,
        stdout: (chunk) => {
          report += chunk;
        },
        stderr: (chunk) => {
          errors.push(
            chunk
              .split("\n\n")[0]
              ?.replace(/^libredi: /, "")
              .trim() ?? "",
          );
        },
      },
    );
  } catch (error) {
    return failed(`libredi compare failed: ${reason(error)}`);
  }
  if (status !== EXIT.ok && status !== EXIT.invalid) {
    return failed(errors.join(" ") || `libredi compare ended with status ${status}`);
  }
  let summary: Record<string, number>;
  try {
    const parsed: unknown = JSON.parse(report);
    const counts = isObject(parsed) ? parsed["summary"] : undefined;
    if (
      !isObject(counts) ||
      !Object.values(counts).every((n) => typeof n === "number") ||
      !COUNTS.every((key) => typeof counts[key] === "number")
    ) {
      return failed("libredi compare gave a report without its summary");
    }
    summary = counts as Record<string, number>;
    await writeFile(join(pilot.reports, day, `${flow.name}.json`), report);
  } catch (error) {
    return failed(`the report cannot be kept: ${reason(error)}`);
  }
  return {
    name: flow.name,
    result: status === EXIT.ok ? "identical" : "different",
    files,
    skipped,
    summary,
    rules: rulesOf,
  };
}

/**
 * How many working days in a row up to `day` are clean, from the summaries of the reports. A
 * working day not compared, or not identical, ends the run; a day without any file, and Saturdays
 * and Sundays, are passed over.
 */
async function cleanStreak(
  reports: string,
  day: string,
  clean: boolean,
  files: number,
): Promise<number> {
  if (!clean) return 0;
  let count = isWorkingDay(day) && files > 0 ? 1 : 0;
  // A year of days at most: the pilot lasts weeks.
  for (let d = previous(day), seen = 0; seen < 366; d = previous(d), seen++) {
    if (!isWorkingDay(d)) continue;
    let earlier: unknown;
    try {
      earlier = JSON.parse(await readFile(join(reports, d, "summary.json"), "utf8"));
    } catch {
      break;
    }
    if (!isObject(earlier) || earlier["result"] !== "identical") break;
    if (earlier["files"] === 0) continue;
    count++;
  }
  return count;
}

const RESULT_TEXT: Record<FlowResult, string> = {
  identical: "identical",
  different: "different",
  failed: "not compared",
};

/** The summary of a day as Markdown, for a person: counts and rules, no value of a file. */
export function summaryText(summary: DaySummary): string {
  const lines = [
    `# Pilot comparison of ${summary.date}`,
    "",
    `Result: **${RESULT_TEXT[summary.result]}**. Working days in a row without a difference: ${summary.cleanWorkingDays} (10 are needed to end the pilot).`,
    ...(summary.files === 0
      ? [
          "",
          "No file on either side: the day proves nothing and does not count. Check that both sides delivered.",
        ]
      : []),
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
  const withRules = summary.flows.filter((f) => f.rules.sort.length + f.rules.ignore.length > 0);
  if (withRules.length > 0) {
    lines.push("", "Rules of the pilot:", "");
    for (const flow of withRules) {
      for (const rule of flow.rules.sort) {
        lines.push(`- ${flow.name}: sort ${rule.value}, because ${rule.reason}`);
      }
      for (const rule of flow.rules.ignore) {
        lines.push(`- ${flow.name}: ignore ${rule.value}, because ${rule.reason}`);
      }
    }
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
  const flows: FlowSummary[] = [];
  for (const flow of pilot.flows) flows.push(await compareFlow(pilot, flow, day, context));
  const result: FlowResult = flows.some((flow) => flow.result === "failed")
    ? "failed"
    : flows.some((flow) => flow.result === "different")
      ? "different"
      : "identical";
  const files = flows.reduce((sum, flow) => sum + flow.files.ours + flow.files.theirs, 0);
  const summary: DaySummary = {
    date: day,
    result,
    flows,
    files,
    cleanWorkingDays: await cleanStreak(pilot.reports, day, result === "identical", files),
  };
  await mkdir(folder, { recursive: true });
  await writeWhole(join(folder, "summary.md"), summaryText(summary));
  // summary.json last: it is what the next days read.
  await writeWhole(join(folder, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

/** `libredi pilot <subcommand>`: `day` only. */
export async function pilotCommand(
  argv: readonly string[],
  context: CliContext,
  now: () => Date = () => new Date(),
): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (subcommand === "-h" || subcommand === "--help" || subcommand === "help") {
    await context.stdout(PILOT_USAGE);
    return EXIT.ok;
  }
  if (subcommand !== "day") {
    context.stderr(
      `libredi pilot: ${subcommand === undefined ? "a subcommand is needed" : `unknown subcommand "${subcommand}"`}\n\n${PILOT_USAGE}`,
    );
    return EXIT.usage;
  }
  let values: { date?: string | undefined; json?: boolean | undefined; help?: boolean | undefined };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...rest],
      allowPositionals: true,
      options: {
        date: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    context.stderr(`libredi pilot day: ${reason(error)}\n\n${PILOT_USAGE}`);
    return EXIT.usage;
  }
  if (values.help === true) {
    await context.stdout(PILOT_USAGE);
    return EXIT.ok;
  }
  if (positionals.length !== 1) {
    context.stderr(`libredi pilot day: one pilot file is needed\n\n${PILOT_USAGE}`);
    return EXIT.usage;
  }
  if (values.date !== undefined && !isDay(values.date)) {
    context.stderr(`libredi pilot day: --date is a day such as 2030-10-15\n\n${PILOT_USAGE}`);
    return EXIT.usage;
  }
  let pilot: Pilot;
  try {
    pilot = await readPilot(resolve(context.cwd ?? process.cwd(), positionals[0] as string));
  } catch (error) {
    if (!(error instanceof PilotError)) throw error;
    context.stderr(`libredi pilot day: ${error.message}\n`);
    return EXIT.unreadable;
  }
  const day = values.date ?? previous(dayOf(now(), pilot.timeZone));
  let summary: DaySummary;
  try {
    summary = await compareDay(pilot, day, context);
  } catch (error) {
    context.stderr(
      error instanceof PilotBusy
        ? `libredi pilot day: ${error.message}\n`
        : `libredi pilot day: the reports of ${day} cannot be written: ${reason(error)}\n`,
    );
    return EXIT.failed;
  }
  await context.stdout(
    values.json === true ? `${JSON.stringify(summary, null, 2)}\n` : summaryText(summary),
  );
  return summary.result === "failed"
    ? EXIT.unreadable
    : summary.result === "different"
      ? EXIT.invalid
      : EXIT.ok;
}
