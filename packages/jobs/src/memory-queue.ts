import type { Claim, ClaimedJob, JobQueue, QueueStats } from "./queue.ts";

export interface MemoryQueueOptions {
  /** The clock, in milliseconds since the epoch. A test gives its own, so that a lease runs out without waiting. */
  readonly now?: () => number;
}

export interface DeadLetter {
  readonly id: string;
  readonly message: unknown;
  readonly reason: string;
  readonly attempts: number;
}

export interface MemoryQueue extends JobQueue {
  /** What was given up on in a queue. */
  deadLetters(queue: string): readonly DeadLetter[];
}

interface Entry {
  readonly id: string;
  readonly message: unknown;
  readonly enqueuedAt: number;
  /** From this time on the job can be claimed. */
  visibleAt: number;
  attempts: number;
  /** Set while a claim holds the job. */
  claimed: boolean;
}

interface Named {
  entries: Entry[];
  dead: DeadLetter[];
}

/** A queue in the memory of the process: everything is lost with it. */
export function createMemoryQueue(options: MemoryQueueOptions = {}): MemoryQueue {
  const now = options.now ?? Date.now;
  const queues = new Map<string, Named>();
  let nextId = 1;

  const named = (name: string): Named => {
    let found = queues.get(name);
    if (found === undefined) {
      found = { entries: [], dead: [] };
      queues.set(name, found);
    }
    return found;
  };

  /** The entry that this claim still holds, if any. */
  const held = (claim: Claim): Entry | undefined => {
    const entry = queues.get(claim.queue)?.entries.find((candidate) => candidate.id === claim.id);
    return entry !== undefined && entry.attempts === claim.attempt ? entry : undefined;
  };

  return {
    async send(queue, message, sendOptions = {}) {
      const id = String(nextId++);
      const at = now();
      named(queue).entries.push({
        id,
        message,
        enqueuedAt: at,
        visibleAt: at + (sendOptions.delayMs ?? 0),
        attempts: 0,
        claimed: false,
      });
      return id;
    },

    async claim(queue, claimOptions) {
      const at = now();
      const claimed: ClaimedJob[] = [];
      for (const entry of named(queue).entries) {
        if (claimed.length >= claimOptions.limit) break;
        if (entry.visibleAt > at) continue;
        entry.attempts += 1;
        entry.claimed = true;
        entry.visibleAt = at + claimOptions.leaseMs;
        claimed.push({
          queue,
          id: entry.id,
          attempt: entry.attempts,
          message: entry.message,
          enqueuedAt: new Date(entry.enqueuedAt),
          leaseEndsAt: new Date(entry.visibleAt),
        });
      }
      return claimed;
    },

    async extend(claim, leaseMs) {
      const entry = held(claim);
      if (entry === undefined) return false;
      entry.visibleAt = now() + leaseMs;
      return true;
    },

    async complete(claim) {
      const entry = held(claim);
      if (entry === undefined) return false;
      const target = named(claim.queue);
      target.entries = target.entries.filter((candidate) => candidate !== entry);
      return true;
    },

    async release(claim, releaseOptions = {}) {
      const entry = held(claim);
      if (entry === undefined) return false;
      entry.claimed = false;
      entry.visibleAt = now() + (releaseOptions.delayMs ?? 0);
      return true;
    },

    async deadLetter(claim, reason) {
      const entry = held(claim);
      if (entry === undefined) return false;
      const target = named(claim.queue);
      target.entries = target.entries.filter((candidate) => candidate !== entry);
      target.dead.push({ id: entry.id, message: entry.message, reason, attempts: entry.attempts });
      return true;
    },

    async stats(queue): Promise<QueueStats> {
      const at = now();
      const target = named(queue);
      const ready = target.entries.filter((entry) => entry.visibleAt <= at);
      const inFlight = target.entries.filter((entry) => entry.claimed && entry.visibleAt > at);
      const oldest = ready.reduce(
        (least, entry) => Math.min(least, entry.enqueuedAt),
        Number.POSITIVE_INFINITY,
      );
      return {
        depth: ready.length,
        inFlight: inFlight.length,
        oldestAgeSeconds: ready.length === 0 ? 0 : Math.max(0, (at - oldest) / 1000),
        deadLettered: target.dead.length,
      };
    },

    deadLetters: (queue) => [...named(queue).dead],
  };
}
