import type { RunResult } from "./simulate.ts";

/*
 * A failed run in words: the promise that is broken, what it takes to break it, and what happened,
 * line by line.
 */

const seconds = (ms: number): string => (ms / 1000).toFixed(3).padStart(10);

/** The lines of the tables that say little beside the change of state they go with. */
const MINOR = /^ {2}(api\.|archive_objects_pkey|pgmq\.notify|messages_|interchanges_)/;

export function traceOf(result: RunResult): string[] {
  return result.trace
    .filter((line) => !MINOR.test(line.text))
    .map((line) => `${seconds(line.at)}  ${line.process.padEnd(18)} ${line.text}`);
}

export function report(found: RunResult, smallest: RunResult): string {
  const { plan, violation, faults } = smallest;
  return [
    `Seed ${found.plan.seed} breaks ${violation?.invariant}: ${violation?.message}`,
    "",
    `With ${plan.workers} worker(s) of ${plan.workerConcurrency} consumer(s), ${plan.apis} api(s), ${plan.connectors} connectors, files ${plan.files.join(", ")}, and ${faults.length === 0 ? "no fault" : "these faults"}:`,
    ...faults.map((fault) => `  ${fault.kind} ${Math.round(fault.ms)} ms at ${fault.at}`),
    "",
    ...traceOf(smallest),
    "",
    `Play it again:   node packages/simulation/src/main.ts --seed ${found.plan.seed}`,
    `The smaller one: node packages/simulation/src/main.ts --plan '${JSON.stringify(plan)}'`,
  ].join("\n");
}
