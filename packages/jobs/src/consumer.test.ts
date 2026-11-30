import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Consumer,
  type ConsumerLogger,
  type ConsumerOptions,
  createConsumer,
  exponentialBackoff,
  type JobContext,
  PermanentJobError,
} from "./consumer.ts";
import { createMemoryQueue } from "./memory-queue.ts";
import type { ClaimedJob } from "./queue.ts";
import { type Deferred, deferred, fakeClock, meddle } from "./testing.ts";

const consumers: Consumer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(consumers.splice(0).map((consumer) => consumer.stop({ graceMs: 10 })));
});

function logs() {
  const lines: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
  const logger: ConsumerLogger = {
    info: (msg, fields = {}) => lines.push({ level: "info", msg, fields }),
    warn: (msg, fields = {}) => lines.push({ level: "warn", msg, fields }),
    error: (msg, fields = {}) => lines.push({ level: "error", msg, fields }),
  };
  return { lines, logger, said: (msg: string) => lines.filter((line) => line.msg === msg) };
}

/** A consumer that is stopped when the test is over. */
function consumer(options: ConsumerOptions): Consumer {
  const made = createConsumer({ pollMs: 5, ...options });
  consumers.push(made);
  return made;
}

const envelope = (n: number, extra: Record<string, unknown> = {}) => ({
  type: "message.parse",
  version: 1,
  messageId: `m-${n}`,
  ...extra,
});

describe("a consumer", () => {
  it("runs the jobs of its queues and completes them, and says what it was given", async () => {
    const clock = fakeClock();
    const queue = createMemoryQueue({ now: clock.now });
    await queue.send("parse", envelope(1));
    const seen = deferred<{ job: ClaimedJob; context: JobContext }>();
    const c = consumer({
      queue,
      queues: ["parse"],
      handler: async (job, context) => seen.resolve({ job, context }),
    });
    c.start();
    const { job, context } = await seen.promise;
    expect(job.message).toEqual(envelope(1));
    expect(context.attempt).toBe(1);
    expect(context.lastAttempt).toBe(false);
    expect(context.signal.aborted).toBe(false);
    expect(await c.stop()).toEqual({ finished: 1, released: 0 });
    expect(await queue.stats("parse")).toMatchObject({ depth: 0, inFlight: 0, deadLettered: 0 });
  });

  it("takes the queues in the order it is given, and never more jobs at once than its concurrency", async () => {
    const clock = fakeClock();
    const queue = createMemoryQueue({ now: clock.now });
    for (let i = 0; i < 4; i += 1) await queue.send("low", envelope(i));
    await queue.send("high", envelope(99));
    const order: string[] = [];
    let active = 0;
    let most = 0;
    const waiting: Deferred[] = [];
    const c = consumer({
      queue,
      queues: ["high", "low"],
      concurrency: 2,
      handler: async (job) => {
        order.push(`${job.queue}:${(job.message as { messageId: string }).messageId}`);
        active += 1;
        most = Math.max(most, active);
        const gate = deferred();
        waiting.push(gate);
        await gate.promise;
        active -= 1;
      },
    });
    c.start();
    // Every job waits at a gate. Open the oldest one, and wait for the consumer to fill its place.
    for (let opened = 0; opened < 5; opened += 1) {
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(opened));
      expect(active).toBeLessThanOrEqual(2);
      waiting[opened]?.resolve();
    }
    await c.stop();
    expect(most).toBe(2);
    expect(order[0]).toBe("high:m-99");
    expect(order).toHaveLength(5);
  });
});

