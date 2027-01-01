import { describe, expect, it, vi } from "vitest";
import { waitFor } from "./startup.ts";

const refused = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

/** Waits on a fake clock, and keeps what is logged and how long each wait was. */
async function run(
  attempt: (tries: number) => Promise<string>,
  options: { giveUpAfterMs?: number; signal?: AbortSignal; random?: () => number } = {},
) {
  vi.useFakeTimers();
  try {
    const logged: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
    const log =
      (level: string) =>
      (msg: string, fields: Record<string, unknown> = {}) =>
        void logged.push({ level, msg, fields });
    const at: number[] = [];
    const began = Date.now();
    const result = waitFor(
      () => {
        at.push(Date.now() - began);
        return attempt(at.length);
      },
      {
        what: "database",
        logger: { info: log("info"), warn: log("warn"), debug: log("debug") },
        mayPass: (error) => (error as { code?: string }).code === "ECONNREFUSED",
        now: Date.now,
        random: () => 1,
        ...options,
      },
    ).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.runAllTimersAsync();
    return { ...((await result) as { value?: string; error?: unknown }), logged, at };
  } finally {
    vi.useRealTimers();
  }
}

describe("waitFor", () => {
  it("says nothing when what it waits for is there", async () => {
    const { value, logged, at } = await run(async () => "ready");
    expect([value, logged, at]).toEqual(["ready", [], [0]]);
  });

  it("tries later and later, ten seconds apart at most, and says so now and then", async () => {
    const { value, logged, at } = await run(async (tries) => {
      if (tries < 14) throw refused();
      return "ready";
    });
    expect(value).toBe("ready");
    const waits = at.slice(1).map((time, n) => time - (at[n] ?? 0));
    expect(waits.slice(0, 7)).toEqual([250, 500, 1_000, 2_000, 4_000, 8_000, 10_000]);
    expect(Math.max(...waits)).toBe(10_000);
    const warnings = logged.filter((line) => line.level === "warn");
    // 86 seconds of waiting, said three times and not thirteen, with the kind of error only.
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatchObject({
      msg: "waiting for the database to start",
      fields: { dependency: "database", tries: 1, errorCode: "ECONNREFUSED" },
    });
    expect(JSON.stringify(warnings)).not.toContain("connect");
    expect(logged.at(-1)).toMatchObject({
      level: "info",
      msg: "the database answers: the start goes on",
      fields: { tries: 14 },
    });
  });

  it("waits half of its time at least, and the rest at random", async () => {
    const once = async (tries: number) => {
      if (tries === 1) throw refused();
      return "ready";
    };
    expect((await run(once, { random: () => 0 })).at).toEqual([0, 125]);
    expect((await run(once, { random: () => 0.5 })).at).toEqual([0, 188]);
  });

  it("gives up after its time, with the last error", async () => {
    const { error, at } = await run(
      async () => {
        throw refused();
      },
      { giveUpAfterMs: 20_000 },
    );
    expect(error).toMatchObject({ code: "ECONNREFUSED" });
    expect(at.at(-1)).toBeLessThanOrEqual(20_000);
    expect(at.length).toBeGreaterThan(5);
  });

  it("does not wait for what does not pass by itself, such as a wrong password", async () => {
    const wrong = new Error("password authentication failed");
    const { error, at } = await run(async () => {
      throw wrong;
    });
    expect(error).toBe(wrong);
    expect(at).toHaveLength(1);
  });

  it("ends at once when the service is told to stop", async () => {
    const stop = new AbortController();
    const reason = new Error("stopping");
    const { error, at } = await run(
      async (tries) => {
        if (tries === 3) setTimeout(() => stop.abort(reason), 1);
        throw refused();
      },
      { signal: stop.signal },
    );
    expect(error).toBe(reason);
    expect(at).toHaveLength(3);
  });
});
