import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type CliContext, EXIT } from "./context.ts";
import { dayOf } from "./pilot-days.ts";
import { type DayDifference, differencesOf } from "./pilot-differences.ts";
import { type Pilot, PilotError } from "./pilot-file.ts";
import { CATEGORIES, type LogEntry, readLog } from "./pilot-log.ts";
import {
  daysWithReports,
  evaluate,
  inboundOf,
  recordedDay,
  recordedDays,
  reportText,
  type Unsettled,
  unsettled,
} from "./pilot-report.ts";
import { repeatedOf, unseenOf } from "./pilot-sources.ts";
import { plain, reason } from "./plain.ts";
import { writeWhole } from "./write-whole.ts";

/*
 * `libredi pilot differences`, what is left to explain, and `libredi pilot report`, whether the
 * pilot may end. Both read what `libredi pilot day` recorded, and the log of differences.
 */

/** The log of a pilot; empty when the pilot file names none. */
const logOf = async (pilot: Pilot): Promise<Map<string, LogEntry>> =>
  pilot.log === undefined ? new Map() : readLog(pilot.log);

/** Differences of one cause, as far as their place and what they lack say. */
interface Group {
  readonly flow: string;
  readonly place: string;
  readonly why: string;
  readonly items: Unsettled[];
}

function grouped(open: readonly Unsettled[]): Group[] {
  const groups = new Map<string, Group>();
  for (const item of open) {
    const { flow, place } = item.difference;
    const key = JSON.stringify([flow, place, item.why]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { flow, place, why: item.why, items: [item] });
    else group.items.push(item);
  }
  return [...groups.values()];
}

/** The entries to fill in and add to the log: one for each group that is not in it. */
function* skeleton(groups: readonly Group[]): Generator<string> {
  yield `# category: ${Object.keys(CATEGORIES).join(", ")}\n`;
  for (const { flow, place, why, items } of groups) {
    if (why !== "not in the log") continue;
    const dates = [...new Set(items.map(({ date }) => date))].sort();
    const when = dates.length === 1 ? dates[0] : `${dates[0]} to ${dates.at(-1)}`;
    yield `# ${plain(`${flow}, ${place}: ${items.length}, ${when}`)}\n`;
    yield `- ids: [${items.map(({ difference }) => difference.id).join(", ")}]\n`;
    yield "  category:\n  reason:\n  author:\n  agreedBy:\n";
  }
}

const sinceOf = ({ present, away }: DayDifference) =>
  away ? " (its message is no longer on both sides)" : present ? "" : " (gone since)";

const lineOf = (date: string, difference: DayDifference) =>
  `  ${difference.id}  ${date}  ${plain(difference.of)}: ${difference.text}${sinceOf(difference)}\n`;

/** The differences that are not settled, grouped by where they are. */
export async function differencesCommand(
  pilot: Pilot,
  options: { readonly yaml: boolean; readonly json: boolean; readonly all: boolean },
  context: CliContext,
): Promise<number> {
  const log = await logOf(pilot);
  const start = pilot.criteria?.start ?? "";
  const dates = (await daysWithReports(pilot.reports)).filter((date) => date >= start);
  const days = [];
  for (const date of dates) days.push(await recordedDay(pilot.reports, date));
  const open = unsettled(days, log, pilot.criteria?.alone);
  const groups = grouped(open);
  const status = open.length === 0 ? EXIT.ok : EXIT.invalid;
  if (options.json) {
    const items = open.map(({ date, difference, why }) => ({ date, why, ...difference }));
    await context.stdout(`${JSON.stringify(items, null, 2)}\n`);
    return status;
  }
  if (options.yaml) {
    for (const line of skeleton(groups)) await context.stdout(line);
    return status;
  }
  const count = days.reduce((sum, day) => sum + day.differences.length, 0);
  for (const { flow, place, why, items } of groups) {
    await context.stdout(`${plain(`${flow}, ${place}: ${items.length}, ${why}`)}\n`);
    const shown = options.all ? items : items.slice(0, 5);
    for (const { date, difference } of shown) await context.stdout(lineOf(date, difference));
    if (shown.length < items.length) {
      await context.stdout(`  and ${items.length - shown.length} more (--all)\n`);
    }
  }
  await context.stdout(
    `${open.length} of ${count} differences not settled${open.length === 0 ? "" : ": --yaml writes the entries to fill in for the log of differences"}.\n`,
  );
  return status;
}

/** Computes the criteria, writes the report in `<reports>/end/`, and prints it. */
export async function reportCommand(
  pilot: Pilot,
  options: { readonly until?: string; readonly outside: boolean; readonly json: boolean },
  context: CliContext,
  now: Date,
): Promise<number> {
  const { criteria } = pilot;
  if (criteria === undefined || pilot.log === undefined) {
    throw new PilotError("the report needs `criteria` and `log` in the pilot file");
  }
  const log = await logOf(pilot);
  let inbound: Awaited<ReturnType<typeof inboundOf>>;
  try {
    inbound = await inboundOf(criteria.partners);
  } catch (error) {
    throw new PilotError(
      `the inbound folder of a partner cannot be read: ${reason(error)}. Create it, or say why there is none with sendsNothing`,
    );
  }
  const { start } = criteria;
  const withReports = await daysWithReports(pilot.reports);
  const last = options.until ?? withReports.at(-1) ?? "";
  const elsewhere = new Set<string>();
  for (const date of withReports.filter((date) => date < start || date > last)) {
    for (const { id } of await differencesOf(pilot.reports, date)) elsewhere.add(id);
  }
  const after = await Promise.all(
    withReports.filter((date) => date > last).map((date) => recordedDay(pilot.reports, date)),
  );
  const within = withReports.filter((date) => date >= start && date <= last);
  const report = evaluate({
    ...{ pilot, criteria, log, inbound, elsewhere, after },
    repeated: await repeatedOf(pilot, within),
    days: await recordedDays(pilot.reports, start, options.until),
    ...(await unseenOf(pilot, withReports, start)),
    today: dayOf(now, pilot.timeZone),
    ...(options.until === undefined ? {} : { until: options.until }),
  });
  const folder = join(pilot.reports, "end");
  await mkdir(folder, { recursive: true });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  await writeWhole(join(folder, "report.json"), json);
  await writeWhole(join(folder, "report.md"), reportText(report));
  await writeWhole(join(folder, "outside.md"), reportText(report, true));
  await context.stdout(options.json ? json : reportText(report, options.outside));
  return report.met ? EXIT.ok : EXIT.invalid;
}
