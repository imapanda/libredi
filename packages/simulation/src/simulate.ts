import { Dice } from "./core/dice.ts";
import {
  FAULT_KINDS,
  type Fault,
  type FaultProfile,
  randomFaults,
  scriptedFaults,
} from "./core/faults.ts";
import {
  type Ending,
  HarnessError,
  type Latency,
  Simulation,
  type TraceLine,
  type Violation,
} from "./core/simulation.ts";
import { Invariants } from "./invariants.ts";
import { Workload } from "./workload.ts";
import { World, type WorldOptions } from "./world/world.ts";

/*
 * One run, from its seed: how many replicas, how fast, which files and which faults are all drawn
 * from it. The same seed gives the same run, on any machine.
 */

export interface RunPlan extends WorldOptions {
  readonly seed: number;
  /** The files of the run, by number: each number draws its own file. */
  readonly files: readonly number[];
  /** The files are sent within so many ms of the start. */
  readonly withinMs: number;
  readonly latency: Latency;
  /** What can go wrong; or the faults themselves, to play a run again. */
  readonly faults: FaultProfile | readonly Fault[];
}

export interface RunResult {
  readonly plan: RunPlan;
  readonly ending: Ending;
  readonly violation: Violation | undefined;
  /** The faults that struck: with the seed, the whole run. */
  readonly faults: readonly Fault[];
  readonly trace: readonly TraceLine[];
  readonly counts: ReadonlyMap<string, number>;
  /** Milliseconds the run simulated. */
  readonly simulatedMs: number;
}

/** A day of the run: every retry, sweep and lease has ended long before. */
const LIMIT_MS = 24 * 3_600_000;

/** What a seed makes of a run. */
export function planOf(seed: number): RunPlan {
  const dice = new Dice(seed);
  // A few kinds of fault in each run, rather than all in all: each then shows what it can do.
  const kinds = FAULT_KINDS.filter((kind) => dice.chance(`kind ${kind}`, 0.35));
  const calm = dice.chance("calm", 0.05);
  return {
    seed,
    workers: dice.between("workers", 1, 3),
    workerConcurrency: dice.between("worker concurrency", 1, 3),
    workerBatch: dice.pick("worker batch", [1, 1, 3]),
    chainSteps: dice.chance("chain steps", 0.75),
    apis: dice.between("apis", 1, 2),
    connectors: dice.between("connectors", 1, 2),
    files: Array.from({ length: dice.between("files", 1, 7) }, (_, i) => i + 1),
    withinMs: dice.pick("within", [100, 2_000, 30_000]),
    latency: {
      usual: dice.pick("latency", [1, 5, 40]),
      tail: dice.pick("latency tail", [20, 500, 3_000]),
      tailChance: dice.pick("latency tail chance", [0.01, 0.1]),
    },
    faults: {
      kinds: kinds.length === 0 ? FAULT_KINDS : kinds,
      rate: dice.pick("fault rate", [0.003, 0.01, 0.04]),
      most: calm ? 0 : dice.pick("most faults", [1, 3, 8]),
      untilMs: 20 * 60_000,
    },
  };
}

const isScript = (faults: RunPlan["faults"]): faults is readonly Fault[] => Array.isArray(faults);

export interface RunOptions {
  /** Keeps the trace. */
  readonly tracing?: boolean;
  /** Changes the world before the run starts: how the tests plant a bug to be found. */
  readonly plant?: (world: World) => void;
  /** How long a run may last, in ms of the run. Default: a day. */
  readonly limitMs?: number;
}

/** Plays a run. It throws a HarnessError, with the seed, when the simulation itself is at fault. */
export async function simulate(plan: RunPlan, options: RunOptions = {}): Promise<RunResult> {
  const dice = new Dice(plan.seed);
  const simulation = new Simulation({
    seed: plan.seed,
    latency: plan.latency,
    tracing: options.tracing ?? false,
    faults: isScript(plan.faults) ? scriptedFaults(plan.faults) : randomFaults(dice, plan.faults),
  });
  const world = new World(simulation, plan);
  const workload = new Workload(world, simulation);
  const invariants = new Invariants(simulation, world, workload);
  options.plant?.(world);
  const ending = await simulation
    .run({
      setUp: () => {
        world.start();
        workload.start(plan.files, plan.withinMs);
      },
      settled: () => world.left().length === 0,
      limitMs: options.limitMs ?? LIMIT_MS,
    })
    .catch((error: unknown) => {
      throw new HarnessError(`seed ${plan.seed}: ${String(error)}`, { cause: error });
    });
  if (ending === "settled") invariants.atTheEnd();
  if (ending === "out of time") invariants.stuck(world.left());
  return {
    plan,
    ending: simulation.violation === undefined ? ending : "violation",
    violation: simulation.violation,
    faults: simulation.faults.struck,
    trace: simulation.trace,
    counts: simulation.counts,
    simulatedMs: simulation.now,
  };
}
