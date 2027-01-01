import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { loadMetrics } from "./metrics-catalogue.ts";
import { type Read, readsOf } from "./promql.ts";

/*
 * For the tests of the alerts (metrics-catalogue.test.ts) and of the dashboards (dashboards.test.ts):
 * what an expression asks that no series of contracts/metrics/metrics.json has.
 */

export const ROOT = new URL("../../../", import.meta.url);
export const read = (path: string) => readFileSync(fileURLToPath(new URL(path, ROOT)), "utf8");
const { labels, metrics, external } = loadMetrics();

/** Prometheus adds these to every series it scrapes. */
const SCRAPED = ["job", "instance", "service"];

/** What an expression may read: each metric by the name of its series, with its labels. */
export const series = new Map<string, readonly string[]>();
for (const { name, labels: of } of external) series.set(name, [...of, ...SCRAPED]);
for (const { name, type, labels: of } of metrics) {
  const all = [...of, ...SCRAPED];
  if (type !== "histogram") series.set(name, all);
  else {
    series.set(`${name}_bucket`, [...all, "le"]);
    series.set(`${name}_sum`, all);
    series.set(`${name}_count`, all);
  }
}

type Rules = { groups: { rules: { alert?: string; expr: string }[] }[] };
/** The alerts of Prometheus. */
export const rules = (
  parse(read("infra/observability/prometheus/alerts.yml")) as Rules
).groups.flatMap((group) => group.rules);

type Scrape = {
  scrape_configs: { job_name: string; dns_sd_configs?: { names: string[] }[] }[];
};
const scraped = (parse(read("infra/observability/prometheus/prometheus.yml")) as Scrape)
  .scrape_configs;

/** The values of the labels that have a list, here or in the file that names them. */
const VALUES = new Map<string, readonly string[]>([
  ...Object.entries(labels).flatMap(([label, bound]) =>
    "values" in bound ? [[label, bound.values] as const] : [],
  ),
  ["job", scraped.map((job) => job.job_name)],
  // `service` is the name that a replica was found under.
  ["service", scraped.flatMap((job) => (job.dns_sd_configs ?? []).flatMap(({ names }) => names))],
  ["alertname", rules.flatMap((rule) => rule.alert ?? [])],
  ["alertstate", ["pending", "firing"]],
  ["method", ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "other"]],
  [
    "route",
    [
      "/healthz",
      "other",
      ...["api", "translator"].flatMap((service) =>
        Object.keys(
          (parse(read(`contracts/openapi/${service}.yaml`)) as { paths: object }).paths,
        ).map((path) => path.replace(/\{([^}]+)\}/g, ":$1")),
      ),
    ],
  ],
]);

/** The values a matcher names that its label never has: each side of a `|` must match one. */
function noValue({ metric, matchers }: Read): string[] {
  return matchers.flatMap(({ label, operator, value }) => {
    const has = VALUES.get(label);
    // A variable of a dashboard stands for values that the series have.
    if (has === undefined || value.startsWith("$")) return [];
    const asked = operator.endsWith("~") ? value.split("|") : [value];
    return asked
      .filter((one) =>
        operator.endsWith("~")
          ? !has.some((each) => new RegExp(`^(?:${one})$`).test(each))
          : !has.includes(one),
      )
      .map((one) => `${metric} never has ${label} ${one}`);
  });
}

/** What an expression asks that no series has. */
export function unknown(expression: string): string[] {
  return readsOf(expression).flatMap((asks) => {
    const has = series.get(asks.metric);
    if (has === undefined) return [`${asks.metric} is not in the catalogue`];
    return [
      ...asks.labels
        .filter((label) => !has.includes(label))
        .map((label) => `${asks.metric} has no ${label}`),
      ...noValue(asks),
    ];
  });
}
