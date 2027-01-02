import { describe, expect, it } from "vitest";
import { advance, inParallel, places, unlessAborted, withinTime } from "./in-parallel.ts";

const pause = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("work on many items, a few at a time", () => {
  it("has at most so many under way, and gives the results in the order of the items", async () => {
    let now = 0;
    let most = 0;
    const results = await inParallel(
      Array.from({ length: 50 }, (_, i) => i),
      4,
      async (item, index) => {
        most = Math.max(most, ++now);
        // The later ones end first.
        await pause(5 - (item % 5));
        now--;
        return `${index}:${item}`;
      },
    );
    expect(results).toEqual(Array.from({ length: 50 }, (_, i) => `${i}:${i}`));
    expect(most).toBe(4);
  });

  it("takes an item only when there is a place for it", async () => {
    let made = 0;
    function* items() {
      for (let i = 0; i < 20; i++) {
        made++;
        yield i;
      }
    }
    const ahead: number[] = [];
    let done = 0;
    await inParallel(items(), 3, async () => {
      ahead.push(made - done);
      await pause();
      done++;
    });
    expect(made).toBe(20);
    expect(Math.max(...ahead)).toBeLessThanOrEqual(3);
  });

  it("stops at the first item that fails, in their order, whichever fails first", async () => {
    const started: number[] = [];
    const progress = await advance([0, 1, 2, 3, 4, 5, 6, 7], 4, async (item) => {
      started.push(item);
      if (item === 3) throw new Error("item 3, at once");
      await pause(10);
      if (item === 1) throw new Error("item 1, later");
      return item;
    });
    expect(progress).toEqual({ results: [0], failure: { error: new Error("item 1, later") } });
    expect(started).toEqual([0, 1, 2, 3]);
    await expect(inParallel([0], 1, () => Promise.reject(new Error("no")))).rejects.toThrow("no");
  });

  it("gives what came before the items themselves stopped", async () => {
    function* items() {
      yield 1;
      yield 2;
      throw new Error("the file is cut");
    }
    const progress = await advance(items(), 4, async (item) => {
      await pause(5);
      return item;
    });
    expect(progress).toEqual({ results: [1, 2], failure: { error: new Error("the file is cut") } });
  });

  it("starts the first item, and no other once it is told to stop", async () => {
    expect(
      await advance(
        [1, 2, 3],
        4,
        async (item) => item,
        () => false,
      ),
    ).toEqual({
      results: [1],
      failure: null,
    });
    let left = 5;
    const { results } = await advance(
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
      2,
      async (i) => i,
      () => left-- > 0,
    );
    expect(results).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await advance([], 4, async (item) => item)).toEqual({ results: [], failure: null });
  });
});

describe("places shared by several jobs", () => {
  it("are taken in order, never more than there are, and given back by work that fails", async () => {
    const take = places(2);
    let now = 0;
    let most = 0;
    const started: number[] = [];
    const work = (i: number) =>
      take(async () => {
        started.push(i);
        most = Math.max(most, ++now);
        await pause();
        now--;
        if (i % 3 === 0) throw new Error(`work ${i}`);
        return i;
      });
    const ended = await Promise.allSettled([0, 1, 2, 3, 4, 5, 6, 7].map(work));
    expect(ended.filter((end) => end.status === "rejected")).toHaveLength(3);
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(most).toBe(2);
    await expect(work(8)).resolves.toBe(8);
  });

  it("are not waited for past a signal, and none is lost or given twice", async () => {
    const take = places(1);
    const ran: string[] = [];
    let now = 0;
    let most = 0;
    const work =
      (name: string, during: () => Promise<void> = pause) =>
      async () => {
        most = Math.max(most, ++now);
        ran.push(name);
        await during();
        now--;
      };
    const leaves = new AbortController();
    const late = new AbortController();
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const held = take(
      work("held", async () => {
        await ended;
        // The next in line leaves as the place is about to be handed to it.
        late.abort(new Error("too late"));
      }),
    );
    const left = take(work("left"), leaves.signal);
    const handed = take(work("handed"), late.signal);
    const others = [take(work("first")), take(work("second"))];
    leaves.abort(new Error("the job has no more time"));
    await expect(left).rejects.toThrow("the job has no more time");
    end();
    await expect(handed).rejects.toThrow("too late");
    await Promise.all([held, ...others]);
    await Promise.all([take(work("third")), take(work("fourth"))]);
    expect(ran).toEqual(["held", "first", "second", "third", "fourth"]);
    expect(most).toBe(1);
    await expect(
      take(work("never"), AbortSignal.abort(new Error("over before it began"))),
    ).rejects.toThrow("over before it began");
  });
});

describe("work that is waited for until a signal", () => {
  it("gives its result, its error, or the reason of the signal", async () => {
    const signal = new AbortController();
    await expect(unlessAborted(Promise.resolve(1), undefined)).resolves.toBe(1);
    await expect(unlessAborted(Promise.resolve(1), signal.signal)).resolves.toBe(1);
    await expect(unlessAborted(Promise.reject(new Error("failed")), signal.signal)).rejects.toThrow(
      "failed",
    );
    const waiting = unlessAborted(new Promise(() => {}), signal.signal);
    signal.abort(new Error("over"));
    await expect(waiting).rejects.toThrow("over");
  });
});

describe("work with a limit of time", () => {
  const untilAborted = (signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    });

  it("is told to stop once its time has passed, or when the job must stop", async () => {
    await expect(withinTime(5, undefined, untilAborted)).rejects.toMatchObject({
      name: "TimeoutError",
    });
    const job = new AbortController();
    const working = withinTime(60_000, job.signal, untilAborted);
    job.abort(new Error("the job must stop"));
    await expect(working).rejects.toThrow("the job must stop");
  });

  it("lets go of its limit once it is over, done or not", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout");
    const before = timers().length;
    await expect(withinTime(60_000, undefined, async () => "done")).resolves.toBe("done");
    await expect(
      withinTime(60_000, undefined, async () => {
        throw new Error("failed");
      }),
    ).rejects.toThrow("failed");
    expect(timers().length).toBeLessThanOrEqual(before);
  });
});
