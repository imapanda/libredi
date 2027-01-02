import { realNow } from "./core/globals.ts";
import { planOf, type RunOptions, type RunResult, simulate } from "./simulate.ts";

/** What many runs came to. */
export interface Exploration {
  readonly runs: number;
  readonly failed: readonly RunResult[];
  /** What the runs did, added up: calls, faults, retries, deadlocks... */
  readonly counts: ReadonlyMap<string, number>;
  readonly simulatedMs: number;
  readonly tookMs: number;
}

export interface ExploreOptions extends RunOptions {
  readonly from: number;
  readonly runs: number;
  /** Starts no other run after this many ms of the machine, whatever is left. */
  readonly withinMs?: number;
  /** Stops after this many failures. Default: 1. */
  readonly mostFailures?: number;
}

/** Plays the seeds from `from` on, one after the other. */
export async function explore(options: ExploreOptions): Promise<Exploration> {
  const started = realNow();
  const counts = new Map<string, number>();
  const failed: RunResult[] = [];
  let simulatedMs = 0;
  let runs = 0;
  while (runs < options.runs && failed.length < (options.mostFailures ?? 1)) {
    if (realNow() - started > (options.withinMs ?? Number.POSITIVE_INFINITY)) break;
    const result = await simulate(planOf(options.from + runs), options);
    runs++;
    simulatedMs += result.simulatedMs;
    for (const [what, count] of result.counts) counts.set(what, (counts.get(what) ?? 0) + count);
    if (result.violation !== undefined) failed.push(result);
  }
  return { runs, failed, counts, simulatedMs, tookMs: realNow() - started };
}