describe("failures", () => {
  it("gives a failed job back after the backoff, and runs it again until it works", async () => {
    const clock = fakeClock();
    const log = logs();
    const queue = createMemoryQueue({ now: clock.now });
    await queue.send("parse", envelope(1));
    const attempts: number[] = [];
    const second = deferred();
    const third = deferred();
    const c = consumer({
      queue,
      queues: ["parse"],
      logger: log.logger,
      backoff: (attempt) => attempt * 1000,
      handler: async (job) => {
        attempts.push(job.attempt);
        if (job.attempt === 2) second.resolve();
        if (job.attempt === 3) third.resolve();
        if (job.attempt < 3) throw new Error(`failure ${job.attempt}`);
      },
    });
    c.start();
    // The first failure holds the job back for a second, as the backoff says, not before.
    await vi.waitFor(() => expect(log.said("job will be tried again")).toHaveLength(1));
    expect(log.said("job will be tried again")[0]?.fields).toMatchObject({
      attempt: 1,
      delayMs: 1000,
    });
    expect(attempts).toEqual([1]);
    await clock.advance(999);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(attempts).toEqual([1]);
    await clock.advance(2);
    await second.promise;
    await vi.waitFor(() => expect(log.said("job will be tried again")).toHaveLength(2));
    expect(log.said("job will be tried again")[1]?.fields).toMatchObject({
      attempt: 2,
      delayMs: 2000,
    });
    await clock.advance(2001);
    await third.promise;
    await c.stop();
    expect(attempts).toEqual([1, 2, 3]);
    expect(await queue.stats("parse")).toMatchObject({ depth: 0, inFlight: 0, deadLettered: 0 });
  });

  it("gives up on a job after its last attempt, and tells the handler when it is the last", async () => {
    const queue = createMemoryQueue();
    await queue.send("parse", envelope(1));
    const lasts: boolean[] = [];
    const log = logs();
    const c = consumer({
      queue,
      queues: ["parse"],
      maxAttempts: 3,
      backoff: () => 0,
      logger: log.logger,
      handler: async (_job, context) => {
        lasts.push(context.lastAttempt);
        throw new Error("never works");
      },
    });
    c.start();
    await vi.waitFor(() => expect(queue.deadLetters("parse")).toHaveLength(1));
    await c.stop();
    expect(lasts).toEqual([false, false, true]);
    expect(queue.deadLetters("parse")[0]).toMatchObject({ attempts: 3 });
    expect(queue.deadLetters("parse")[0]?.reason).toMatch(
      /3 attempts, the last failed: Error: never works/,
    );
    expect(log.said("job given up on")).toHaveLength(1);
  });

  it("gives up at once on a job that will never work", async () => {
    const queue = createMemoryQueue();
    await queue.send("parse", envelope(1));
    const attempts: number[] = [];
    const c = consumer({
      queue,
      queues: ["parse"],
      handler: async (job) => {
        attempts.push(job.attempt);
        throw new PermanentJobError("the message is not EDIFACT");
      },
    });
    c.start();
    await vi.waitFor(() => expect(queue.deadLetters("parse")).toHaveLength(1));
    await c.stop();
    expect(attempts).toEqual([1]);
    expect(queue.deadLetters("parse")[0]?.reason).toContain("the message is not EDIFACT");
  });

  it("fails a job whose handler never answers, aborts the handler, and goes on", async () => {
    const queue = createMemoryQueue();
    await queue.send("parse", envelope(1));
    const signals: AbortSignal[] = [];
    const log = logs();
    const c = consumer({
      queue,
      queues: ["parse"],
      timeoutMs: 20,
      maxAttempts: 2,
      backoff: () => 0,
      logger: log.logger,
      handler: async (_job, { signal }) => {
        signals.push(signal);
        await new Promise<void>(() => undefined);
      },
    });
    c.start();
    await vi.waitFor(() => expect(queue.deadLetters("parse")).toHaveLength(1));
    // Both attempts timed out, and the second was the last: the job is given up on.
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(queue.deadLetters("parse")[0]?.reason).toMatch(
      /2 attempts, the last failed: Error: The job took longer than 20 ms\./,
    );
    expect(log.said("job will be tried again")).toHaveLength(1);
    await c.stop({ graceMs: 10 });
    // The consumer is stopped, with nothing left running.
    expect(c.running).toBe(0);
  });

  it("does not run a job again that has stopped its worker more times than it may", async () => {
    // A job that kills its replica reports nothing: it only comes back, as one more attempt, when
    // its lease runs out. After the allowed number of attempts it is given up on, unrun.
    const clock = fakeClock();
    const queue = createMemoryQueue({ now: clock.now });
    await queue.send("parse", envelope(1));
    for (let crash = 1; crash <= 3; crash += 1) {
      const [job] = await queue.claim("parse", { limit: 1, leaseMs: 1000 });
      expect(job?.attempt).toBe(crash);
      await clock.advance(1001);
    }
    const handled = vi.fn();
    const log = logs();
    const c = consumer({
      queue,
      queues: ["parse"],
      maxAttempts: 3,
      logger: log.logger,
      handler: handled,
    });
    c.start();
    await vi.waitFor(() => expect(queue.deadLetters("parse")).toHaveLength(1));
    await c.stop();
    expect(handled).not.toHaveBeenCalled();
    expect(queue.deadLetters("parse")[0]?.reason).toBe(
      "claimed 4 times and never finished: it keeps stopping its worker",
    );
  });

  it("goes on when the queue fails to answer, and takes the jobs when it answers again", async () => {
    const queue = createMemoryQueue();
    await queue.send("parse", envelope(1));
    const { queue: flaky, meddling } = meddle(queue);
    let failures = 2;
    meddling.beforeClaim = () => {
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new Error("connection refused"));
      }
      return undefined;
    };
    const log = logs();
    const done = deferred();
    const c = consumer({
      queue: flaky,
      queues: ["parse"],
      logger: log.logger,
      handler: async () => done.resolve(),
    });
    c.start();
    await done.promise;
    await c.stop();
    expect(log.said("could not take jobs")).toHaveLength(2);
    expect(log.said("could not take jobs")[0]?.fields).toMatchObject({
      queue: "parse",
      error: "connection refused",
    });
  });

  it("does not stop when giving a failed job back fails: the lease runs out and the job comes back", async () => {
    const clock = fakeClock();
    const queue = createMemoryQueue({ now: clock.now });
    await queue.send("parse", envelope(1));
    const { queue: flaky, meddling } = meddle(queue);
    meddling.failRelease = true;
    const log = logs();
    const c = consumer({
      queue: flaky,
      queues: ["parse"],
      logger: log.logger,
      handler: async () => {
        throw new Error("boom");
      },
    });
    c.start();
    await vi.waitFor(() => expect(log.said("could not give the failed job back")).toHaveLength(1));
    await c.stop();
    await clock.advance(31_000);
    expect(await queue.claim("parse", { limit: 1, leaseMs: 1000 })).toHaveLength(1);
  });
});

