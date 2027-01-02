#!/usr/bin/env node
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { RegistryView } from "@libredi/edifact";
import { addDays, dayOf, isDay, weekdayOf } from "../pilot-days.ts";
import { run } from "../run.ts";
import { layOut } from "./rehearse.ts";

/*
 * A rehearsal of the pilot by hand, on the machine of the pilot before any real file (docs/pilot.md,
 * "Rehearse the pilot"): lays it out in an empty folder, compares every day, and prints the report.
 */

const USAGE = `Usage: pnpm --filter @libredi/cli rehearse <folder> --registry <folder> [options]

Rehearses the shadow pilot on fictitious files: lays out a pilot in an empty folder outside any Git
checkout, with Libredi's side made by its own engine and the provider's by a second implementation,
compares every day, and prints the differences left to explain and the report.

Options:
  --registry <folder>   The registries built by \`libredi registry build\`, D.96A among them.
  --start <YYYY-MM-DD>  The first day, a Monday for the best. Default: the last Monday for which
                        every day is over.
  --days <n>            How many days. Default: 28.
  --customers <n>       Default: 3.
  --orders <n>          Orders a day from each customer. Default: 3.
  --clean               Without the two mistakes of the provider.
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    registry: { type: "string" },
    start: { type: "string" },
    days: { type: "string", default: "28" },
    customers: { type: "string", default: "3" },
    orders: { type: "string", default: "3" },
    clean: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
const count = (text: string) => (/^[1-9][0-9]{0,2}$/.test(text) ? Number(text) : Number.NaN);
const [days, customers, orders] = [values.days, values.customers, values.orders].map(count);
if (
  values.help ||
  positionals.length !== 1 ||
  values.registry === undefined ||
  (values.start !== undefined && !isDay(values.start)) ||
  !(days && customers && orders)
) {
  process.stderr.write(USAGE);
  process.exit(values.help ? 0 : 2);
}

/** The last Monday that is this many days before today, or more. */
function lastMonday(before: number): string {
  let day = addDays(dayOf(new Date(), "Europe/Paris"), -before);
  while (weekdayOf(day) !== "monday") day = addDays(day, -1);
  return day;
}
const start = values.start ?? lastMonday(days);

const from = process.env["INIT_CWD"] ?? process.cwd();
const folder = resolve(from, positionals[0] as string);
const registry = resolve(from, values.registry);
await mkdir(folder, { recursive: true });
if ((await readdir(folder)).length > 0) {
  process.stderr.write(`${folder} is not empty: a rehearsal starts from an empty folder\n`);
  process.exit(2);
}
const views = await Promise.all(
  (await readdir(registry))
    .filter((name) => name.endsWith(".json"))
    .map(async (name) => JSON.parse(await readFile(join(registry, name), "utf8")) as RegistryView),
);
const { mistakes } = await layOut({
  folder,
  registry,
  views,
  start,
  days,
  customers,
  orders,
  mistakes: (all) =>
    values.clean
      ? {}
      : { order: all[3]?.orders[0]?.number ?? "", invoice: all[9]?.invoices[0]?.number ?? "" },
});
const quiet = {
  env: {},
  cwd: folder,
  stdout: () => {},
  stderr: (t: string) => process.stderr.write(t),
};
const print = { ...quiet, stdout: (text: string) => void process.stdout.write(text) };
for (let i = 0; i < days; i++) {
  await run(["pilot", "day", "pilot.yaml", "--date", addDays(start, i)], quiet);
}
process.stdout.write(`The provider was made wrong on: ${JSON.stringify(mistakes)}\n\n`);
await run(["pilot", "differences", "pilot.yaml"], print);
process.stdout.write("\n");
process.exitCode = await run(["pilot", "report", "pilot.yaml"], print);
