import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type CliContext, EXIT } from "./context.ts";
import { compareDay, type DaySummary, exitOf, PilotBusy, summaryText } from "./pilot-day.ts";
import { dayOf, isDay, previous } from "./pilot-days.ts";
import { type Pilot, PilotError, readPilot } from "./pilot-file.ts";
import { reason } from "./plain.ts";

/*
 * `libredi pilot`: the shadow pilot (#159, docs/pilot.md), from the comparison of each morning
 * (pilot-day.ts) with the rules of the pilot file (pilot-file.ts).
 */

export const PILOT_USAGE = `Usage: libredi pilot day <pilot.yaml> [--date <YYYY-MM-DD>] [--json]

Compares the files that Libredi and the EDI provider wrote on one day, for each flow of the pilot
file (ERP files, or EDIFACT messages), and writes the reports of the day
(docs/pilot-exit-criteria.md):

  <reports>/<date>/<flow>/ours/, theirs/    the files of the day, as they were compared
  <reports>/<date>/<flow>.json              the report of libredi compare --json, or of libredi
                                            compare-edifact --json
  <reports>/<date>/summary.json, summary.md
                                            each flow's counts, the rules and their reasons, and
                                            the working days in a row without a difference

The files of a day are those of the folder <ours>/<date>/ (or <theirs>/<date>/) when there is
one, else the files of <ours> (or <theirs>) last modified on that day, in the time zone of the
pilot file. What the folder of a day holds and is not a file (a subfolder, a hidden file) is not
compared, and counted in the summary. Run it again for a day to compare it again: its reports are
replaced; the days after keep their count until they are compared again.

What was not compared is never identical. A working day is not clean while a flow has nothing to
compare on either side (no file, or no message of its types) and the pilot file does not say why,
for that day (quiet) or for the flow (mayBeEmpty); while an entry of the day is no file to compare;
and while a folder holds messages of a type that no flow compares (notCompared says why not).

Options:
  --date <YYYY-MM-DD>   The day. Default: yesterday, in the time zone of the pilot file.
  --json                Write the summary as JSON instead of text.
  -h, --help            Show this help.

The pilot file (YAML; paths are relative to it):

  reports: reports              # where the reports go
  timeZone: Europe/Paris        # which day a file belongs to (default UTC)
  quiet:                        # optional: days on which no flow needs files, each with its reason
    - { date: 2030-12-25, reason: a public holiday }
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

Exit status: 0 when every flow is identical, or has nothing to compare as expected, 1 when one
differs, or when something was not compared and nobody said why, 2 on a usage error, 3 when the
pilot file cannot be read or a flow could not be compared (its summary says why), 4 when the reports
cannot be written or another run compares the same day (<reports>/.run-<date>/, which a killed run
leaves behind: remove it).
`;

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
  return exitOf(summary);
}
