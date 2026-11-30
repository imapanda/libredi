import type { Claim, ClaimedJob, JobQueue, QueueStats } from "./queue.ts";

/** Helpers of the tests: a clock that moves when it is told to, a promise to settle by hand, a queue that can be made to fail. */

export function fakeClock(start = 1_700_000_000_000) {
  let time = start;
  return {
    now: () => time,
    advance: async (ms: number): Promise<void> => {
      time += ms;
    },
  };
}

export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** What a test makes a queue do wrong, and what it counts. */
export interface Meddling {
  claims: number;
  extends: number;
  completes: number;
  releases: number;
  deadLetters: number;
  /** Called before each call of `extend`: its answer replaces the real one when it is a boolean. */
  onExtend?: () => boolean | undefined;
  /** Called before each `claim`: the claim waits for the promise, and fails if it rejects. */
  beforeClaim?: () => Promise<void> | undefined;
  /** Makes `release` fail. */
  failRelease?: boolean;
  /** Signals each call of `extend`, to let a test go on from what the consumer does, not from a delay. */
  extended?: () => void;
}

/** The queue, counted, and made to fail or wait as a test says. */
export function meddle(queue: JobQueue): { queue: JobQueue; meddling: Meddling } {
  const meddling: Meddling = { claims: 0, extends: 0, completes: 0, releases: 0, deadLetters: 0 };
  return {
    meddling,
    queue: {
      send: (name, message, options) => queue.send(name, message, options),
      async claim(name, options): Promise<ClaimedJob[]> {
        meddling.claims += 1;
        await meddling.beforeClaim?.();
        return queue.claim(name, options);
      },
      async extend(claim: Claim, leaseMs: number) {
        meddling.extends += 1;
        const forced = meddling.onExtend?.();
        const answer = forced ?? (await queue.extend(claim, leaseMs));
        meddling.extended?.();
        return answer;
      },
      async complete(claim) {
        meddling.completes += 1;
        return queue.complete(claim);
      },
      async release(claim, options) {
        meddling.releases += 1;
        if (meddling.failRelease) throw new Error("the queue does not answer");
        return queue.release(claim, options);
      },
      async deadLetter(claim, reason) {
        meddling.deadLetters += 1;
        return queue.deadLetter(claim, reason);
      },
      stats: (name): Promise<QueueStats> => queue.stats(name),
    },
  };
}
