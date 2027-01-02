import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type CliContext, EXIT } from "./context.ts";
import { compareDay, type DaySummary, exitOf, PilotBusy, summaryText } from "./pilot-day.ts";
import { dayOf, isDay, previous } from "./pilot-days.ts";
import { type Pilot, PilotError, readPilot } from "./pilot-file.ts";
import { differencesCommand, reportCommand } from "./pilot-settle.ts";
import { reason } from "./plain.ts";

/*
 * `libredi pilot`: the shadow pilot (#159, docs/pilot.md). `day` compares a day, each morning, with
 * the rules of the pilot file; `differences` says what is left to explain; `report` says whether
 * the pilot may end.
 */

const PILOT_FILE = `The pilot file (YAML; paths are relative to it):

  reports: reports              # where the reports go
  timeZone: Europe/Paris        # which day a file belongs to (default UTC)
  log: differences.yaml         # the log of differences, for differences and report
  criteria:                     # what the report computes the exit criteria with
    start: 2030-10-01           # the first day of the pilot
    busiestWeekday: monday
    types: [ORDERS, INVOIC]     # the types of messages in scope
    partners:                   # each with the types it exchanges, in either direction, and the
                                # folder that the copies of its files come into
      - { name: retail, exchanges: [ORDERS, INVOIC], inbound: inbound/retail }
      - { name: wholesale, exchanges: [INVOIC], sendsNothing: it orders by telephone,
          noAcknowledgements: it reads none }
    alone: C. Example           # only for who works alone: may agree with their own explanations
  quiet:                        # optional: days on which no flow needs files, each with its reason
    - { date: 2030-12-25, reason: a public holiday }
  flows:
    - name: orders              # lowercase letters, digits and dashes
      partner: retail           # whose messages they are; needed with criteria
      flow: flows/orders-to-csv/flow.yaml
      ours: libredi/orders      # the folder Libredi delivers to
      theirs: provider/orders   # the copy of the folder the provider delivers to
      pairBy: header.ORDER_NO   # optional: pair the files by this reference
      sort:                     # optional, each with its reason
        - { records: line=LINE, reason: the provider numbers lines its own way }
      ignore:                   # optional, each with its reason
        - { column: header.CREATED, reason: the time of creation differs by nature }
      mayBeEmpty: one order a week, no more     # optional: why a day without files is as usual
      quiet:                    # optional: days without files that someone looked at
        - { date: 2030-10-15, reason: the partner was closed }
    - name: invoices            # EDIFACT messages, compared with libredi compare-edifact
      edifact: [INVOIC]         # their types
      ours: libredi/retail-out
      theirs: provider/retail-out
      pairBy: RFF+DQ.1.2        # optional: instead of the number of the document
      rules:                    # optional: rules turned on or off, each with its reason
        - { rule: document-time, reason: the provider writes the hour of the invoice }
        - { rule: batching, on: false, reason: the partner wants one invoice per interchange }
      ignore:
        - { place: UNB.7, reason: an application reference that the partner does not read }
      notCompared:              # optional: types of messages of these folders that no flow compares
        - { type: APERAK, reason: the provider sends them for itself }
`;

export const PILOT_USAGE = `Usage: libredi pilot <command> <pilot.yaml> [options]

The shadow pilot (docs/pilot.md): Libredi runs next to the EDI provider it would replace, and what
both wrote is compared, until the exit criteria hold (docs/pilot-exit-criteria.md).

Commands:
  day           Compare the files of a day, each morning, and write its reports.
  differences   List the differences that the log of differences does not settle yet.
  report        Compute the exit criteria: met or not, why, and which files show it.

Run \`libredi pilot <command> --help\` for the options of a command. None runs on folders that are
in a Git checkout: what they hold is real.

${PILOT_FILE}`;

