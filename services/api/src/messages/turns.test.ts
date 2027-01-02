import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PartnerBusy } from "./partner-limits.ts";
import { PartnerTurns } from "./turns.ts";

describe("PartnerTurns", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const settle = () => vi.advanceTimersByTimeAsync(0);

  /** Work that ends when told to. */
  const held = () => {
    let end: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      end = resolve;
    });
    return { done, end: () => end() };
  };

  it("records one file of a partner at a time, in order, and the others' at once", async () => {
    const turns = new PartnerTurns();
    const started: string[] = [];
    const files = ["a1", "a2", "a3"].map((name) => ({ name, ...held() }));
    const running = files.map((file) =>
      turns.run("a", async () => {
        started.push(file.name);
        await file.done;
      }),
    );
    await turns.run("b", async () => void started.push("b1"));
    expect(started).toEqual(["a1", "b1"]);
    files[0]?.end();
    await settle();
    expect(started).toEqual(["a1", "b1", "a2"]);
    files[1]?.end();
    files[2]?.end();
    await Promise.all(running);
    expect(started).toEqual(["a1", "b1", "a2", "a3"]);
  });

  it("gives the turn to the next file when one fails, and keeps nothing of a partner that is done", async () => {
    const turns = new PartnerTurns();
    const first = turns.run("a", () => Promise.reject(new Error("the database is down")));
    const second = turns.run("a", async () => "recorded");
    await expect(first).rejects.toThrow("the database is down");
    await expect(second).resolves.toBe("recorded");
    // Nobody waits: the next one starts at once.
    await expect(turns.run("a", async () => "again")).resolves.toBe("again");
  });

  it("waits inside what it is given, only when it has to, and hands on the turn that is refused", async () => {
    const turns = new PartnerTurns();
    const first = held();
    const waits: string[] = [];
    const inside = (name: string, after?: Error) => async (wait: () => Promise<void>) => {
      waits.push(name);
      await wait();
      if (after !== undefined) throw after;
    };
    const running = turns.run("a", () => first.done, inside("first"));
    const refused = vi.fn(async () => {});
    const second = turns
      .run("a", refused, inside("second", new Error("no place")))
      .catch((error: unknown) => error);
    const third = turns.run("a", async () => "recorded", inside("third"));
    await settle();
    expect(waits).toEqual(["second", "third"]);
    first.end();
    await running;
    expect(await second).toMatchObject({ message: "no place" });
    expect(refused).not.toHaveBeenCalled();
    await expect(third).resolves.toBe("recorded");
    await turns.run("a", async () => {}, inside("fourth"));
    expect(waits).toEqual(["second", "third"]);
  });

  it("answers PartnerBusy to a file that waited too long, or that comes after too many", async () => {
    const turns = new PartnerTurns({ waitMs: 1_000, mostWaiting: 2 });
    const first = held();
    const running = turns.run("a", () => first.done);
    const ran = vi.fn(async () => {});
    const early = turns.run("a", ran).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    const late = turns.run("a", ran);
    await expect(turns.run("a", ran)).rejects.toBeInstanceOf(PartnerBusy);
    await vi.advanceTimersByTimeAsync(500);
    expect(await early).toBeInstanceOf(PartnerBusy);
    expect(ran).not.toHaveBeenCalled();
    // The one that gave up is not in front of those that still wait.
    first.end();
    await Promise.all([running, late]);
    expect(ran).toHaveBeenCalledTimes(1);
  });
});