describe("a replica that is killed", () => {
  it("has its jobs retried by another once their leases run out", async () => {
    const clock = fakeClock();
    const queue = createMemoryQueue({ now: clock.now });
    await queue.send("parse", envelope(1));

    // Replica A takes the job and never finishes it, nor renews the lease: it is dead.
    const hung = deferred();
    const aStarted = deferred();
    const a = consumer({
      queue,
      queues: ["parse"],
      leaseMs: 1000,
      heartbeatMs: 0,
      handler: async () => {
        aStarted.resolve();
        await hung.promise;
      },
    });
    a.start();
    await aStarted.promise;

    // Replica B finds nothing while the lease lasts...
    const bAttempts: number[] = [];
    const bDone = deferred();
    const log = logs();
    const b = consumer({
      queue,
      queues: ["parse"],
      leaseMs: 1000,
      logger: log.logger,
      handler: async (job) => {
        bAttempts.push(job.attempt);
        bDone.resolve();
      },
    });
    b.start();
    await clock.advance(999);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bAttempts).toEqual([]);

    // ...and takes the job, as a second attempt, when the lease has run out.
    await clock.advance(2);
    await bDone.promise;
    await b.stop();
    expect(bAttempts).toEqual([2]);
    expect(await queue.stats("parse")).toMatchObject({ depth: 0, inFlight: 0, deadLettered: 0 });

    // A wakes up much later and finishes: it can change nothing, and says so.
    hung.resolve();
    await a.stop();
    expect(await queue.stats("parse")).toMatchObject({ depth: 0, inFlight: 0, deadLettered: 0 });
  });

  it("is told so, and does not touch the job, when it learns that its lease was lost", async () => {
    const queue = createMemoryQueue();
    await queue.send("parse", envelope(1));
    const { queue: watched, meddling } = meddle(queue);
    let extensions = 0;
    meddling.onExtend = () => (++extensions >= 2 ? false : undefined);
    const log = logs();
    const aborted = deferred<unknown>();
    const finish = deferred();
    const started = deferred();
    const c = consumer({
      queue: watched,
      queues: ["parse"],
      leaseMs: 10_000,
      heartbeatMs: 5,
      logger: log.logger,
      handler: async (_job, { signal }) => {
        signal.addEventListener("abort", () => aborted.resolve(signal.reason));
        started.resolve();
        await finish.promise;
      },
    });
    c.start();
    await started.promise;
    expect(await aborted.promise).toMatchObject({ message: "The lease on the job was lost." });
    finish.resolve();
    await c.stop();
    expect(log.said("lease lost: another replica has the job")).toHaveLength(1);
    // It did not complete, give back or give up on a job that it no longer holds.
    expect(meddling.completes).toBe(0);
    expect(meddling.releases).toBe(0);
    expect(meddling.deadLetters).toBe(0);
  });
});

