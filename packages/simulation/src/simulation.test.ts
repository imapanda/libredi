import { describe, expect, it } from "vitest";
import { FAULT_KINDS } from "./core/faults.ts";
import { explore } from "./explore.ts";
import { report } from "./report.ts";
import { fewest, shrink } from "./shrink.ts";
import { planOf, simulate } from "./simulate.ts";
import type { World } from "./world/world.ts";

describe("the simulation", () => {
  it("keeps every promise for the seeds of each pull request", async () => {
    // Other seeds with LIBREDI_SIMULATION_FROM and LIBREDI_SIMULATION_RUNS.
    const from = Number(process.env["LIBREDI_SIMULATION_FROM"] ?? 1);
    const runs = Number(process.env["LIBREDI_SIMULATION_RUNS"] ?? 400);
    const found = await explore({ from, runs });
    const [failure] = found.failed;
    if (failure !== undefined) throw new Error(report(failure, await shrink(failure)));
    expect(found.runs).toBe(runs);
    if (runs < 400) return;
    // Each kind of fault struck, and the code met what it is written for.
    for (const kind of FAULT_KINDS) expect(found.counts.get(`fault ${kind}`), kind).toBeDefined();
    for (const met of [
      "lock waits",
      "messages retry",
      "messages dead",
      "workers ended by a document",
      "messages lost",
      "files that arrived twice",
      "messages mapped seconds after a promotion",
      "messages mapped a minute after a promotion",
      "files refused for their name",
      "files swept from in",
      "files swept from waiting",
      "confirmation acknowledged",
      "confirmation failed CONTRL_REJECTED",
      "contrl failed CONTRL_NOT_MATCHED",
      "mixed failed CONTRL_MIXED",
    ]) {
      expect(found.counts.get(met), met).toBeDefined();
    }
  });

  it("plays the same run each time for one seed, to the last line of its trace", async () => {
    const faulty = async () => {
      for (let seed = 1; ; seed++) {
        const result = await simulate(planOf(seed), { tracing: true });
        if (result.faults.length >= 3) return result;
      }
    };
    const first = await faulty();
    const second = await faulty();
    expect(first.trace.length).toBeGreaterThan(20);
    expect(second).toEqual(first);
    // And from the faults that struck, rather than drawn again.
    const script = await simulate({ ...first.plan, faults: first.faults }, { tracing: true });
    expect(script.trace).toEqual(first.trace);
  });

  it("runs a promoted version at once, because the workers are told, when nothing fails", async () => {
    // A worker that is never told reads its flows again a minute later: soon enough for most runs.
    const deaf = ({ database }: World) => {
      const usual = database.transact.bind(database);
      database.transact = (who, work) =>
        usual(who, async (tx) => {
          await work(tx);
          if (who === "promotion") tx.notifications.length = 0;
        });
    };
    const late = new Set<number>();
    for (let seed = 1; seed <= 100; seed++) {
      const plan = { ...planOf(seed), workers: 1, faults: [] };
      expect((await simulate(plan)).violation, `seed ${seed}`).toBeUndefined();
      const { violation } = await simulate(plan, { plant: deaf });
      if (violation?.invariant === "right-version") late.add(seed);
    }
    expect(late.size).toBeGreaterThan(0);
  });

  it("brings every file to a partner whose server was down for longer than the connectors try", async () => {
    let sentAgain = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const faults = ["connectors-1", "connectors-2"].flatMap((replica) =>
        ["partner-1", "partner-2"].map((partner) => ({
          at: `${replica} ${partner}-server look #1`,
          kind: "outage" as const,
          ms: 300_000,
        })),
      );
      const { violation, counts } = await simulate({ ...planOf(seed), faults });
      expect(violation).toBeUndefined();
      sentAgain += counts.get("deliveries sent again by a person") ?? 0;
    }
    expect(sentAgain).toBeGreaterThan(10);
  });

  it("plays other runs for other seeds", async () => {
    const first = await simulate(planOf(11), { tracing: true });
    const second = await simulate(planOf(12), { tracing: true });
    expect(first.trace).not.toEqual(second.trace);
  });
});

describe("a failure made smaller", () => {
  it("keeps the fewest items that still fail", async () => {
    const needed = [3, 17];
    const fails = async (items: readonly number[]) => needed.every((n) => items.includes(n));
    expect(
      await fewest(
        Array.from({ length: 40 }, (_, i) => i),
        fails,
      ),
    ).toEqual(needed);
    expect(await fewest([1, 2, 3], async () => true)).toEqual([]);
  });

  it("is the same promise, broken with less, and its report says how to play it again", async () => {
    // The hook answers 200 for a file the intake refused: one fault is enough to lose it.
    const plant = (world: World) => {
      const set = world.hooks.set.bind(world.hooks);
      world.hooks.set = (process, connectors) => {
        const usual = connectors.uploaded.bind(connectors);
        connectors.uploaded = async (...file) => {
          await usual(...file);
          return 200;
        };
        return set(process, connectors);
      };
    };
    const { failed } = await explore({ from: 1, runs: 400, plant });
    const [found] = failed;
    if (found === undefined) throw new Error("the planted bug was not found");
    const smallest = await shrink(found, { plant });
    expect(smallest.violation?.invariant).toBe(found.violation?.invariant);
    expect(smallest.faults).toHaveLength(1);
    expect(smallest.plan.files.length).toBeLessThanOrEqual(found.plan.files.length);
    expect(smallest.plan.workers).toBe(1);
    const text = report(found, smallest);
    expect(text).toContain(`--seed ${found.plan.seed}`);
    expect(text).toContain("VIOLATION of one-message-per-file");
    const plan = /--plan '(.*)'$/.exec(text)?.[1] ?? "{}";
    const again = await simulate(JSON.parse(plan), { plant });
    expect(again.violation).toEqual(smallest.violation);
  });
});