const DAY_USAGE = `Usage: libredi pilot day <pilot.yaml> [--date <YYYY-MM-DD>] [--json]

Compares the files that Libredi and the EDI provider wrote on one day, for each flow of the pilot
file (ERP files, or EDIFACT messages), and writes the reports of the day
(docs/pilot-exit-criteria.md):

  <reports>/<date>/<flow>/ours/, theirs/    the files of the day, as they were compared
  <reports>/<date>/<flow>.json              the report of libredi compare --json, or of libredi
                                            compare-edifact --json
  <reports>/<date>/summary.json, summary.md
                                            each flow's counts, the rules and their reasons, and
                                            the working days in a row without a difference

The files of a day are those of the folder <ours>/<date>/ (or <theirs>/<date>/) when there is one,
else the files of <ours> (or <theirs>) last modified on that day, in the time zone of the pilot
file. What the folder of a day holds and is not a file (a subfolder, a hidden file), or a file of
that day next to the folder, is not compared, and counted in the summary. Run it again for a day to
compare it again: its reports are replaced; the days after keep their count until they are compared
again.

What was not compared is never identical. A working day is not clean while a flow has nothing to
compare on either side (no file, or no message of its types) and the pilot file does not say why,
for that day (quiet) or for the flow (mayBeEmpty); while an entry of the day is no file to compare;
while the day is not over; and while a folder holds messages of a type that no flow compares
(notCompared says why not).

Options:
  --date <YYYY-MM-DD>   The day. Default: yesterday, in the time zone of the pilot file.
  --json                Write the summary as JSON instead of text.
  -h, --help            Show this help.

Exit status: 0 when every flow is identical, or has nothing to compare as expected, 1 when one
differs, or when something was not compared and nobody said why, 2 on a usage error, 3 when the
pilot file cannot be read or a flow could not be compared (its summary says why), 4 when the reports
cannot be written or another run compares the same day (<reports>/.run-<date>/, which a killed run
leaves behind: remove it).

${PILOT_FILE}`;

const DIFFERENCES_USAGE = `Usage: libredi pilot differences <pilot.yaml> [--all | --yaml | --json]

Lists the differences of every day of the pilot that are not settled, by flow and by place, with
what each lacks. A difference is settled when the log of differences (\`log\` in the pilot file)
explains it: fixed, and gone from the comparison of its day, which has its message on both sides; or
accepted, with a reason, its author, and someone else who agreed. What it prints holds values of the
files: real data.

The log is a YAML list. An entry explains the differences that it names, and no other: the id of a
difference changes with its values.

  - ids: [d-0123456789ab]
    category: provider      # libredi, provider, convention, timing or open
    reason: the provider rounds the tax of each line, the order has three decimals
    author: A. Example
    agreedBy: B. Example

Options:
  --all       List every difference, not the first five of each place.
  --yaml      Write the entries to fill in, and add to the log, for those that are not in it.
  --json      Write them as JSON.
  -h, --help  Show this help.

Exit status: 0 when every difference is settled, 1 when some are not, 2 on a usage error, 3 when the
pilot file or the log cannot be read, 4 when the reports cannot be.
`;

const REPORT_USAGE = `Usage: libredi pilot report <pilot.yaml> [--until <YYYY-MM-DD>] [--outside]
                            [--json]

Computes each exit criterion of the pilot (docs/pilot-exit-criteria.md) from what
\`libredi pilot day\` recorded and from the log of differences, and says whether it is met, why not,
and which files show it. What cannot be established is not met. The folders of both sides are listed
again: a file that no day was compared with is said. It is written in <reports>/end/: report.md and
report.json, for the private environment, and outside.md, which holds counts and no name, for an
issue.

Options:
  --until <YYYY-MM-DD>  The last day of the pilot. Default: the last one that was compared.
  --outside             Print what may leave the private environment, instead of the whole report.
  --json                Print the report as JSON.
  -h, --help            Show this help.

Exit status: 0 when every criterion is met, 1 while one is not, 2 on a usage error, 3 when the pilot
file, the log or a folder it names cannot be read, 4 when a report cannot be read or written.
`;

