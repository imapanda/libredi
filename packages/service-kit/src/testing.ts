import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { MetricDescription } from "./metrics.ts";
import type { SpanData, SpanExporter } from "./tracing.ts";

/** Helpers of the tests: spans kept in memory, and an exporter that can be told to fail. */
export interface MemoryExporter extends SpanExporter {
  readonly spans: SpanData[];
  readonly batches: number[];
  fail: boolean;
}

export function memoryExporter(): MemoryExporter {
  const exporter: MemoryExporter = {
    spans: [],
    batches: [],
    fail: false,
    async export(spans) {
      if (exporter.fail) throw new Error("the collector is down");
      exporter.batches.push(spans.length);
      exporter.spans.push(...spans);
    },
  };
  return exporter;
}

/** A metric of contracts/metrics/metrics.json. */
interface CataloguedMetric extends MetricDescription {
  readonly from: readonly string[];
}

/**
 * The metrics that contracts/metrics/metrics.json says a service exports, by name, for its test to
 * compare with what its registry holds (`Registry.describe`, {@link byName}): a metric that
 * disappears, or whose type, labels or help change, then fails a test until the catalogue, which the
 * alerts and the dashboards are checked against, says so too.
 */
export function cataloguedMetrics(service: string): MetricDescription[] {
  const { metrics } = JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../../../contracts/metrics/metrics.json", import.meta.url)),
      "utf8",
    ),
  ) as { metrics: CataloguedMetric[] };
  return byName(
    metrics
      .filter(({ from }) => from.includes(service))
      .map(({ name, type, help, labels }) => ({ name, type, help, labels })),
  );
}

/** What to do when the two differ, for the message of the test. */
export const CATALOGUE_HINT =
  "write the metric in contracts/metrics/metrics.json, then run: pnpm --filter @libredi/contracts generate:metrics";

export const byName = (metrics: readonly MetricDescription[]): MetricDescription[] =>
  [...metrics].sort((a, b) => (a.name < b.name ? -1 : 1));
