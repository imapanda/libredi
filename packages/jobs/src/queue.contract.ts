import { describe, expect, it } from "vitest";
import type { JobQueue } from "./queue.ts";

/** A queue under test, with the means to let time pass: a fake clock, or a real wait. */
export interface QueueUnderTest {
  readonly queue: JobQueue;
  advance(ms: number): Promise<void>;
}

/**
 * What every implementation of `JobQueue` must do. The memory queue runs it; the PostgreSQL queue
 * of milestone 3 must pass it as it is, which is what makes the two interchangeable.
 */
export function queueContract(name: string, create: () => Promise<QueueUnderTest>): void {
  describe(`${name} honours the contract of JobQueue`, () => {
    it("hands out the jobs oldest first, at most `limit`, each once while its lease lasts", async () => {
      const { queue, advance } = await create();
      const first = await queue.send("q", { n: 1 });
      await advance(10);
      const second = await queue.send("q", { n: 2 });
      await queue.send("q", { n: 3 });
      const claimed = await queue.claim("q", { limit: 2, leaseMs: 1000 });
      expect(claimed.map((job) => job.id)).toEqual([first, second]);
      expect(claimed.map((job) => job.message)).toEqual([{ n: 1 }, { n: 2 }]);
      expect(claimed.every((job) => job.attempt === 1 && job.queue === "q")).toBe(true);
      expect(claimed[0]?.leaseEndsAt.getTime()).toBeGreaterThan(
        claimed[0]?.enqueuedAt.getTime() ?? 0,
      );
      const rest = await queue.claim("q", { limit: 10, leaseMs: 1000 });
      expect(rest.map((job) => job.message)).toEqual([{ n: 3 }]);
      expect(await queue.claim("q", { limit: 10, leaseMs: 1000 })).toEqual([]);
      expect(await queue.claim("q", { limit: 0, leaseMs: 1000 })).toEqual([]);
    });

    it("keeps the queues apart", async () => {
      const { queue } = await create();
      await queue.send("a", "for a");
      await queue.send("b", "for b");
      expect(
        (await queue.claim("b", { limit: 5, leaseMs: 1000 })).map((job) => job.message),
      ).toEqual(["for b"]);
      expect(
        (await queue.claim("a", { limit: 5, leaseMs: 1000 })).map((job) => job.message),
      ).toEqual(["for a"]);
    });

    it("never gives one job to two claimers asking at once", async () => {
      const { queue } = await create();
      for (let i = 0; i < 5; i += 1) await queue.send("q", i);
      const answers = await Promise.all(
        Array.from({ length: 10 }, () => queue.claim("q", { limit: 2, leaseMs: 1000 })),
      );
      const ids = answers.flat().map((job) => job.id);
      expect(ids).toHaveLength(5);
      expect(new Set(ids).size).toBe(5);
    });

    it("holds a job back until a delay has passed", async () => {
      const { queue, advance } = await create();
      await queue.send("q", "later", { delayMs: 500 });
      expect(await queue.claim("q", { limit: 1, leaseMs: 1000 })).toEqual([]);
      await advance(499);
      expect(await queue.claim("q", { limit: 1, leaseMs: 1000 })).toEqual([]);
      await advance(2);
      expect(
        (await queue.claim("q", { limit: 1, leaseMs: 1000 })).map((job) => job.message),
      ).toEqual(["later"]);
    });

    it("shows a job again, as a new attempt, when its lease has run out, and the first holder loses it", async () => {
      const { queue, advance } = await create();
      await queue.send("q", "work");
      const [first] = await queue.claim("q", { limit: 1, leaseMs: 1000 });
      expect(first).toBeDefined();
      if (first === undefined) return;
      await advance(999);
      expect(await queue.claim("q", { limit: 1, leaseMs: 1000 })).toEqual([]);
      await advance(2);
      const [second] = await queue.claim("q", { limit: 1, leaseMs: 1000 });
      expect(second?.id).toBe(first.id);
      expect(second?.attempt).toBe(2);
      if (second === undefined) return;
      // The replica that was too slow can do nothing to a job that another one now holds.
      expect(await queue.extend(first, 1000)).toBe(false);
      expect(await queue.complete(first)).toBe(false);
      expect(await queue.release(first)).toBe(false);
      expect(await queue.deadLetter(first, "late")).toBe(false);
      expect((await queue.stats("q")).inFlight).toBe(1);
      expect(await queue.complete(second)).toBe(true);
    });

    it("keeps a job away from the others for as long as its lease is renewed", async () => {
      const { queue, advance } = await create();
      await queue.send("q", "long");
      const [job] = await queue.claim("q", { limit: 1, leaseMs: 1000 });
      if (job === undefined) throw new Error("no job");
      for (let i = 0; i < 5; i += 1) {
        await advance(600);
        expect(await queue.extend(job, 1000)).toBe(true);
        expect(await queue.claim("q", { limit: 1, leaseMs: 1000 })).toEqual([]);
      }
      await advance(1001);
      expect(
        (await queue.claim("q", { limit: 1, leaseMs: 1000 })).map((claimed) => claimed.attempt),
      ).toEqual([2]);
    });

    it("removes a job that is completed, once", async () => {
      const { queue, advance } = await create();
      await queue.send("q", "done");
      const [job] = await queue.claim("q", { limit: 1, leaseMs: 1000 });
      if (job === undefined) throw new Error("no job");
      expect(await queue.complete(job)).toBe(true);
      expect(await queue.complete(job)).toBe(false);
      expect(await queue.extend(job, 1000)).toBe(false);
      await advance(5000);
      expect(await queue.claim("q", { limit: 1, leaseMs: 1000 })).toEqual([]);
      expect(await queue.stats("q")).toMatchObject({ depth: 0, inFlight: 0, deadLettered: 0 });
    });

    it("gives a job back at once, or after a delay, as a new attempt", async () => {
      const { queue, advance } = await create();
      await queue.send("q", "again");
      const [first] = await queue.claim("q", { limit: 1, leaseMs: 60_000 });
      if (first === undefined) throw new Error("no job");
      expect(await queue.release(first)).toBe(true);
      const [second] = await queue.claim("q", { limit: 1, leaseMs: 60_000 });
      expect(second?.attempt).toBe(2);
      if (second === undefined) throw new Error("no job");
      expect(await queue.release(second, { delayMs: 300 })).toBe(true);
      expect(await queue.claim("q", { limit: 1, leaseMs: 60_000 })).toEqual([]);
      await advance(301);
      expect(
        (await queue.claim("q", { limit: 1, leaseMs: 60_000 })).map((job) => job.attempt),
      ).toEqual([3]);
    });

    it("takes a dead-lettered job out of the queue for good", async () => {
      const { queue, advance } = await create();
      await queue.send("q", "poison");
      const [job] = await queue.claim("q", { limit: 1, leaseMs: 1000 });
      if (job === undefined) throw new Error("no job");
      expect(await queue.deadLetter(job, "it never works")).toBe(true);
      await advance(5000);
      expect(await queue.claim("q", { limit: 1, leaseMs: 1000 })).toEqual([]);
      expect(await queue.stats("q")).toMatchObject({ depth: 0, inFlight: 0, deadLettered: 1 });
    });

    it("tells how many jobs wait, how many are held, and how long the oldest has waited", async () => {
      const { queue, advance } = await create();
      expect(await queue.stats("q")).toEqual({
        depth: 0,
        inFlight: 0,
        oldestAgeSeconds: 0,
        deadLettered: 0,
      });
      await queue.send("q", 1);
      await advance(4000);
      await queue.send("q", 2);
      await queue.send("q", 3, { delayMs: 60_000 });
      const stats = await queue.stats("q");
      expect(stats).toMatchObject({ depth: 2, inFlight: 0 });
      expect(stats.oldestAgeSeconds).toBeGreaterThanOrEqual(4);
      expect(stats.oldestAgeSeconds).toBeLessThan(5);
      await queue.claim("q", { limit: 1, leaseMs: 1000 });
      expect(await queue.stats("q")).toMatchObject({ depth: 1, inFlight: 1 });
    });
  });
}
