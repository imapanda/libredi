import { readdir } from "node:fs/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

/*
 * What a process holds, for the tests that run a service for a long time while what it uses fails
 * (docs/failure-modes.md): a service that forgets a timer, a socket or a listener at each failure
 * works for days, then stops.
 */

/** What a process holds once what nothing uses any more is gone: what a leak makes grow. */
export interface Held {
  /** Memory in use on the heap, in MiB. */
  readonly heapMb: number;
  /** What keeps the event loop busy, by kind: sockets, timers, requests under way. */
  readonly resources: Readonly<Record<string, number>>;
  /** Open files and sockets; 0 where the system does not say. */
  readonly descriptors: number;
}

let collect: (() => void) | undefined;

/** Collects the garbage, then counts. */
export async function held(): Promise<Held> {
  if (collect === undefined) {
    setFlagsFromString("--expose-gc");
    collect = runInNewContext("gc") as () => void;
  }
  // More than once, with the event loop in between: what a finalizer lets go is collected next time.
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    collect();
  }
  const resources: Record<string, number> = {};
  for (const kind of process.getActiveResourcesInfo()) {
    resources[kind] = (resources[kind] ?? 0) + 1;
  }
  return {
    heapMb: process.memoryUsage().heapUsed / 1024 / 1024,
    resources,
    descriptors: await readdir("/proc/self/fd").then(
      (names) => names.length,
      () => 0,
    ),
  };
}

/** Numbers between 0 and 1 that are the same for the same seed, so that a run can be made again. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** How many times longer than usual the long runs last: `LIBREDI_LONG_RUN`, 1 by default. */
export const longRuns = Math.max(1, Math.trunc(Number(process.env["LIBREDI_LONG_RUN"])) || 1);
