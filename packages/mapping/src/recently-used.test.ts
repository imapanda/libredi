import { describe, expect, it } from "vitest";
import { RecentlyUsed } from "./recently-used.ts";

const keysOf = (kept: RecentlyUsed<number>, keys: string) =>
  [...keys].filter((key) => kept.get(key) !== undefined).join("");

describe("the values used last", () => {
  it("make room by forgetting the one left alone the longest", () => {
    const kept = new RecentlyUsed<number>(3);
    for (const [n, key] of [..."abc"].entries()) kept.set(key, n);
    expect(kept.get("a")).toBe(0);
    kept.set("d", 3);
    expect(kept.size).toBe(3);
    expect(keysOf(kept, "abcd")).toBe("acd");
    expect(kept.get("b")).toBeUndefined();
  });

  it("are counted by their weight, and a heavy one takes the place of several", () => {
    const kept = new RecentlyUsed<number>(10);
    for (const key of "abcd") kept.set(key, 1, 2);
    kept.set("e", 1, 7);
    expect(keysOf(kept, "abcde")).toBe("de");
    // Put again, it weighs what it weighs now.
    kept.set("e", 2, 1);
    for (const key of "xyz") kept.set(key, 1, 2);
    expect(keysOf(kept, "dexyz")).toBe("dexyz");
  });

  it("are weighed by their key when they are put without a weight", () => {
    const kept = new RecentlyUsed<number>(10, (key) => key.length);
    for (const key of ["aaa", "bbb", "cccc"]) kept.set(key, 1);
    expect(kept.size).toBe(3);
    kept.set("d", 1);
    expect(kept.size).toBe(3);
    expect(kept.get("aaa")).toBeUndefined();
  });

  it("keep one that is heavier than the most, by itself", () => {
    const kept = new RecentlyUsed<number>(10);
    kept.set("a", 1, 2);
    kept.set("b", 2, 50);
    expect(keysOf(kept, "ab")).toBe("b");
    kept.set("c", 3, 2);
    expect(keysOf(kept, "abc")).toBe("c");
  });
});
