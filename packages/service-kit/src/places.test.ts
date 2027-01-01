import { AsyncLocalStorage } from "node:async_hooks";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Places, type Refusal } from "./places.ts";

const limits = (atOnce: number, waiting: number, maxWaitMs = 1_000) => ({
  atOnce,
  waiting,
  maxWaitMs,
});

describe("Places", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Work that says what became of it. */
  const work = (places: Places, log: string[], name: string) =>
    places.enter(
      () => log.push(`${name} started`),
      (reason) => log.push(`${name} ${reason}`),
    );

  it("starts as much as it has places for, makes a few wait, and refuses the rest at once", () => {
    const places = new Places(limits(2, 1), Date.now);
    const log: string[] = [];
    for (const name of ["a", "b", "c", "d"]) work(places, log, name);
    expect(log).toEqual(["a started", "b started", "d full"]);
    expect([places.taken, places.waiting]).toEqual([2, 1]);
  });

  it("hands a place to the first that waits, and never frees it meanwhile", () => {
    const places = new Places(limits(1, 2), Date.now);
    const log: string[] = [];
    for (const name of ["a", "b", "c"]) work(places, log, name);
    places.leave();
    expect(log).toEqual(["a started", "b started"]);
    expect([places.taken, places.waiting]).toEqual([1, 1]);
    places.leave();
    places.leave();
    expect(log.at(-1)).toBe("c started");
    expect([places.taken, places.waiting]).toEqual([0, 0]);
    expect(() => places.leave()).toThrow(/no place is taken/);
  });

  it("refuses work that waited its time, each at its own time, and keeps the others", () => {
    const places = new Places(limits(1, 5, 1_000), Date.now);
    const log: string[] = [];
    work(places, log, "a");
    work(places, log, "b");
    vi.advanceTimersByTime(600);
    work(places, log, "c");
    vi.advanceTimersByTime(399);
    expect(log).toEqual(["a started"]);
    vi.advanceTimersByTime(1);
    expect(log).toEqual(["a started", "b waited"]);
    vi.advanceTimersByTime(599);
    expect(places.waiting).toBe(1);
    vi.advanceTimersByTime(1);
    expect(log).toEqual(["a started", "b waited", "c waited"]);
    expect([places.taken, places.waiting]).toEqual([1, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forgets work whose caller left: its turn goes to the next", () => {
    const places = new Places(limits(1, 3), Date.now);
    const log: string[] = [];
    work(places, log, "a");
    const leaveB = work(places, log, "b");
    work(places, log, "c");
    const leaveD = work(places, log, "d");
    leaveB();
    leaveB();
    leaveD();
    expect(places.waiting).toBe(1);
    places.leave();
    vi.advanceTimersByTime(5_000);
    expect(log).toEqual(["a started", "c started"]);
  });

  it("refuses what waits and what comes once closed, and lets what was started end", () => {
    const places = new Places(limits(1, 3), Date.now);
    const log: string[] = [];
    work(places, log, "a");
    work(places, log, "b");
    places.close();
    work(places, log, "c");
    expect(log).toEqual(["a started", "b closing", "c closing"]);
    // Started before, and its client has now sent the rest: it goes on.
    places.enter(
      () => log.push("d started"),
      (reason) => log.push(`d ${reason}`),
      { returning: true },
    );
    places.leave();
    expect(log.at(-1)).toBe("d started");
    places.leave();
    expect(places.taken).toBe(0);
  });

  it("lets work that had a place come back ahead of the others, however many wait", () => {
    const places = new Places(limits(1, 2), Date.now);
    const log: string[] = [];
    for (const name of ["a", "b", "c", "d"]) work(places, log, name);
    // "e" had a place and gave it back while its client sent the rest: it always has room to wait.
    places.enter(
      () => log.push("e started"),
      (reason) => log.push(`e ${reason}`),
      { returning: true },
    );
    expect(places.waiting).toBe(3);
    for (let n = 0; n < 3; n++) places.leave();
    expect(log).toEqual(["a started", "d full", "e started", "b started", "c started"]);
  });

  it("refuses work that came back and waited its time, with the others'", () => {
    const places = new Places(limits(1, 2, 1_000), Date.now);
    const log: string[] = [];
    work(places, log, "a");
    work(places, log, "b");
    vi.advanceTimersByTime(400);
    places.enter(
      () => log.push("e started"),
      (reason) => log.push(`e ${reason}`),
      { returning: true },
    );
    vi.advanceTimersByTime(600);
    expect(log).toEqual(["a started", "b waited"]);
    vi.advanceTimersByTime(400);
    expect(log).toEqual(["a started", "b waited", "e waited"]);
  });

  it("starts any number of waiters whose work ends as it starts", () => {
    const places = new Places(limits(1, 20_000), Date.now);
    let started = 0;
    const ignore = () => {};
    places.enter(ignore, ignore);
    for (let n = 0; n < 20_000; n++) {
      places.enter(() => {
        started += 1;
        places.leave();
      }, ignore);
    }
    places.leave();
    expect(started).toBe(20_000);
    expect([places.taken, places.waiting]).toEqual([0, 0]);
  });

  it("starts work that waited in its own async context, not in the one that made room", () => {
    const places = new Places(limits(1, 1), Date.now);
    const storage = new AsyncLocalStorage<string>();
    let seen: string | undefined;
    const ignore = () => {};
    storage.run("first", () => places.enter(ignore, ignore));
    storage.run("second", () =>
      places.enter(() => {
        seen = storage.getStore();
      }, ignore),
    );
    storage.run("first", () => places.leave());
    expect(seen).toBe("second");
  });

  it.each([limits(0, 1), limits(1, -1), limits(1.5, 1), limits(1, 1, -1), limits(Number.NaN, 1)])(
    "refuses limits that are none: %j",
    (wrong) => {
      expect(() => new Places(wrong)).toThrow(/must be a whole number of at least/);
    },
  );

  it("keeps its promises whatever the order of what happens", () => {
    const step = fc.oneof(
      fc.constant({ kind: "enter" as const }),
      fc.constant({ kind: "leave" as const }),
      fc.record({ kind: fc.constant("cancel" as const), index: fc.nat(50) }),
      fc.record({ kind: fc.constant("wait" as const), ms: fc.integer({ min: 1, max: 1_500 }) }),
    );
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 0, max: 5 }),
        fc.array(step, { maxLength: 80 }),
        (atOnce, waiting, steps) => {
          const places = new Places(limits(atOnce, waiting, 1_000), Date.now);
          const fates: (Refusal | "started" | "left" | undefined)[] = [];
          const order: number[] = [];
          const cancels: (() => void)[] = [];
          let running = 0;
          for (const action of steps) {
            if (action.kind === "enter") {
              const index = fates.push(undefined) - 1;
              const settle = (fate: Refusal | "started") => {
                // Exactly one of the two, once.
                expect(fates[index]).toBeUndefined();
                fates[index] = fate;
              };
              cancels[index] = places.enter(
                () => {
                  settle("started");
                  order.push(index);
                  running += 1;
                },
                (reason) => settle(reason),
              );
            } else if (action.kind === "leave" && running > 0) {
              running -= 1;
              places.leave();
            } else if (action.kind === "cancel" && action.index < cancels.length) {
              cancels[action.index]?.();
              fates[action.index] ??= "left";
            } else if (action.kind === "wait") {
              vi.advanceTimersByTime(action.ms);
            }
            const pending = fates.filter((fate) => fate === undefined).length;
            expect(places.taken).toBe(running);
            expect(places.taken).toBeLessThanOrEqual(atOnce);
            expect(places.waiting).toBe(pending);
            expect(places.waiting).toBeLessThanOrEqual(waiting);
            // No place is free while work waits for one.
            if (pending > 0) expect(places.taken).toBe(atOnce);
          }
          // First come, first served.
          expect(order).toEqual([...order].sort((a, b) => a - b));
        },
      ),
      { numRuns: 300 },
    );
  });

  it("does as much work at 10 and at 100 times its capacity as at its capacity", () => {
    /** Work of 20 ms on 4 places (200 a second) offered `load` times that, for 10 s of a fake clock. */
    const simulate = (load: number) => {
      const places = new Places(limits(4, 16, 500), Date.now);
      const done = { finished: 0, refused: 0, longest: 0 };
      const start = Date.now();
      for (let tick = 0; tick < 2_000; tick++) {
        // 200 a second is one every 5 ms.
        for (let n = 0; n < load; n++) {
          const came = Date.now();
          places.enter(
            () => {
              setTimeout(() => {
                done.finished += 1;
                done.longest = Math.max(done.longest, Date.now() - came);
                places.leave();
              }, 20);
            },
            () => {
              done.refused += 1;
            },
          );
        }
        vi.advanceTimersByTime(5);
      }
      expect(Date.now() - start).toBe(10_000);
      return done;
    };
    const atCapacity = simulate(1);
    expect(atCapacity.refused).toBe(0);
    expect(atCapacity.finished).toBeGreaterThanOrEqual(1_990);
    for (const load of [10, 100]) {
      const flooded = simulate(load);
      expect(flooded.finished).toBeGreaterThanOrEqual(atCapacity.finished);
      // What is done is done soon: 16 wait for 4 places, 80 ms, and 20 ms of work.
      expect(flooded.longest).toBeLessThanOrEqual(120);
    }
  });
});