describe("renewing the lease", () => {
  it("keeps a long job from being taken by another replica", async () => {
    const clock = fakeClock();
    const { queue, meddling } = meddle(createMemoryQueue({ now: clock.now }));
    await queue.send("parse", envelope(1));
    let extended = deferred();
    meddling.extended = () => extended.resolve();
    const finish = deferred();
    const started = deferred();
    const c = consumer({
      queue,
      queues: ["parse"],
      leaseMs: 1000,
      heartbeatMs: 5,
      handler: async () => {
        started.resolve();
        await finish.promise;
      },
    });
    c.start();
    await started.promise;
    for (let round = 0; round < 4; round += 1) {
      // The lease would run out in this step if it were not renewed.
      extended = deferred();
      await clock.advance(600);
      await extended.promise;
      expect(await queue.claim("parse", { limit: 1, leaseMs: 1000 })).toEqual([]);
    }
    finish.resolve();
    expect(await c.stop()).toEqual({ finished: 1, released: 0 });
    expect(meddling.completes).toBe(1);
    expect(await queue.stats("parse")).toMatchObject({ depth: 0, inFlight: 0 });
  });

  it("keeps going when the queue does not answer a renewal", async () => {
    const queue = createMemoryQueue();
    await queue.send("parse", envelope(1));
    const { queue: flaky, meddling } = meddle(queue);
    const log = logs();
    let calls = 0;
    const warned = deferred();
    meddling.onExtend = () => {
      calls += 1;
      if (calls === 1) throw new Error("timeout");
      return undefined;
    };
    meddling.extended = () => {
      if (calls >= 2) warned.resolve();
    };
    const finish = deferred();
    const c = consumer({
      queue: flaky,
      queues: ["parse"],
      leaseMs: 10_000,
      heartbeatMs: 5,
      logger: log.logger,
      handler: async () => {
        await finish.promise;
      },
    });
    c.start();
    await warned.promise;
    finish.resolve();
    expect(await c.stop()).toEqual({ finished: 1, released: 0 });
    expect(log.said("could not renew the lease")).toHaveLength(1);
  });
});

