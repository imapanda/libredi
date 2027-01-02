import { parseArgs } from "node:util";
import { explore } from "./explore.ts";
import { report, traceOf } from "./report.ts";
import { shrink } from "./shrink.ts";
import { planOf, type RunPlan, simulate } from "./simulate.ts";

/*
 * Plays many seeds, and says what they found:
 *
 *   node packages/simulation/src/main.ts --from 1 --runs 10000
 *   node packages/simulation/src/main.ts --seed 1234          one run, with its trace
 *   node packages/simulation/src/main.ts --plan '<json>'      a run made smaller, as printed
 *
 * It ends with 1 when a promise is broken, and 2 when it is used wrong or is itself at fault.
 */

const { values } = parseArgs({
  options: {
    from: { type: "string", default: "1" },
    runs: { type: "string", default: "1000" },
    seed: { type: "string" },
    plan: { type: "string" },
    /** Seconds after which it starts no other run. */
    seconds: { type: "string" },
    /** Failures after which it stops. */
    failures: { type: "string", default: "1" },
  },
});

const whole = (name: string, value: string): number => {
  if (!/^[0-9]{1,9}$/.test(value)) {
    console.error(`--${name} is a whole number, not ${JSON.stringify(value)}`);
    process.exit(2);
  }
  return Number(value);
};

async function playOne(plan: RunPlan): Promise<void> {
  const result = await simulate(plan, { tracing: true });
  for (const line of traceOf(result)) console.info(line);
  const { violation } = result;
  const broken = violation === undefined ? "" : `, ${violation.invariant}: ${violation.message}`;
  console.info(`\nSeed ${plan.seed}: ${result.ending}${broken}`);
  process.exitCode = violation === undefined ? 0 : 1;
}

async function playMany(): Promise<void> {
  const found = await explore({
    from: whole("from", values.from),
    runs: whole("runs", values.runs),
    mostFailures: whole("failures", values.failures),
    ...(values.seconds === undefined ? {} : { withinMs: whole("seconds", values.seconds) * 1000 }),
  });
  for (const failure of found.failed) {
    console.info(`${report(failure, await shrink(failure))}\n`);
  }
  const counts = [...found.counts].sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [what, count] of counts) console.info(`${String(count).padStart(10)}  ${what}`);
  const hours = (found.simulatedMs / 3_600_000).toFixed(1);
  const took = (found.tookMs / 1000).toFixed(0);
  console.info(
    `\n${found.runs} runs, ${hours} hours simulated in ${took} s: ${found.failed.length} failed.`,
  );
  process.exitCode = found.failed.length === 0 ? 0 : 1;
}

try {
  if (values.plan !== undefined) await playOne(JSON.parse(values.plan) as RunPlan);
  else if (values.seed !== undefined) await playOne(planOf(whole("seed", values.seed)));
  else await playMany();
} catch (error) {
  console.error(error);
  process.exitCode = 2;
}