const flag = { type: "boolean", default: false } as const;
const COMMANDS = {
  day: { usage: DAY_USAGE, options: { date: { type: "string" }, json: flag } },
  differences: { usage: DIFFERENCES_USAGE, options: { all: flag, yaml: flag, json: flag } },
  report: {
    usage: REPORT_USAGE,
    options: { until: { type: "string" }, outside: flag, json: flag },
  },
} as const;

/** `libredi pilot day`: compares a day, by default the one before `now`. */
async function dayCommand(
  pilot: Pilot,
  options: { readonly date?: string; readonly json: boolean },
  context: CliContext,
  now: Date,
): Promise<number> {
  const day = options.date ?? previous(dayOf(now, pilot.timeZone));
  let summary: DaySummary;
  try {
    summary = await compareDay(pilot, day, context, now);
  } catch (error) {
    context.stderr(
      error instanceof PilotBusy
        ? `libredi pilot day: ${error.message}\n`
        : `libredi pilot day: the reports of ${day} cannot be written: ${reason(error)}\n`,
    );
    return EXIT.failed;
  }
  await context.stdout(
    options.json ? `${JSON.stringify(summary, null, 2)}\n` : summaryText(summary),
  );
  return exitOf(summary);
}

/** `libredi pilot <command>`. The arguments are those after `pilot`. Returns the exit status. */
export async function pilotCommand(
  argv: readonly string[],
  context: CliContext,
  now: () => Date = context.now ?? (() => new Date()),
): Promise<number> {
  const [name, ...rest] = argv;
  if (name === "-h" || name === "--help" || name === "help") {
    await context.stdout(PILOT_USAGE);
    return EXIT.ok;
  }
  if (name === undefined || !Object.hasOwn(COMMANDS, name)) {
    const what = name === undefined ? "a command is needed" : `unknown command "${name}"`;
    context.stderr(`libredi pilot: ${what}\n\n${PILOT_USAGE}`);
    return EXIT.usage;
  }
  const command = name as keyof typeof COMMANDS;
  const { usage, options } = COMMANDS[command];
  const wrong = (message: string) => {
    context.stderr(`libredi pilot ${command}: ${message}\n\n${usage}`);
    return EXIT.usage;
  };
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { ...options, help: { type: "boolean", short: "h", default: false } },
    });
    positionals = parsed.positionals;
    // Each option of each command is a text or a flag.
    values = parsed.values as typeof values;
  } catch (error) {
    return wrong(reason(error));
  }
  if (values["help"] === true) {
    await context.stdout(usage);
    return EXIT.ok;
  }
  const [path, ...others] = positionals;
  if (path === undefined || others.length > 0) return wrong("one pilot file is needed");
  for (const option of ["date", "until"]) {
    const day = values[option];
    if (typeof day === "string" && !isDay(day)) {
      return wrong(`--${option} is a day such as 2030-10-15`);
    }
  }
  const on = (option: string) => values[option] === true;
  // The JSON has everything: never the two together, for who means to paste what is printed.
  if (on("outside") && on("json")) return wrong("--outside is a text: not with --json");
  const day = (option: string) =>
    typeof values[option] === "string" ? { [option]: values[option] } : {};
  try {
    const pilot = await readPilot(resolve(context.cwd ?? process.cwd(), path));
    if (command === "day") {
      return await dayCommand(pilot, { ...day("date"), json: on("json") }, context, now());
    }
    return command === "differences"
      ? await differencesCommand(
          pilot,
          { all: on("all"), yaml: on("yaml"), json: on("json") },
          context,
        )
      : await reportCommand(
          pilot,
          { ...day("until"), outside: on("outside"), json: on("json") },
          context,
          now(),
        );
  } catch (error) {
    context.stderr(`libredi pilot ${command}: ${reason(error)}\n`);
    return error instanceof PilotError ? EXIT.unreadable : EXIT.failed;
  }
}
