import { describe, expect, it, vi } from "vitest";
import { createRoom } from "./room.ts";

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A job that takes room for a file, then holds it until it is told to end. */
function jobs(capacity: number, countedFrom = 1) {
  const room = createRoom({ capacity, countedFrom });
  const inside: string[] = [];
  const job = (name: string, ...sizes: number[]) => {
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const running = room.run(async () => {
      for (const bytes of sizes) await room.take(bytes);
      inside.push(name);
      await ended;
      inside.splice(inside.indexOf(name), 1);
    });
    return async () => {
      end();
      await running;
      await settled();
    };
  };
  return { room, inside, job };
}

describe("the room for the files that jobs have in hand", () => {
  it("holds files together up to its size, and the next ones wait for their turn", async () => {
    const { inside, job } = jobs(100);
    const endA = job("a", 60);
    const endB = job("b", 40);
    const endC = job("c", 70);
    const endD = job("d", 10);
    await settled();
    // d would fit once b has gone, and does not pass c, which came first.
    expect(inside).toEqual(["a", "b"]);
    await endB();
    expect(inside).toEqual(["a"]);
    await endA();
    expect(inside).toEqual(["c", "d"]);
    await endC();
    await endD();
    expect(inside).toEqual([]);
  });

  it("takes a file larger than itself alone", async () => {
    const { inside, job } = jobs(100);
    const endA = job("a", 1);
    const endB = job("b", 5000);
    const endC = job("c", 1);
    await settled();
    expect(inside).toEqual(["a"]);
    await endA();
    expect(inside).toEqual(["b"]);
    await endB();
    expect(inside).toEqual(["c"]);
    await endC();
  });

  it("does not count a small file, which never waits", async () => {
    const { inside, job } = jobs(100, 10);
    const endA = job("a", 100);
    const endB = job("b", 100);
    const endC = job("c", 9);
    await settled();
    expect(inside.toSorted()).toEqual(["a", "c"]);
    await endA();
    expect(inside.toSorted()).toEqual(["b", "c"]);
    await endB();
    await endC();
  });

  it("takes nothing more for a job that has the room, and never makes two jobs wait for each other", async () => {
    const { inside, job } = jobs(100);
    const endA = job("a", 60, 60, 30);
    await settled();
    expect(inside).toEqual(["a"]);
    // Each has a part, and asks for what the other has: one of them gets it.
    const endB = job("b", 40, 100);
    const endC = job("c", 40, 100);
    await settled();
    expect(inside).toEqual(["a"]);
    await endA();
    expect(inside).toHaveLength(1);
    await (inside[0] === "b" ? endB() : endC());
    expect(inside).toHaveLength(1);
    await endB();
    await endC();
    expect(inside).toEqual([]);
  });

  it("lets a job go after a while, and the ones behind it take its place", async () => {
    vi.useFakeTimers();
    try {
      const room = createRoom({ capacity: 100, countedFrom: 1, waitMs: 5000 });
      const taken: [string, boolean][] = [];
      let endFirst = () => {};
      const first = room.run(async () => {
        taken.push(["first", await room.take(80)]);
        await new Promise<void>((resolve) => {
          endFirst = resolve;
        });
      });
      const ask = (name: string, bytes: number) =>
        room.run(async () => void taken.push([name, await room.take(bytes)]));
      const large = ask("large", 90);
      await vi.advanceTimersByTimeAsync(1000);
      const small = ask("small", 20);
      await vi.advanceTimersByTimeAsync(3999);
      expect(taken).toEqual([["first", true]]);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([large, small]);
      expect(taken.slice(1).toSorted()).toEqual([
        ["large", false],
        ["small", true],
      ]);
      endFirst();
      await first;
      await ask("again", 100);
      expect(taken.at(-1)).toEqual(["again", true]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is free again after a job that fails, and counts nothing outside a job", async () => {
    const { room, inside, job } = jobs(100);
    await expect(
      room.run(async () => {
        await room.take(100);
        throw new Error("the job failed");
      }),
    ).rejects.toThrow("the job failed");
    await room.take(100);
    const endA = job("a", 100);
    await settled();
    expect(inside).toEqual(["a"]);
    await endA();
  });
});
