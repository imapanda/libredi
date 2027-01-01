#!/usr/bin/env node
/*
 * Fills the scratch database of LIBREDI_DATABASE_URL with a year of invented traffic (seed.ts):
 *
 *   LIBREDI_DATABASE_URL=postgres://libredi:...@localhost:5432/scratch \
 *     pnpm --filter @libredi/db seed --messages 2000000
 *
 * Options: --messages, --days, --partners, --until (ISO 8601), --seed, --stop-after (minutes).
 */
import { parseArgs } from "node:util";
import { SeedError, seedYear } from "./seed.ts";

const USAGE =
  "usage: LIBREDI_DATABASE_URL=... seed [--messages 2000000] [--days 365] [--partners 200] [--until <ISO 8601>] [--seed 1] [--stop-after <minutes>]\n";

/** A whole number as it is written in digits: `Number("")` is 0, and would seed nothing. */
function whole(name: string, text: string): number {
  if (!/^[0-9]{1,12}$/.test(text)) throw new Error(`--${name} takes a whole number, not "${text}"`);
  return Number(text);
}

function options() {
  const { values } = parseArgs({
    // pnpm run hands over the -- that separates its own options.
    args: process.argv.slice(2).filter((argument) => argument !== "--"),
    options: {
      messages: { type: "string", default: "2000000" },
      days: { type: "string", default: "365" },
      partners: { type: "string", default: "200" },
      until: { type: "string" },
      seed: { type: "string", default: "1" },
      "stop-after": { type: "string" },
    },
  });
  const until = values.until === undefined ? undefined : new Date(values.until);
  if (Number.isNaN(until?.getTime())) {
    throw new Error(`--until takes an ISO 8601 date, not "${values.until}"`);
  }
  const stopAfter = values["stop-after"];
  return {
    messages: whole("messages", values.messages),
    days: whole("days", values.days),
    partners: whole("partners", values.partners),
    seed: whole("seed", values.seed),
    ...(until === undefined ? {} : { until }),
    ...(stopAfter === undefined ? {} : { stopAfterMs: whole("stop-after", stopAfter) * 60_000 }),
  };
}

const url = process.env["LIBREDI_DATABASE_URL"] ?? "";
let chosen: ReturnType<typeof options>;
try {
  if (url === "") throw new Error("set LIBREDI_DATABASE_URL to the scratch database to fill");
  chosen = options();
} catch (error) {
  process.stderr.write(`seed: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  process.exit(2);
}
try {
  const started = Date.now();
  const result = await seedYear(url, {
    ...chosen,
    onDay: (filled, days) => {
      if (filled % 30 === 0 || filled === days) {
        const seconds = Math.round((Date.now() - started) / 1000);
        process.stdout.write(`${filled} of ${days} days filled (${seconds} s)\n`);
      }
    },
  });
  if (!result.complete) {
    process.stdout.write("stopped: run the same command again to go on\n");
  }
  for (const { constraint, rows } of result.orphans) {
    process.stderr.write(`seed: ${rows} rows break the foreign key ${constraint}\n`);
    process.exitCode = 1;
  }
} catch (error) {
  process.stderr.write(`seed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof SeedError ? 1 : 3;
}
