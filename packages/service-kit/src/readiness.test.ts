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
});
