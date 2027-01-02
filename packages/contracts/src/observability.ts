import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { loadMetrics } from "./metrics-catalogue.ts";
import { joinsOf, type Read, readsOf } from "./promql.ts";

/*
 * For the tests of the alerts (metrics-catalogue.test.ts) and of the dashboards (dashboards.test.ts):
 * what an expression asks that no series of contracts/metrics/metrics.json has.
 */

export const ROOT = new URL("../../../", import.meta.url);
export const read = (path: string) => readFileSync(fileURLToPath(new URL(path, ROOT)), "utf8");
const { labels, metrics, external } = loadMetrics();

/** Prometheus adds these to every series it scrapes, and `service` to those of a service. */
const SCRAPED = ["job", "instance"];

/** What an expression may read: each metric by the name of its series, with its labels. */
export const series = new Map<string, readonly string[]>();
for (const { name, labels: of } of external) series.set(name, [...of, ...SCRAPED]);
for (const { name, type, labels: of, from } of metrics) {
  const service = from.some((path) => !path.startsWith("scripts/"));
  const all = [...of, ...SCRAPED, ...(service ? ["service"] : [])];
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

/** The services that Prometheus finds: `service` is the name that a replica was found under. */
export const services = scraped.flatMap((job) =>
  (job.dns_sd_configs ?? []).flatMap(({ names }) => names),
);

/** The routes that each service declares, as the metrics name them; the others say `other`. */
const ROUTES: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  services.map((service) => [
    service,
    [
      "/healthz",
      "other",
      ...(service === "api" || service === "translator"
        ? Object.keys(
            (parse(read(`contracts/openapi/${service}.yaml`)) as { paths: object }).paths,
          ).map((path) => path.replace(/\{([^}]+)\}/g, ":$1"))
        : []),
    ],
  ]),
);

/** The values of the labels that have a list, here or in the file that names them. */
const VALUES = new Map<string, readonly string[]>([
  ...Object.entries(labels).flatMap(([label, bound]) =>
    "values" in bound ? [[label, bound.values] as const] : [],
  ),
  ["job", scraped.map((job) => job.job_name)],
  ["service", services],
  ["alertname", rules.flatMap((rule) => rule.alert ?? [])],
  ["alertstate", ["pending", "firing"]],
  ["method", ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "other"]],
  ["route", Object.values(ROUTES).flat()],
]);

/** The values of a label in a metric, for one service when the expression names it. */
function valuesOf({ metric, matchers }: Read, label: string): readonly string[] | undefined {
  const service = matchers.find((one) => one.label === "service" && one.operator === "=")?.value;
  if (label === "route" && service !== undefined) return ROUTES[service];
  const name = metric.replace(/_(?:bucket|sum|count)$/, "");
  return metrics.find((one) => one.name === name)?.values?.[label] ?? VALUES.get(label);
}

/** The values a matcher names that its label never has: each side of a `|` must match one. */
function noValue(asks: Read): string[] {
  const { metric, matchers } = asks;
  return matchers.flatMap(({ label, operator, value }) => {
    const has = valuesOf(asks, label);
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
  const reads = readsOf(expression);
  const joins = joinsOf(expression).flatMap(({ word, label }) => {
    // Both sides of a join have its labels; one side has what group_left takes from it.
    const having = reads.filter(({ metric }) => series.get(metric)?.includes(label)).length;
    return having >= (word === "on" || word === "ignoring" ? 2 : 1)
      ? []
      : [`${word} (${label}): not a label of its two sides`];
  });
  return [
    ...reads.flatMap((asks) => {
      const has = series.get(asks.metric);
      if (has === undefined) return [`${asks.metric} is not in the catalogue`];
      return [
        ...asks.labels
          .filter((label) => !has.includes(label))
          .map((label) => `${asks.metric} has no ${label}`),
        ...noValue(asks),
      ];
    }),
    ...joins,
  ];
}
