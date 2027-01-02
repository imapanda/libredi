import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import zlib from "node:zlib";

/*
 * The code under test reads the time, sets timers and draws random numbers through the globals of
 * JavaScript and a few modules of Node.js. During a run these are the simulation's: nothing of the
 * code under test needs to change for it, and nothing in a run depends on the machine it runs on.
 */

/** What the globals of a run answer. */
export interface VirtualGlobals {
  /** The time of the clock of the process that asks, in milliseconds since 1970. */
  readonly now: () => number;
  /** The milliseconds since the run began, which no clock that jumps changes. */
  readonly elapsed: () => number;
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
  performanceNow: performance.now,
  abortAfter: AbortSignal.timeout,
  randomBytes: crypto.randomBytes,
  randomUUID: crypto.randomUUID,
};

/** The timers of Node.js, for the simulation itself. */
export const realSetImmediate = globalThis.setImmediate;
/** Milliseconds of the machine, for the time a run takes. */
export const realNow = (): number => real.Date.now();

/*
 * What the code under test takes from a module as it loads (`promisify(deflateRaw)`) cannot be
 * replaced later. These functions are wrapped once, here, before that code is loaded: in a run they
 * are the simulation's, and out of one Node.js's own. So this module is the first that a program
 * loads (`setupFiles` of vitest.config.ts, for the tests): loaded after the worker, it would leave
 * it the compressions of Node.js, which end when other threads do, and no run would be the same.
 */
let running: VirtualGlobals | undefined;

/** The compressions of node:zlib work on other threads, and end when they can: here, at once. */
const COMPRESSIONS = ["deflate", "deflateRaw", "gzip", "inflate", "inflateRaw", "gunzip"] as const;
type Callback = (error: Error | null, result?: Buffer) => void;
for (const name of COMPRESSIONS) {
  const usual = zlib[name] as (...args: unknown[]) => void;
  const atOnce = zlib[`${name}Sync`] as (...args: unknown[]) => Buffer;
  const wrapped = (...args: unknown[]): void => {
    if (running === undefined) {
      usual(...args);
      return;
    }
    const callback = args.pop() as Callback;
    try {
      const result = atOnce(...args);
      queueMicrotask(() => callback(null, result));
    } catch (error) {
      queueMicrotask(() => callback(error as Error));
    }
  };
  Object.assign(zlib, { [name]: wrapped });
}

const sleepForReal = timers.setTimeout;
Object.assign(timers, {
  setTimeout: (delay?: number, value?: unknown, options: { signal?: AbortSignal } = {}) => {
    const virtual = running;
    if (virtual === undefined) return sleepForReal(delay, value, options);
    return new Promise((resolve, reject) => {
      const { signal } = options;
      const abort = () => {
        virtual.clearTimer(timer);
        reject(new DOMException("The operation was aborted", "AbortError"));
      };
      const timer = virtual.setTimer(
        () => {
          signal?.removeEventListener("abort", abort);
          resolve(value);
        },
        Number(delay) || 0,
        false,
      );
      if (signal?.aborted === true) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  },
});
syncBuiltinESMExports();

/** Puts the virtual globals in place, and gives back what removes them. One run at a time. */
export function installGlobals(virtual: VirtualGlobals): () => void {
  if (running !== undefined) throw new Error("another simulation is running");
  running = virtual;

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
      virtual.setTimer(() => callback(...args), Math.max(0, Number(delay) || 0), repeat);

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
  performance.now = virtual.elapsed;
  AbortSignal.timeout = (delay) => {
    const controller = new AbortController();
    const expired = () =>
      new DOMException("The operation was aborted due to timeout", "TimeoutError");
    virtual.setTimer(() => controller.abort(expired()), delay, false);
    return controller.signal;
  };
  // The named imports of a built-in module (`import { randomBytes } from "node:crypto"`) follow
  // its default export once it is synchronised.
  Object.assign(crypto, { randomBytes: bytes, randomUUID: uuid });
  syncBuiltinESMExports();

  return () => {
    running = undefined;
    globalThis.Date = real.Date;
    globalThis.setTimeout = real.setTimeout;
    globalThis.setInterval = real.setInterval;
    globalThis.clearTimeout = real.clearTimeout;
    globalThis.clearInterval = real.clearInterval;
    Math.random = real.random;
    performance.now = real.performanceNow;
    AbortSignal.timeout = real.abortAfter;
    Object.assign(crypto, { randomBytes: real.randomBytes, randomUUID: real.randomUUID });
    syncBuiltinESMExports();
  };
}
