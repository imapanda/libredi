/*
 * Compares the results of `bench/gate.ts` for two versions of the engine, the base (main) and a
 * pull request, taken alternately on the same machine, and says whether the pull request made
 * the engine slower or hungrier by more than a threshold. docs/performance.md explains the choices.
 *
 *   node bench/compare.ts --base base-1.json --base base-2.json --pr pr-1.json --pr pr-2.json
 *        [--max-slowdown=0.2] [--max-growth=0.25] [--summary file.md] [--expect-fail]
 *
 * Exit status: 0 when no metric regressed, 1 when one did, 2 when the command line or a file is
 * wrong. With `--expect-fail` the exit status is 0 when one regressed and 1 when none did: it is
 * how the CI checks that the gate really fails on a deliberate slowdown.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";

export interface Metric {
  readonly value: number;
  readonly unit: string;
  readonly better: "higher" | "lower";
}

export interface Result {
  readonly metrics: Readonly<Record<string, Metric>>;
}

export interface Thresholds {
  /** Largest fall of a throughput, as a fraction of the base: 0.2 is 20 %. */
  readonly maxSlowdown: number;
  /** Largest rise of a quantity of memory, as a fraction of the base. */
  readonly maxGrowth: number;
  /** Spread (largest over smallest) of the runs of one side above which the machine is too noisy. */
  readonly noisySpread: number;
}

export const DEFAULTS: Thresholds = { maxSlowdown: 0.2, maxGrowth: 0.25, noisySpread: 1.3 };

export type Status = "ok" | "better" | "regression" | "noisy" | "only-base" | "only-pr";

export interface Row {
  readonly name: string;
  readonly unit: string;
  readonly better: "higher" | "lower";
  /** Median of the runs of each side; null when that side lacks the metric. */
  readonly base: number | null;
  readonly pr: number | null;
  /** (pr - base) / base, null when either is missing. */
  readonly change: number | null;
  /** Largest over smallest value of the runs of each side. */
  readonly baseSpread: number | null;
  readonly prSpread: number | null;
  readonly status: Status;
}

export interface Comparison {
  readonly rows: readonly Row[];
  /** A metric regressed: the gate fails. */
  readonly failed: boolean;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

const spread = (values: readonly number[]): number => {
  const low = Math.min(...values);
  return low > 0 ? Math.max(...values) / low : 1;
};

function collect(results: readonly Result[]): Map<string, { metric: Metric; values: number[] }> {
  const by = new Map<string, { metric: Metric; values: number[] }>();
  for (const result of results) {
    for (const [name, metric] of Object.entries(result.metrics)) {
      const seen = by.get(name);
      if (seen === undefined) {
        by.set(name, { metric, values: [metric.value] });
      } else {
        seen.values.push(metric.value);
      }
    }
  }
  return by;
}

/**
 * A metric regressed when the median of the pull request is worse than the median of the base by
 * more than the threshold, and even its best run is worse than the base's median by half of it: a
 * pull request whose runs are all slow, not one that met a slow moment. A metric whose runs vary too
 * much on either side is reported as noisy and does not fail the gate (the table says so).
 */
export function compare(
  base: readonly Result[],
  pr: readonly Result[],
  thresholds: Thresholds = DEFAULTS,
): Comparison {
  const before = collect(base);
  const after = collect(pr);
  const rows: Row[] = [];
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const b = before.get(name);
    const p = after.get(name);
    const metric = (b ?? p)?.metric as Metric;
    if (b === undefined || p === undefined) {
      rows.push({
        name,
        unit: metric.unit,
        better: metric.better,
        base: b === undefined ? null : median(b.values),
        pr: p === undefined ? null : median(p.values),
        change: null,
        baseSpread: b === undefined ? null : spread(b.values),
        prSpread: p === undefined ? null : spread(p.values),
        status: b === undefined ? "only-pr" : "only-base",
      });
      continue;
    }
    const baseMedian = median(b.values);
    const prMedian = median(p.values);
    const change = baseMedian === 0 ? 0 : (prMedian - baseMedian) / baseMedian;
    const memory = metric.better === "lower";
    const limit = memory ? thresholds.maxGrowth : thresholds.maxSlowdown;
    // Worse is a fall of a throughput, a rise of a memory.
    const worse = memory ? change > limit : change < -limit;
    const bestRun = memory ? Math.min(...p.values) : Math.max(...p.values);
    const bestWorse = memory
      ? bestRun > baseMedian * (1 + limit / 2)
      : bestRun < baseMedian * (1 - limit / 2);
    const baseSpread = spread(b.values);
    const prSpread = spread(p.values);
    let status: Status = "ok";
    if (worse && bestWorse) {
      status = "regression";
    } else if (Math.max(baseSpread, prSpread) > thresholds.noisySpread) {
      status = "noisy";
    } else if (memory ? change < -0.05 : change > 0.05) {
      status = "better";
    }
    rows.push({
      name,
      unit: metric.unit,
      better: metric.better,
      base: baseMedian,
      pr: prMedian,
      change,
      baseSpread,
      prSpread,
      status,
    });
  }
  return { rows, failed: rows.some((row) => row.status === "regression") };
}

