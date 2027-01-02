import { describe, expect, it } from "vitest";
import { ANSWER_TIMEOUT_MS, callsAtOnce } from "./server.ts";
import { SLOW_API_TIMEOUT_MS } from "./tool.ts";

describe("the calls of the MCP server to the api", () => {
  /** An api that answers each call when told, and the most calls it had at once. */
  const held = () => {
    const ends: (() => void)[] = [];
    const seen = { now: 0, most: 0 };
    const fetch = (async () => {
      seen.now += 1;
      seen.most = Math.max(seen.most, seen.now);
      await new Promise<void>((resolve) => ends.push(resolve));
      seen.now -= 1;
      return new Response("ok");
    }) as unknown as typeof globalThis.fetch;
    return { fetch, ends, seen };
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it("are so many at once at most, and each is made", async () => {
    const { fetch, ends, seen } = held();
    const limited = callsAtOnce(fetch, 4);
    const calls = Array.from({ length: 20 }, () => limited("http://api/messages"));
    for (let ended = 0; ended < 20; ended++) {
      await settle();
      ends[ended]?.();
    }
    const answers = await Promise.all(calls);
    expect(answers.every(({ ok }) => ok)).toBe(true);
    expect(seen.most).toBe(4);
  });

  it("leave the queue when their time is over, and give their place back when they fail", async () => {
    const { fetch, ends, seen } = held();
    const limited = callsAtOnce(fetch, 1);
    const first = limited("http://api/messages");
    await settle();
    const late = new AbortController();
    const waiting = limited("http://api/messages", { signal: late.signal });
    late.abort(new Error("too late"));
    await expect(waiting).rejects.toMatchObject({ notSent: true, cause: new Error("too late") });
    await expect(
      limited("http://api/messages", { signal: AbortSignal.abort(new Error("left")) }),
    ).rejects.toMatchObject({ notSent: true });
    ends[0]?.();
    await first;
    expect(seen.most).toBe(1);
    const failing = callsAtOnce(
      (() => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof globalThis.fetch,
      1,
    );
    for (let call = 0; call < 3; call++) {
      await expect(failing("http://api/messages")).rejects.toThrow("fetch failed");
    }
  });

  it("have the time to end before the answer of the server must", () => {
    expect(ANSWER_TIMEOUT_MS).toBeGreaterThan(SLOW_API_TIMEOUT_MS);
    expect(ANSWER_TIMEOUT_MS).toBeLessThan(180_000); // the reverse proxy
  });
});
