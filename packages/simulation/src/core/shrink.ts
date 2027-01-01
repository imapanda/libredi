import type { Fault } from "./faults.ts";

/*
 * Makes a failing run smaller: the same seed with fewer faults. Since each decision of a run is
 * drawn from its own address, the rest of the run stays close to what it was.
 */

/**
 * The fewest faults found for which `fails` still says true: halves of the list are left out while
 * that is enough, then smaller parts, then one fault at a time. `fails` is asked `most` times at
 * most. The result may not be the smallest there is, but no single fault of it can be left out
 * (unless the budget ran out).
 */
export async function fewestFaults(
  faults: readonly Fault[],
  fails: (faults: readonly Fault[]) => Promise<boolean>,
  most = 200,
): Promise<readonly Fault[]> {
  let asked = 0;
  const stillFails = async (some: readonly Fault[]) => ++asked <= most && (await fails(some));
  let kept = faults;
  if (kept.length > 0 && (await stillFails([]))) return [];
  for (let size = Math.ceil(kept.length / 2); size >= 1; size = size === 1 ? 0 : size >> 1) {
    for (let at = 0; at < kept.length && asked <= most; ) {
      const without = [...kept.slice(0, at), ...kept.slice(at + size)];
      if (without.length < kept.length && without.length > 0 && (await stillFails(without))) {
        kept = without;
      } else {
        at += size;
      }
    }
  }
  return kept;
}
