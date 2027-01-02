import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { deflateRaw, inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { Dice } from "./dice.ts";
import { type Fault, type FaultKind, randomFaults, scriptedFaults } from "./faults.ts";
import { EPOCH, HarnessError, type SimProcess, Simulation } from "./simulation.ts";

/** A run of 10 minutes at most, over when `done` says so. */
async function play(
  code: (simulation: Simulation) => void,
  options: { seed?: number; faults?: readonly Fault[]; done?: () => boolean } = {},
): Promise<Simulation> {
  const simulation = new Simulation({
    seed: options.seed ?? 1,
    faults: scriptedFaults(options.faults ?? []),
    tracing: true,
  });
  await simulation.run({
    setUp: () => code(simulation),
    settled: options.done ?? (() => false),
    limitMs: 600_000,
  });
  return simulation;
}

const fault = (at: string, kind: FaultKind, ms = 0): Fault => ({ at, kind, ms });
const forever = new Promise<void>(() => {});

/** A call to a counter outside, which a fault can strike. */
const add = (simulation: Simulation, outside: { total: number }) =>
  simulation.call({
    to: "counter",
    what: "add",
    faults: ["crash", "crash-after", "lost-call", "lost-answer", "slow", "pause", "clock", "stop"],
    lost: () => new Error("lost"),
    refusal: () => new Error("refused"),
    run: () => ++outside.total,
  });

describe("the dice", () => {
  it("gives the same number for the same seed and address, and others for others", () => {
    const rolls = (seed: number) =>
      ["a", "b", "a 1"].map((address) => new Dice(seed).roll(address));
    expect(rolls(7)).toEqual(rolls(7));
    expect(new Set([...rolls(7), ...rolls(8)]).size).toBe(6);
  });

  it("spreads its numbers evenly, for addresses that differ by a digit", () => {
    const dice = new Dice(3);
    const tenths = Array.from({ length: 10 }, () => 0);
    for (let i = 0; i < 10_000; i++) {
      const tenth = Math.floor(dice.roll(`worker-1 COMMIT #${i}`) * 10);
      tenths[tenth] = (tenths[tenth] ?? 0) + 1;
    }
    for (const count of tenths) expect(Math.abs(count - 1000)).toBeLessThan(150);
  });
});

describe("the scheduler", () => {
  it("runs code in the order of virtual time, whatever the machine does", async () => {
    const seen: string[] = [];
    await play((simulation) => {
      for (const [name, ms] of [
        ["late", 2_000],
        ["soon", 10],
        ["middle", 500],
      ] as const) {
        simulation.service(name, async () => {
          await simulation.sleep(ms);
          seen.push(`${name} ${simulation.now}`);
          await forever;
        });
      }
    });
    expect(seen).toEqual(["soon 10", "middle 500", "late 2000"]);
  });

  it("gives the code its clock, its timers and its random numbers, and takes them back", async () => {
    const real = { Date, setTimeout, setInterval, random: Math.random };
    const draw = async (seed: number) => {
      const drawn: unknown[] = [];
      await play(
        (simulation) => {
          simulation.service("one", async () => {
            drawn.push(Date.now() - EPOCH, new Date() instanceof Date, new Date(5).getTime());
            drawn.push(Math.random(), randomUUID(), randomBytes(4).toString("hex"));
            await new Promise<void>((resolve) => setTimeout(resolve, 1_500));
            drawn.push(Date.now() - EPOCH);
            await forever;
          });
        },
        { seed },
      );
      return drawn;
    };
    const first = await draw(1);
    expect(first.slice(0, 3)).toEqual([0, true, 5]);
    expect(first.at(-1)).toBe(1_500);
    expect(await draw(1)).toEqual(first);
    expect((await draw(2))[4]).not.toBe(first[4]);
    expect({ Date, setTimeout, setInterval, random: Math.random }).toEqual(real);
    expect(Math.abs(Date.now() - EPOCH)).toBeGreaterThan(60_000);
  });

  it("waits for nothing of the machine: a sleep and a compression are the run's too", async () => {
    // Taken as the module loads, as the code under test does.
    const pack = promisify(deflateRaw);
    const seen: unknown[] = [];
    await play((simulation) => {
      simulation.service("one", async () => {
        seen.push(await sleep(2_500, "slept"), simulation.now);
        const packed = await pack(Buffer.from("a".repeat(1_000)));
        seen.push(inflateRawSync(packed).length, simulation.now);
        const stop = new AbortController();
        simulation.after(100, () => stop.abort());
        seen.push(await sleep(5_000, undefined, { signal: stop.signal }).catch((e) => e.name));
        seen.push(simulation.now);
        const limit = AbortSignal.timeout(400);
        const from = performance.now();
        seen.push(await sleep(5_000, undefined, { signal: limit }).catch((e) => e.name));
        seen.push(performance.now() - from, limit.reason.name);
        await forever;
      });
    });
    const before = ["slept", 2_500, 1_000, 2_500, "AbortError", 2_600];
    expect(seen).toEqual([...before, "AbortError", 400, "TimeoutError"]);
    // Out of a run, Node.js's own.
    expect(inflateRawSync(await pack(Buffer.from("out"))).toString()).toBe("out");
    expect(await sleep(1, "real")).toBe("real");
    expect(AbortSignal.timeout(60_000).aborted).toBe(false);
  });

  it("stops an interval that is cleared, and one whose process is dead", async () => {
    const ticks = { cleared: 0, dead: 0 };
    await play((simulation) => {
      simulation.service("one", async () => {
        const timer = setInterval(() => {
          if (++ticks.cleared === 3) clearInterval(timer);
        }, 100);
        await forever;
      });
      const other = simulation.service("other", async (process) => {
        if (process.incarnation === 1) setInterval(() => ticks.dead++, 100);
        await forever;
      });
      simulation.after(450, () => other.current.kill());
    });
    expect(ticks).toEqual({ cleared: 3, dead: 4 });
  });

  it("drops the code of a process that dies where it waits, and starts it again", async () => {
    const seen: string[] = [];
    await play((simulation) => {
      const service = simulation.service("one", async (process) => {
        seen.push(`starts ${process.incarnation}`);
        await simulation.sleep(1_000);
        seen.push(`goes on ${process.incarnation}`);
        await forever;
      });
      simulation.after(500, () => service.current.kill());
    });
    expect(seen).toEqual(["starts 1", "starts 2", "goes on 2"]);
  });

  it("gives a process back to the code that an event wakes: its timers and calls are its own", async () => {
    const seen: string[] = [];
    await play((simulation) => {
      const service = simulation.service("one", async (process) => {
        if (process.incarnation > 1) return forever;
        // An event of the process that no code awaits, as the loss of a connection is.
        simulation.after(
          100,
          () => {
            seen.push(simulation.current.name);
            setInterval(() => seen.push("tick"), 100);
          },
          process,
        );
        return forever;
      });
      simulation.after(350, () => service.current.kill());
    });
    expect(seen).toEqual(["one", "tick", "tick"]);
  });

  it("ends a process whose timer throws, as Node.js does", async () => {
    const simulation = await play((run) => {
      run.service("one", async (process) => {
        if (process.incarnation === 1) {
          setTimeout(() => {
            throw new Error("not caught");
          }, 100);
        }
        return forever;
      });
    });
    expect(simulation.trace.map((line) => line.text)).toContain("uncaught: Error: not caught");
    expect(simulation.trace.some((line) => line.text.startsWith("is gone"))).toBe(true);
  });

  it("stops the run when its own error is caught by the code under test", async () => {
    const broken = play((simulation) => {
      simulation.after(10, () => {
        void (async () => simulation.sleep(1))().catch(() => undefined);
      });
    });
    await expect(broken).rejects.toThrow("no process is running this code");
  });

  it("starts a service again when its code fails", async () => {
    let starts = 0;
    const simulation = await play((run) => {
      run.service("one", async () => {
        if (++starts < 3) throw new Error("no connection");
        await forever;
      });
    });
    expect(starts).toBe(3);
    expect(simulation.trace.map((line) => line.text)).toContain("exits: Error: no connection");
  });

  it("asks a process to stop, and kills it 10 s later when it has not ended", async () => {
    const ends: string[] = [];
    await play((simulation) => {
      const watch = (name: string, code: (process: SimProcess) => Promise<void>) => {
        const service = simulation.service(name, async (process) => {
          if (process.incarnation > 1) return forever;
          process.onExit(() => ends.push(`${name} ${simulation.now}`));
          return code(process);
        });
        simulation.after(100, () => simulation.stop(service.current));
      };
      watch("polite", (process) => {
        const { signal } = process.stopping;
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
      });
      watch("deaf", () => forever);
    });
    expect(ends).toEqual(["polite 100", "deaf 10100"]);
  });

  it("throws what is wrong with the simulation itself, rather than going on", async () => {
    const broken = play((simulation) => {
      simulation.service("one", async () => {
        throw new HarnessError("a statement nobody modelled");
      });
    });
    await expect(broken).rejects.toThrow("a statement nobody modelled");
    expect(Date.now()).toBeGreaterThan(0);
  });
});

describe("a call, struck by", () => {
  const address = "one counter add #1";
  /** What the caller hears of two calls in a row, and what was done outside. */
  async function strike(kind: FaultKind | undefined, ms = 0) {
    const outside = { total: 0 };
    const heard: string[] = [];
    await play(
      (simulation) => {
        simulation.service("one", async (process) => {
          const say = (text: string) =>
            heard.push(`${process.incarnation}: ${text} ${Math.round(simulation.now / 1000)}s`);
          for (let i = 0; i < 2; i++) {
            await add(simulation, outside).then(
              (total) => say(`got ${total}`),
              (error: Error) => say(error.message),
            );
          }
          say(`clock ${Math.round((Date.now() - EPOCH - simulation.now) / 1000)}`);
          await forever;
        });
      },
      { faults: kind === undefined ? [] : [fault(address, kind, ms)] },
    );
    return { heard: heard.map((line) => line.replace(/ \d+s$/, "")), lines: heard, outside };
  }

  it("nothing: both are done and answered", async () => {
    const { heard, outside } = await strike(undefined);
    expect(heard).toEqual(["1: got 1", "1: got 2", "1: clock 0"]);
    expect(outside.total).toBe(2);
  });

  it("a crash: nothing was done, and the process starts again", async () => {
    const { heard } = await strike("crash");
    expect(heard).toEqual(["2: got 1", "2: got 2", "2: clock 0"]);
  });

  it("a crash after: it was done, and nobody heard of it", async () => {
    const { heard, outside } = await strike("crash-after");
    expect(heard).toEqual(["2: got 2", "2: got 3", "2: clock 0"]);
    expect(outside.total).toBe(3);
  });

  it("a lost call: an error, and nothing done", async () => {
    expect((await strike("lost-call")).heard).toEqual(["1: lost", "1: got 1", "1: clock 0"]);
  });

  it("a lost answer: an error for what was done", async () => {
    expect((await strike("lost-answer")).heard).toEqual(["1: lost", "1: got 2", "1: clock 0"]);
  });

  it("a refusal: an error of the other side, which did nothing", async () => {
    expect((await strike("refused")).heard).toEqual(["1: refused", "1: got 1", "1: clock 0"]);
  });

  it("an outage: every call is refused until it ends", async () => {
    expect((await strike("outage", 300_000)).heard).toEqual([
      "1: refused",
      "1: refused",
      "1: clock 0",
    ]);
  });

  it("slowness: an answer that comes late", async () => {
    expect((await strike("slow", 70_000)).lines[0]).toBe("1: got 1 70s");
  });

  it("a pause of the process: the answer waits for it", async () => {
    expect((await strike("pause", 90_000)).lines[0]).toBe("1: got 1 90s");
  });

  it("a jump of the clock: nothing but the time it tells", async () => {
    const { heard } = await strike("clock", -3_600_000);
    expect(heard).toEqual(["1: got 1", "1: got 2", "1: clock -3600"]);
  });

  it("the death of who answers: an error at once, and the caller's time limit otherwise", async () => {
    const heard: string[] = [];
    await play((simulation) => {
      const server = simulation.service("server", () => forever);
      simulation.service("client", async () => {
        await simulation.sleep(10);
        const ask = (timeoutMs: number) =>
          simulation
            .call({
              to: "server",
              what: "ask",
              faults: [],
              server: () => server.current,
              timeoutMs,
              lost: () => new Error("reset"),
              run: () => forever,
            })
            .catch((error: Error) => heard.push(`${error.message} ${simulation.now > 5_000}`));
        await ask(2_000);
        simulation.after(4_000, () => server.current.kill());
        await ask(60_000);
        await forever;
      });
    });
    expect(heard).toEqual(["server: no answer within 2000 ms false", "reset true"]);
  });
});

describe("the faults of a seed", () => {
  const profile = { kinds: ["crash", "slow"] as const, rate: 0.5, most: 3, untilMs: 1_000 };
  const draw = (seed: number) => {
    const plan = randomFaults(new Dice(seed), profile);
    for (let i = 0; i < 50; i++) plan.strike(`a #${i}`, ["crash", "slow", "clock"], i);
    return plan.struck;
  };

  it("are the same each time, of the kinds asked for, and bounded in number", () => {
    expect(draw(1)).toEqual(draw(1));
    expect(draw(1)).not.toEqual(draw(2));
    expect(draw(1)).toHaveLength(3);
    expect(draw(1).every(({ kind }) => kind === "crash" || kind === "slow")).toBe(true);
  });

  it("do not strike once their time has passed", () => {
    const plan = randomFaults(new Dice(1), { ...profile, rate: 1 });
    expect(plan.strike("late", ["crash"], 1_001)).toBeUndefined();
    expect(plan.strike("in time", ["crash"], 1_000)).toBeDefined();
  });
});

afterEach(() => {
  // A run that failed half-way must not leave its clock to the next test.
  expect(Date.name).toBe("Date");
});