const MARK: Record<Status, string> = {
  ok: "ok",
  better: "better",
  regression: "**REGRESSION**",
  noisy: "noisy (not judged)",
  "only-base": "only in the base",
  "only-pr": "new",
};

function format(value: number | null, unit: string): string {
  if (value === null) {
    return "-";
  }
  if (unit === "bytes") {
    return value >= 1 << 20
      ? `${(value / (1 << 20)).toFixed(1)} MiB`
      : `${(value / 1024).toFixed(1)} KiB`;
  }
  return value >= 100 ? value.toFixed(0) : value.toFixed(1);
}

/** The comparison as a Markdown table for a pull request's summary page. */
export function markdown(
  comparison: Comparison,
  thresholds: Thresholds,
  runs: [number, number],
): string {
  const lines = [
    `Engine benchmark of the pull request against its base, ${runs[0]} runs of the base and ${runs[1]} of the pull request taken alternately on one machine (medians).`,
    `A metric fails when it is worse than the base by more than ${Math.round(thresholds.maxSlowdown * 100)} % for a throughput and ${Math.round(thresholds.maxGrowth * 100)} % for a memory, in the median and in the best run.`,
    "",
    "| Metric | Base | Pull request | Change | Spread (base / PR) | |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const row of comparison.rows) {
    const change =
      row.change === null ? "-" : `${row.change >= 0 ? "+" : ""}${(row.change * 100).toFixed(1)} %`;
    const spreads =
      row.baseSpread === null || row.prSpread === null
        ? "-"
        : `${((row.baseSpread - 1) * 100).toFixed(1)} % / ${((row.prSpread - 1) * 100).toFixed(1)} %`;
    lines.push(
      `| ${row.name} (${row.unit}) | ${format(row.base, row.unit)} | ${format(row.pr, row.unit)} | ${change} | ${spreads} | ${MARK[row.status]} |`,
    );
  }
  lines.push(
    "",
    comparison.failed
      ? "**The gate fails: the engine got slower or hungrier.**"
      : "The gate passes.",
  );
  return `${lines.join("\n")}\n`;
}

function read(file: string): Result {
  const document = JSON.parse(readFileSync(file, "utf8")) as Partial<Result> & { schema?: number };
  if (document.schema !== 1 || typeof document.metrics !== "object" || document.metrics === null) {
    throw new Error(`${file} is not a result of bench/gate.ts (schema 1)`);
  }
  return document as Result;
}

function main(argv: string[]): number {
  let values: ReturnType<typeof parseArgs>["values"];
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        base: { type: "string", multiple: true },
        pr: { type: "string", multiple: true },
        "max-slowdown": { type: "string" },
        "max-growth": { type: "string" },
        summary: { type: "string" },
        "expect-fail": { type: "boolean" },
        quiet: { type: "boolean" },
      },
    }));
  } catch (error) {
    console.error(`bench/compare.ts: ${(error as Error).message}`);
    return 2;
  }
  const baseFiles = (values["base"] as string[] | undefined) ?? [];
  const prFiles = (values["pr"] as string[] | undefined) ?? [];
  if (baseFiles.length === 0 || prFiles.length === 0) {
    console.error("bench/compare.ts: give at least one --base and one --pr result");
    return 2;
  }
  const slowdown =
    values["max-slowdown"] === undefined ? DEFAULTS.maxSlowdown : Number(values["max-slowdown"]);
  const growth =
    values["max-growth"] === undefined ? DEFAULTS.maxGrowth : Number(values["max-growth"]);
  if (!(slowdown > 0 && slowdown < 1) || !(growth > 0)) {
    console.error(
      "bench/compare.ts: --max-slowdown is a fraction between 0 and 1, --max-growth above 0",
    );
    return 2;
  }
  let comparison: Comparison;
  const thresholds: Thresholds = { ...DEFAULTS, maxSlowdown: slowdown, maxGrowth: growth };
  try {
    comparison = compare(baseFiles.map(read), prFiles.map(read), thresholds);
  } catch (error) {
    console.error(`bench/compare.ts: ${(error as Error).message}`);
    return 2;
  }
  const text = markdown(comparison, thresholds, [baseFiles.length, prFiles.length]);
  if (values["quiet"] !== true) {
    console.info(text);
  }
  if (typeof values["summary"] === "string") {
    appendFileSync(values["summary"], `${text}\n`);
  }
  return values["expect-fail"] === true ? (comparison.failed ? 0 : 1) : comparison.failed ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
