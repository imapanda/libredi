import type { Dice } from "./dice.ts";

/*
 * What can go wrong, and when. Every call that leaves a process (a statement, a file written, an
 * HTTP request) is a place where one fault can strike; the plan of the run says which.
 */

export const FAULT_KINDS = [
  /** The process that calls dies before its call leaves. */
  "crash",
  /** The process that calls dies once the call is done, before it hears of it. */
  "crash-after",
  /** The connection fails and the call never arrives. */
  "lost-call",
  /** The call is done, then the connection fails: the caller gets an error for what happened. */
  "lost-answer",
  /** The other side answers an error and does nothing. */
  "refused",
  /** The other side answers an error to every call for `ms`: a disk that is full, a restart. */
  "outage",
  /** The call, or its answer, takes `ms` longer. */
  "slow",
  /** The whole process that calls stops for `ms`, then goes on as if nothing had happened. */
  "pause",
  /** The clock of the process that calls jumps by `ms`, forward or back. */
  "clock",
  /** The process that calls is asked to stop (SIGTERM), as in an upgrade, then starts again. */
  "stop",
  /** The clock of the database jumps by `ms`, forward or back. */
  "database-clock",
  /** The database restarts: every connection fails, what was not committed is undone. */
  "database-restart",
] as const;

export type FaultKind = (typeof FAULT_KINDS)[number];

/** One fault of a run: the address of the call it strikes, and how long, for those that last. */
export interface Fault {
  readonly at: string;
  readonly kind: FaultKind;
  readonly ms: number;
}

/** Decides the fault of each call, and keeps those that struck. */
export interface FaultPlan {
  readonly struck: readonly Fault[];
  /** The fault of the call at `address`, one of `possible`, or none. `now` is in ms of the run. */
  strike(address: string, possible: readonly FaultKind[], now: number): Fault | undefined;
}

export interface FaultProfile {
  /** The kinds of fault of this run. Few at a time: a run with all of them only shows crashes. */
  readonly kinds: readonly FaultKind[];
  /** The chance that a call is struck. */
  readonly rate: number;
  /** The most faults of a run: bounded, so that no message runs out of its attempts. */
  readonly most: number;
  /** No fault after this moment of the run, in ms: what is left must then finish. */
  readonly untilMs: number;
}

/** Long enough to outlast a lease (30 and 60 s), a request (30 and 60 s) or neither. */
const LASTS = [2_000, 20_000, 40_000, 70_000, 150_000];
/** From a part of a transaction to several retries of a job. */
const OUTAGES = [5, 50, 1_000, 10_000, 120_000];
const JUMPS = [5_000, 65_000, 600_000, 10_800_000];

/** Faults drawn from the seed. */
export function randomFaults(dice: Dice, profile: FaultProfile): FaultPlan {
  const struck: Fault[] = [];
  return {
    struck,
    strike(address, possible, now) {
      if (struck.length >= profile.most || now > profile.untilMs) return undefined;
      if (!dice.chance(`fault? ${address}`, profile.rate)) return undefined;
      const kinds = possible.filter((kind) => profile.kinds.includes(kind));
      if (kinds.length === 0) return undefined;
      const kind = dice.pick(`fault ${address}`, kinds);
      const fault: Fault = { at: address, kind, ms: lasting(dice, address, kind) };
      struck.push(fault);
      return fault;
    },
  };
}

function lasting(dice: Dice, address: string, kind: FaultKind): number {
  if (kind === "slow" || kind === "pause") {
    return dice.pick(`lasts ${address}`, LASTS) + dice.between(`lasts more ${address}`, 0, 5_000);
  }
  if (kind === "outage") {
    return dice.pick(`outage ${address}`, OUTAGES) * (1 + dice.roll(`outage more ${address}`));
  }
  if (kind === "clock" || kind === "database-clock") {
    return dice.pick(`jump ${address}`, JUMPS) * (dice.chance(`back ${address}`, 0.5) ? -1 : 1);
  }
  return 0;
}

/** The faults given, and no other: a run played again, or made smaller. */
export function scriptedFaults(faults: readonly Fault[]): FaultPlan {
  const struck: Fault[] = [];
  const byAddress = new Map(faults.map((fault) => [fault.at, fault]));
  return {
    struck,
    strike(address, possible) {
      const fault = byAddress.get(address);
      if (fault === undefined || !possible.includes(fault.kind)) return undefined;
      struck.push(fault);
      return fault;
    },
  };
}
