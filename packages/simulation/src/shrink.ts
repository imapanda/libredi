import type { Fault } from "./core/faults.ts";
import { type RunOptions, type RunPlan, type RunResult, simulate } from "./simulate.ts";

/*
 * Makes a failing run smaller, to be read by a person: the same seed with fewer faults, fewer files
 * and fewer replicas, as long as the same promise is broken. Since each decision of a run is drawn
 * from its own address (core/dice.ts), what is left stays close to what it was.
 */

/** Runs a shrinking may play. */
const MOST_RUNS = 300;
/** A run that does not settle is cut sooner than usual: it would be played for a day each time. */
const LIMIT_MS = 5 * 3_600_000;

/** Removes halves of a list, then smaller parts, then one item at a time, while `fails` holds. */
export async function fewest<T>(
  items: readonly T[],
  fails: (items: readonly T[]) => Promise<boolean>,
): Promise<readonly T[]> {
  let kept = items;
  for (let size = kept.length; size >= 1; size = size === 1 ? 0 : size >> 1) {
    for (let at = 0; at < kept.length; ) {
      const without = [...kept.slice(0, at), ...kept.slice(at + size)];
      if (await fails(without)) kept = without;
      else at += size;
    }
  }
  return kept;
}

/** The smallest plan found that breaks the same promise as `failed`, played with its trace. */
export async function shrink(failed: RunResult, options: RunOptions = {}): Promise<RunResult> {
  const invariant = failed.violation?.invariant;
  if (invariant === undefined) throw new Error("only a run that failed can be made smaller");
  let plan: RunPlan = { ...failed.plan, faults: failed.faults };
  let runs = 0;
  const fails = async (changed: Partial<RunPlan>): Promise<boolean> => {
    if (++runs > MOST_RUNS) return false;
    const result = await simulate({ ...plan, ...changed }, { limitMs: LIMIT_MS, ...options });
    return result.violation?.invariant === invariant;
  };
  const keep = async (changed: Partial<RunPlan>): Promise<void> => {
    if (await fails(changed)) plan = { ...plan, ...changed };
  };
  // Played from its faults rather than drawn again, it must fail the same way to be made smaller.
  if (!(await fails({}))) return simulate(failed.plan, { ...options, tracing: true });
  // Once the world is smaller, fewer files or faults may do: a second round finds them.
  for (let round = 0; round < 2; round++) {
    const files = await fewest(
      plan.files,
      async (some) => some.length > 0 && (await fails({ files: some })),
    );
    plan = { ...plan, files };
    const faults = await fewest(plan.faults as readonly Fault[], (some) => fails({ faults: some }));
    plan = { ...plan, faults };
    const sizes = ["workers", "workerConcurrency", "workerBatch", "apis", "connectors"] as const;
    for (const size of sizes) if (plan[size] > 1) await keep({ [size]: 1 });
    await keep({ latency: { usual: 1, tail: 1, tailChance: 0 } });
  }
  return simulate(plan, { ...options, tracing: true });
}
