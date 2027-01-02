import { describe, expect, it } from "vitest";
import { sharedChecks } from "./readiness.ts";

describe("the checks of /readyz", () => {
  it("run once for the callers that ask together, and once a second at most", async () => {
    let now = 0;
    let runs = 0;
    let working = true;
    const failures: string[] = [];
    const check = sharedChecks(
      {
        database: async () => {
          runs += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (!working) throw new Error("down");
        },
      },
      (name) => failures.push(name),
      () => now,
    );
    expect(await Promise.all([check(), check(), check()])).toEqual(
      Array(3).fill({ database: "ok" }),
    );
    working = false;
    now = 999;
    expect(await check()).toEqual({ database: "ok" });
    expect(runs).toBe(1);
    now = 1_000;
    expect(await Promise.all([check(), check()])).toEqual(Array(2).fill({ database: "failed" }));
    expect(await check()).toEqual({ database: "failed" });
    expect(runs).toBe(2);
    // Said once, not once for each caller.
    expect(failures).toEqual(["database"]);
  });

  it("waits for a check that hangs, and never runs it twice at once", async () => {
    let now = 0;
    let runs = 0;
    let answer = () => {};
    const hangs = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const check = sharedChecks(
      {
        database: async () => {
          runs += 1;
          if (runs === 1) await hangs;
        },
      },
      () => {},
      () => now,
      10,
    );
    for (let probe = 0; probe < 5; probe++) {
      expect(await check()).toEqual({ database: "failed" });
      now += 1_000;
    }
    expect(runs).toBe(1);
    // It answers at last: what was asked is over, and the next probe asks again.
    answer();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await check()).toEqual({ database: "ok" });
    expect(runs).toBe(2);
  });

  it("fail when a check throws before it asks anything", async () => {
    const check = sharedChecks(
      {
        archive: () => {
          throw new Error("no folder");
        },
      },
      () => {},
    );
    expect(await check()).toEqual({ archive: "failed" });
  });
});
