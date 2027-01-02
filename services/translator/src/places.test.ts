import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Ask, FairPlaces, type PlacesOptions } from "./places.ts";

const never = new AbortController().signal;
const ask = (key: string, more: Partial<Ask> = {}): Ask => ({
  key,
  cost: 1,
  large: false,
  ...more,
});

/** Places, and the order in which the documents that asked for them had one. */
function setup(options: Partial<PlacesOptions> = {}) {
  const places = new FairPlaces({
    places: 1,
    large: 1,
    largeAlone: 1,
    quietMs: 10_000,
    maxWaitMs: 5000,
    ...options,
  });
  const started: string[] = [];
  const leaves = new Map<string, (workerMs: number) => void>();
  const enter = (name: string, given: Ask, left = never) => {
    const entered = places.enter(given, left).then((leave) => {
      started.push(name);
      leaves.set(name, leave);
    });
    entered.catch(() => undefined);
    return entered;
  };
  /** Ends a document that took `ms` of a worker, and lets the next one start. */
  const end = async (name: string, ms = 1) => {
    const leave = leaves.get(name);
    if (leave === undefined) throw new Error(`${name} has not started: ${started.join(" ")}`);
    leave(ms);
    await Promise.resolve();
    await Promise.resolve();
  };
  return { places, started, enter, end };
}

