import { describe, expect, it } from "vitest";
import { type Fault, scriptedFaults } from "../core/faults.ts";
import { type SimProcess, Simulation } from "../core/simulation.ts";
import { Leases } from "./leases.ts";

const TTL_MS = 60_000;
const forever = new Promise<void>(() => {});

/** Replicas that ask for the leases of some names every second, and work a minute under each. */
async function play(
  names: readonly string[],
  options: { replicas?: readonly string[]; faults?: readonly Fault[]; restartAt?: number } = {},
) {
  const { replicas = ["a", "b"], faults = [], restartAt } = options;
  const simulation = new Simulation({ seed: 1, faults: scriptedFaults(faults) });
  const leases = new Leases(simulation);
  const turns: { name: string; who: string; from: number; to: number; lost: boolean }[] = [];
  const replica = async (process: SimProcess) => {
    for (const name of names) {
      void (async () => {
        for (;;) {
          await leases.hold(name, process, TTL_MS, async ({ signal }) => {
            const turn = { name, who: process.name, from: simulation.now, to: 0, lost: false };
            turns.push(turn);
            for (let s = 0; s < 60 && !signal.aborted; s++) await simulation.sleep(1_000);
            Object.assign(turn, { to: simulation.now, lost: signal.aborted });
          });
          await simulation.sleep(1_000);
        }
      })();
    }
    await forever;
  };
  await simulation.run({
    setUp: () => {
      for (const name of replicas) simulation.service(name, replica);
      if (restartAt !== undefined) simulation.after(restartAt, () => leases.restart());
    },
    settled: () => false,
    limitMs: 300_000,
  });
  return turns.filter((turn) => turn.to > 0);
}

type Turns = Awaited<ReturnType<typeof play>>;
/** The longest time two replicas work under one name together, in ms. */
const together = (turns: Turns) =>
  Math.max(
    0,
    ...turns.flatMap((one) =>
      turns
        .filter((two) => two !== one && two.name === one.name && two.from >= one.from)
        .map((two) => Math.min(one.to, two.to) - two.from),
    ),
  );

describe("the leases of the connectors", () => {
  it("lets one replica work under a name at a time", async () => {
    const turns = await play(["sweep"]);
    expect(new Set(turns.map((turn) => turn.who)).size).toBe(2);
    expect(together(turns)).toBe(0);
    expect(turns.every((turn) => !turn.lost)).toBe(true);
  });

  it("are free when the database restarts, and the one that held them learns it at its renewal", async () => {
    const turns = await play(["sweep"], { restartAt: 30_000 });
    expect(together(turns)).toBeGreaterThan(5_000);
    expect(together(turns)).toBeLessThan(TTL_MS / 3 + 2_000);
    expect(turns[0]).toMatchObject({ lost: true });
  });

  it("are lost together with the connection of their replica", async () => {
    const lost: Fault = { at: "a database renew lease #1", kind: "lost-call", ms: 0 };
    const turns = await play(["sweep", "folder"], { replicas: ["a"], faults: [lost] });
    const first = turns.filter((turn) => turn.from < 1_000);
    expect(first.map((turn) => turn.name).sort()).toEqual(["folder", "sweep"]);
    expect(first.every((turn) => turn.lost && turn.to < 25_000)).toBe(true);
  });
});
