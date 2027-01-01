import { describe, expect, it } from "vitest";
import { advance, inParallel, places } from "./in-parallel.ts";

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
});