describe("stopping", () => {
  it("takes no new job, and waits for the jobs that run", async () => {
    const queue = createMemoryQueue();
    await queue.send("parse", envelope(1));
    const started = deferred();
    const finish = deferred();
    const c = consumer({
      queue,
      queues: ["parse"],
      handler: async () => {
        started.resolve();
        await finish.promise;
      },
    });
    c.start();
    await started.promise;
    expect(c.running).toBe(1);
    const stopping = c.stop({ graceMs: 5000 });
    // A job that arrives now stays in the queue for another replica.
    await queue.send("parse", envelope(2));
    let settled = false;
    void stopping.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);
    finish.resolve();
    expect(await stopping).toEqual({ finished: 1, released: 0 });
    expect(c.running).toBe(0);
    expect(await queue.stats("parse")).toMatchObject({ depth: 1, inFlight: 0 });
  });

  it("takes back the jobs that outlast the grace period, aborts them, and has them ready at once for another replica", async () => {
    const clock = fakeClock();
    const { queue, meddling } = meddle(createMemoryQueue({ now: clock.now }));
    await queue.send("parse", envelope(1));
    const started = deferred();
    const aborted = deferred<unknown>();
    const finish = deferred();
    const log = logs();
    const c = consumer({
      queue,
      queues: ["parse"],
      leaseMs: 60_000,
      logger: log.logger,
      handler: async (_job, { signal }) => {
        signal.addEventListener("abort", () => aborted.resolve(signal.reason));
        started.resolve();
        await finish.promise;
      },
    });
    c.start();
    await started.promise;
    expect(await c.stop({ graceMs: 20 })).toEqual({ finished: 0, released: 1 });
    expect(await aborted.promise).toMatchObject({ message: "The consumer is stopping." });
    expect(log.said("jobs given back at shutdown")[0]?.fields).toEqual({ released: 1 });

    // The lease had a minute to go: the job is nevertheless ready now, as the next attempt.
    const [next] = await queue.claim("parse", { limit: 1, leaseMs: 1000 });
    expect(next?.attempt).toBe(2);

    // The handler that did not listen finishes later, and it cannot undo what happened.
    finish.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(meddling.completes).toBe(0);
    expect(await queue.stats("parse")).toMatchObject({ inFlight: 1 });
  });

  it("gives back a job that it was handed while it was told to stop, without running it", async () => {
    const queue = createMemoryQueue();
    await queue.send("parse", envelope(1));
    const { queue: slow, meddling } = meddle(queue);
    const asked = deferred();
    const answer = deferred();
    meddling.beforeClaim = () => {
      asked.resolve();
      return answer.promise;
    };
    const handled = vi.fn();
    const c = consumer({ queue: slow, queues: ["parse"], handler: handled });
    c.start();
    await asked.promise;
    const stopping = c.stop();
    answer.resolve();
    expect(await stopping).toEqual({ finished: 0, released: 0 });
    expect(handled).not.toHaveBeenCalled();
    expect(await queue.stats("parse")).toMatchObject({ depth: 1, inFlight: 0 });
  });

  it("stops at once when it is idle, can be stopped twice, and does not start again", async () => {
    const queue = createMemoryQueue();
    const handled = vi.fn();
    const c = consumer({ queue, queues: ["parse"], handler: handled });
    c.start();
    expect(await c.stop()).toEqual({ finished: 0, released: 0 });
    expect(await c.stop()).toEqual({ finished: 0, released: 0 });
    await queue.send("parse", envelope(1));
    c.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(handled).not.toHaveBeenCalled();
    expect(await queue.stats("parse")).toMatchObject({ depth: 1 });
  });

  it("can be stopped without ever having started", async () => {
    const c = consumer({
      queue: createMemoryQueue(),
      queues: ["parse"],
      handler: async () => undefined,
    });
    expect(await c.stop()).toEqual({ finished: 0, released: 0 });
  });

  it("does not let a job that cannot be given back hold up the stop", async () => {
    const queue = createMemoryQueue();
    await queue.send("parse", envelope(1));
    const { queue: flaky, meddling } = meddle(queue);
    meddling.failRelease = true;
    const started = deferred();
    const log = logs();
    const c = consumer({
      queue: flaky,
      queues: ["parse"],
      logger: log.logger,
      handler: async () => {
        started.resolve();
        await new Promise<void>(() => undefined);
      },
    });
    c.start();
    await started.promise;
    expect(await c.stop({ graceMs: 10 })).toEqual({ finished: 0, released: 1 });
    expect(log.said("could not give the job back")).toHaveLength(1);
  });
});