describe("the places of a replica", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("are given at once while there are some, then in turn", async () => {
    const { places, started, enter, end } = setup({ places: 2 });
    await Promise.all([enter("a1", ask("a")), enter("a2", ask("a"))]);
    void enter("a3", ask("a"));
    await Promise.resolve();
    expect(started).toEqual(["a1", "a2"]);
    expect([places.taken, places.waiting]).toEqual([2, 1]);
    await end("a1");
    expect(started).toEqual(["a1", "a2", "a3"]);
    await end("a2");
    await end("a3");
    expect([places.taken, places.waiting]).toEqual([0, 0]);
  });

  it("are shared between the keys, however many documents one of them has waiting", async () => {
    const { started, enter, end } = setup();
    await enter("a0", ask("a"));
    for (let i = 1; i <= 500; i++) void enter(`a${i}`, ask("a"));
    void enter("b0", ask("b"));
    void enter("b1", ask("b"));
    for (const name of ["a0", "a1", "b0", "a2"]) await end(name);
    expect(started).toEqual(["a0", "a1", "b0", "a2", "b1"]);
  });

  it("make a key pay for the time it took, not for what it was expected to take", async () => {
    const { started, enter, end } = setup();
    await enter("slow0", ask("slow"));
    void enter("slow1", ask("slow"));
    for (let i = 0; i < 20; i++) void enter(`quick${i}`, ask("quick"));
    // A document of a few bytes that runs to the time limit: 1,000 ms, where the others take 1.
    await end("slow0", 1000);
    for (let i = 0; i < 20; i++) await end(`quick${i}`, 1);
    expect(started.indexOf("slow1")).toBe(21);
  });

  it("do not let a key that comes back use what it did not use while it was away", async () => {
    const { started, enter, end } = setup();
    await enter("a0", ask("a"));
    void enter("a1", ask("a"));
    await end("a0", 10_000);
    // New, or back after an hour: level with the others, not ten seconds ahead of them.
    for (let i = 0; i < 4; i++) void enter(`b${i}`, ask("b"));
    void enter("a2", ask("a"));
    await end("a1");
    await end(started.at(-1) as string);
    await end(started.at(-1) as string);
    expect(started.slice(2).sort()).toEqual(["a2", "b0", "b1"]);
  });

  it("are never all taken by large documents", async () => {
    const { started, enter, end } = setup({ places: 3, large: 2, largeAlone: 2 });
    for (let i = 0; i < 6; i++) void enter(`large${i}`, ask("a", { large: true, cost: 500 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(["large0", "large1"]);
    // Small ones of the same flow go past the large ones that wait.
    await enter("small0", ask("a"));
    void enter("small1", ask("a"));
    await end("small0");
    expect(started).toEqual(["large0", "large1", "small0", "small1"]);
    await end("large0");
    expect(started.at(-1)).toBe("large2");
  });

  it("are all for large documents once no small one comes, and kept for the small ones again", async () => {
    const large = ask("a", { large: true });
    const { started, enter, end } = setup({
      places: 4,
      large: 1,
      largeAlone: 2,
      maxWaitMs: 60_000,
    });
    // Nothing small has come yet: two at once, and no more, so that a small one is next.
    await Promise.all([enter("large0", large), enter("large1", large)]);
    void enter("large2", large);
    await enter("small0", ask("b"));
    await end("small0");
    // From now on one worker is kept.
    await end("large0");
    expect(started).toEqual(["large0", "large1", "small0"]);
    await enter("small1", ask("b"));
    await end("small1");
    await end("large1");
    expect(started.at(-1)).toBe("large2");
    void enter("large3", large);
    // Ten seconds after the last small one, without anything else happening.
    await vi.advanceTimersByTimeAsync(9_999);
    expect(started.at(-1)).toBe("large2");
    await vi.advanceTimersByTimeAsync(1);
    expect(started.at(-1)).toBe("large3");
  });

  it("are given when the small ones stop coming, to one that waited since before they came", async () => {
    const large = ask("a", { large: true });
    const { started, enter, end } = setup({
      places: 6,
      large: 2,
      largeAlone: 3,
      maxWaitMs: 60_000,
    });
    for (let i = 0; i < 3; i++) await enter(`large${i}`, large);
    void enter("large3", large);
    await enter("small0", ask("b"));
    await end("small0");
    await end("large0");
    expect(started).not.toContain("large3");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(started.at(-1)).toBe("large3");
  });

  it("wait for the small ones to stop coming, however long that takes", async () => {
    const large = ask("a", { large: true });
    const { started, enter, end } = setup({
      places: 4,
      large: 1,
      largeAlone: 2,
      maxWaitMs: 60_000,
    });
    await enter("small0", ask("b"));
    await end("small0");
    await enter("large0", large);
    void enter("large1", large);
    for (let i = 1; i <= 5; i++) {
      await vi.advanceTimersByTimeAsync(6_000);
      await enter(`small${i}`, ask("b"));
      await end(`small${i}`);
      expect(started).not.toContain("large1");
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(started.at(-1)).toBe("large1");
  });

  it("are refused after the longest wait", async () => {
    const { places, started, enter, end } = setup({ maxWaitMs: 1000 });
    await enter("a0", ask("a"));
    const waiting = enter("a1", ask("a"));
    await vi.advanceTimersByTimeAsync(999);
    expect(places.waiting).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).rejects.toMatchObject({ reason: "waited" });
    expect(places.waiting).toBe(0);
    await end("a0");
    expect(started).toEqual(["a0"]);
    await enter("a3", ask("a"));
    expect(started).toEqual(["a0", "a3"]);
  });

  it("forget a document whose caller left, and are not given to it", async () => {
    const { places, started, enter, end } = setup();
    await enter("a0", ask("a"));
    const caller = new AbortController();
    const waiting = enter("a1", ask("a"), caller.signal);
    void enter("a2", ask("a"));
    caller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "CallerLeftError" });
    await end("a0");
    expect(started).toEqual(["a0", "a2"]);
    await expect(enter("a3", ask("a"), caller.signal)).rejects.toMatchObject({
      name: "CallerLeftError",
    });
    await end("a2");
    expect([places.taken, places.waiting]).toEqual([0, 0]);
  });

  it("are left once, however often it is said", async () => {
    const { places, enter, end } = setup({ places: 2 });
    await Promise.all([enter("a0", ask("a")), enter("a1", ask("a"))]);
    await end("a0");
    await end("a0");
    expect(places.taken).toBe(1);
  });

  it("refuse what waits and what comes once closed, and let the others end", async () => {
    const { places, enter, end } = setup();
    await enter("a0", ask("a"));
    const waiting = [enter("a1", ask("a")), enter("b0", ask("b", { large: true }))];
    places.close();
    for (const one of waiting) await expect(one).rejects.toMatchObject({ reason: "closing" });
    await expect(enter("a2", ask("a"))).rejects.toMatchObject({ reason: "closing" });
    await end("a0");
    expect([places.taken, places.waiting]).toEqual([0, 0]);
  });

  it("keep nothing of the keys that are gone", async () => {
    const { places, enter, end } = setup();
    for (let i = 0; i < 100; i++) {
      await enter(`n${i}`, ask(`version ${i}`));
      await end(`n${i}`);
    }
    expect(places.keys).toBe(0);
  });
});
