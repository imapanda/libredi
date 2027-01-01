import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

/*
 * The code under test reads the time, sets timers and draws random numbers through the globals of
 * JavaScript and `node:crypto`. During a run these are the simulation's: nothing of the code under
 * test needs to change for it, and nothing in a run depends on the machine it runs on.
 */

/** What the globals of a run answer. */
export interface VirtualGlobals {
  /** The time of the clock of the process that asks, in milliseconds since 1970. */
  readonly now: () => number;
  readonly random: () => number;
  readonly setTimer: (callback: () => void, delayMs: number, repeat: boolean) => object;
  /** False for a timer that is not of the run. */
  readonly clearTimer: (timer: unknown) => boolean;
}

const real = {
  Date: globalThis.Date,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  random: Math.random,
  randomBytes: crypto.randomBytes,
  randomUUID: crypto.randomUUID,
};

/** The timers of Node.js, for the simulation itself. */
export const realSetImmediate = globalThis.setImmediate;
/** Milliseconds of the machine, for the time a run takes. */
export const realNow = (): number => real.Date.now();

/** Puts the virtual globals in place, and gives back what removes them. One run at a time. */
export function installGlobals(virtual: VirtualGlobals): () => void {
  if (globalThis.Date !== real.Date) throw new Error("another simulation is running");

  class VirtualDate extends real.Date {
    constructor(...args: unknown[]) {
      // `new Date()` is now; any other call is the usual one.
      super(...((args.length === 0 ? [virtual.now()] : args) as [number]));
    }
    static override now(): number {
      return virtual.now();
    }
    /** A date made before the run, or by Node.js itself, is a date too. */
    static override [Symbol.hasInstance](value: unknown): boolean {
      return Function.prototype[Symbol.hasInstance].call(real.Date, value);
    }
  }

  const timer =
    (repeat: boolean) =>
    (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
      virtual.setTimer(() => callback(...args), Math.max(0, Number(delay ?? 0)), repeat);

  const bytes = (size: number): Buffer => {
    const buffer = Buffer.alloc(size);
    for (let i = 0; i < size; i++) buffer[i] = Math.floor(virtual.random() * 256);
    return buffer;
  };
  const uuid = (): string => {
    const b = bytes(16);
    b[6] = 0x40 | ((b[6] ?? 0) & 0x0f);
    b[8] = 0x80 | ((b[8] ?? 0) & 0x3f);
    const hex = b.toString("hex");
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join("-");
  };

  globalThis.Date = VirtualDate as unknown as DateConstructor;
  globalThis.setTimeout = timer(false) as unknown as typeof setTimeout;
  globalThis.setInterval = timer(true) as unknown as typeof setInterval;
  // A timer set before the run is cleared for good.
  const clear = (timer: unknown) => {
    if (!virtual.clearTimer(timer)) real.clearTimeout(timer as NodeJS.Timeout | undefined);
  };
  globalThis.clearTimeout = clear as typeof clearTimeout;
  globalThis.clearInterval = clear as typeof clearInterval;
  Math.random = virtual.random;
  // The named imports of a built-in module (`import { randomBytes } from "node:crypto"`) follow
  // its default export once it is synchronised.
  Object.assign(crypto, { randomBytes: bytes, randomUUID: uuid });
  syncBuiltinESMExports();

  return () => {
    globalThis.Date = real.Date;
    globalThis.setTimeout = real.setTimeout;
    globalThis.setInterval = real.setInterval;
    globalThis.clearTimeout = real.clearTimeout;
    globalThis.clearInterval = real.clearInterval;
    Math.random = real.random;
    Object.assign(crypto, { randomBytes: real.randomBytes, randomUUID: real.randomUUID });
    syncBuiltinESMExports();
  };
}