describe("following the jobs", () => {
  it("runs each job inside the tracker, with what its envelope says and whether it is the last attempt", async () => {
    const queue = createMemoryQueue();
    await queue.send(
      "parse",
      envelope(1, {
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
        correlationId: "c-1",
      }),
    );
    await queue.send("parse", { not: "an envelope" });
    const tracked: Record<string, unknown>[] = [];
    const handled: string[] = [];
    const c = consumer({
      queue,
      queues: ["parse"],
      maxAttempts: 1,
      tracker: {
        track: async (job, run) => {
          tracked.push({ ...job });
          handled.push("in tracker");
          return run();
        },
      },
      handler: async () => {
        handled.push("handled");
      },
    });
    c.start();
    await vi.waitFor(() => expect(handled).toHaveLength(4));
    await c.stop();
    expect(tracked).toHaveLength(2);
    expect(tracked[0]).toMatchObject({
      queue: "parse",
      type: "message.parse",
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      messageId: "m-1",
      correlationId: "c-1",
      lastAttempt: true,
    });
    expect(tracked[0]?.["enqueuedAt"]).toBeInstanceOf(Date);
    expect(tracked[1]).toMatchObject({ type: "unknown" });
    expect(tracked[1]).not.toHaveProperty("messageId");
  });
});

describe("its settings", () => {
  const base = { queue: createMemoryQueue(), queues: ["q"], handler: async () => undefined };

  it("refuses the ones that cannot work", () => {
    expect(() => createConsumer({ ...base, concurrency: 0 })).toThrow(/concurrency/);
    expect(() => createConsumer({ ...base, concurrency: 1.5 })).toThrow(/concurrency/);
    expect(() => createConsumer({ ...base, leaseMs: 0 })).toThrow(/leaseMs/);
    expect(() => createConsumer({ ...base, leaseMs: 100, heartbeatMs: 100 })).toThrow(
      /heartbeatMs/,
    );
    expect(() => createConsumer({ ...base, heartbeatMs: -1 })).toThrow(/heartbeatMs/);
    expect(() => createConsumer({ ...base, maxAttempts: 0 })).toThrow(/maxAttempts/);
    expect(() => createConsumer({ ...base, timeoutMs: -1 })).toThrow(/timeoutMs/);
    expect(() => createConsumer({ ...base, leaseMs: 100, heartbeatMs: 0 })).not.toThrow();
  });
});

describe("exponentialBackoff", () => {
  it("waits at most twice as long after each failure, up to a minute, with full jitter", () => {
    const half = exponentialBackoff(() => 0.5);
    expect([1, 2, 3, 4].map(half)).toEqual([500, 1000, 2000, 4000]);
    expect(half(10)).toBe(30_000);
    expect(half(100)).toBe(30_000);
    expect(exponentialBackoff(() => 0)(5)).toBe(0);
    expect(exponentialBackoff(() => 0.999999)(100)).toBeLessThan(60_000);
    for (let attempt = 1; attempt < 20; attempt += 1) {
      const wait = exponentialBackoff()(attempt);
      expect(wait).toBeGreaterThanOrEqual(0);
      expect(wait).toBeLessThanOrEqual(60_000);
    }
  });
});
