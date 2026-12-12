import { describe, expect, it } from "vitest";
import { IdempotencyKeyReused, IdempotentResults } from "./idempotency.ts";

/** A result of `bytes` bytes as JSON: a mapping run that gives back a large output. */
const output = (bytes: number) => ({ output: { text: "x".repeat(bytes - 21) } });

describe("IdempotentResults", () => {
  it("answers a retry with the first result, and refuses the key for another request", async () => {
    const results = new IdempotentResults();
    let runs = 0;
    const work = async () => {
      runs++;
      return { valid: true };
    };
    expect(await results.run("t", "k1", { a: 1 }, work)).toEqual({
      result: { valid: true },
      replayed: false,
    });
    expect(await results.run("t", "k1", { a: 1 }, work)).toEqual({
      result: { valid: true },
      replayed: true,
    });
    expect(runs).toBe(1);
    await expect(results.run("t", "k1", { a: 2 }, work)).rejects.toBeInstanceOf(
      IdempotencyKeyReused,
    );
  });

  it("keeps the results within their budget in bytes, whatever their number (#531)", async () => {
    const results = new IdempotentResults({ maxBytes: 4 * 1024 * 1024 });
    // 1 000 keyed runs of 400 KB each: 400 MB if every one were kept.
    for (let i = 0; i < 1000; i++) {
      await results.run("t", `key-${i}`, { i }, async () => output(400_000));
    }
    expect(results.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(results.size).toBe(10);
    // The most recent are kept, the oldest dropped first.
    expect((await results.run("t", "key-999", { i: 999 }, async () => ({}))).replayed).toBe(true);
    let again = false;
    await results.run("t", "key-0", { i: 0 }, async () => {
      again = true;
      return output(100);
    });
    expect(again).toBe(true);
  });

  it("answers a result over its limit, but does not keep it: a retry does the work again", async () => {
    const results = new IdempotentResults({ maxEntryBytes: 1000 });
    let runs = 0;
    const large = async () => {
      runs++;
      return output(5000);
    };
    expect((await results.run("t", "big", {}, large)).replayed).toBe(false);
    expect((await results.run("t", "big", {}, large)).replayed).toBe(false);
    expect(runs).toBe(2);
    expect(results.bytes).toBe(0);
    expect(results.size).toBe(0);
  });

  it("answers a result that JSON cannot write, and does not keep it", async () => {
    const results = new IdempotentResults();
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect((await results.run("t", "odd", {}, async () => circular)).result).toBe(circular);
    expect(results.size).toBe(0);
    expect(results.bytes).toBe(0);
  });

  it("does not keep an error, and counts nothing for it", async () => {
    const results = new IdempotentResults();
    await expect(
      results.run("t", "fails", {}, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(results.size).toBe(0);
    expect(results.bytes).toBe(0);
    expect((await results.run("t", "fails", {}, async () => output(100))).replayed).toBe(false);
  });

  it("counts a result once when the same key is run again after it expired", async () => {
    let now = 0;
    const results = new IdempotentResults({ ttlMs: 1000, now: () => now });
    await results.run("t", "k", {}, async () => output(1000));
    const first = results.bytes;
    now = 2000;
    await results.run("t", "k", {}, async () => output(1000));
    expect(results.bytes).toBe(first);
    expect(results.size).toBe(1);
  });
});
