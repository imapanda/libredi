import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadMetrics, renderMetrics } from "./metrics-catalogue.ts";
import { readsOf } from "./promql.ts";

/*
 * The metrics as a contract. What a service registers is compared with contracts/metrics/metrics.json
 * in its own tests (a metric that disappears or changes its labels fails there); here, the rules the
 * names and the labels follow, and that every alert and every panel reads a metric of the catalogue,
 * by labels that it has: a rule over a series that nobody writes never fires, and `promtool test rules`
 * cannot tell, since its tests write the series (#453).
 */

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, ROOT)), "utf8");
const catalogue = loadMetrics();
const { labels, metrics, external } = catalogue;

/** Prometheus adds these to every series it scrapes; `le` is the bucket of a histogram. */
const SCRAPED = ["job", "instance", "service"];

/** What an expression may read: each metric by the name of its series, with its labels. */
const series = new Map<string, readonly string[]>();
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

/** What an expression asks that no series has. */
function unknown(expression: string): string[] {
  return readsOf(expression).flatMap(({ metric, labels: asked }) => {
    const has = series.get(metric);
    if (has === undefined) return [`${metric} is not in the catalogue`];
    return asked
      .filter((label) => !has.includes(label))
      .map((label) => `${metric} has no ${label}`);
  });
}

describe("the metrics of an expression", () => {
  it("are found with the labels of their matchers and of the groupings around them", () => {
    expect(
      readsOf(
        'max by (queue) (a_total{queue!~".+_dlq"} or b_seconds offset 15m) > 600 and on () up{job="x"}',
      ),
    ).toEqual([
      { metric: "a_total", labels: ["queue"] },
      { metric: "b_seconds", labels: ["queue"] },
      { metric: "up", labels: ["job"] },
    ]);
    expect(readsOf("sum(rate(c_total[5m])) by (code) / 2")).toEqual([
      { metric: "c_total", labels: ["code"] },
    ]);
    expect(
      readsOf("histogram_quantile(0.95, sum by (type, le) (rate(d_seconds_bucket[5m])))"),
    ).toEqual([{ metric: "d_seconds_bucket", labels: ["type", "le"] }]);
    expect(readsOf("vector(1)")).toEqual([]);
  });

  it("say what the catalogue does not have", () => {
    expect(unknown("sum by (partner) (libredi_jobs_total)")).toEqual([
      "libredi_jobs_total has no partner",
    ]);
    expect(unknown('libredi_queue_depth{queues="x"} + libredi_gone_total')).toEqual([
      "libredi_queue_depth has no queues",
      "libredi_gone_total is not in the catalogue",
    ]);
  });
});

describe("contracts/metrics/metrics.json", () => {
  it("names each metric once, in order, and each label it uses", () => {
    const names = metrics.map(({ name }) => name);
    expect(names).toEqual([...new Set(names)].sort());
    const used = new Set(metrics.flatMap((metric) => metric.labels));
    expect([...used].filter((label) => !(label in labels))).toEqual([]);
    expect(Object.keys(labels).filter((label) => !used.has(label))).toEqual([]);
  });

  it.each(metrics.map((metric) => [metric.name, metric] as const))(
    "names %s by the rules",
    (_, metric) => {
      const { name, type, help, from } = metric;
      expect(name).toMatch(/^(?:libredi|process|nodejs|go|tracing)_[a-z0-9_]*[a-z0-9]$/);
      // A counter, and only a counter, ends in _total.
      expect(name.endsWith("_total")).toBe(type === "counter");
      // A duration is in seconds and a size in bytes, and the name says so.
      expect(name).not.toMatch(
        /_(?:ms|millis|milliseconds|minutes|hours|kb|mb|kilobytes|megabytes)(?:_|$)/,
      );
      if (type === "histogram") expect(name).toMatch(/_(?:seconds|bytes)$/);
      if (/^(?:How long|How often|When|Time|Age of the oldest job|Seconds)\b/.test(help)) {
        expect(name).toMatch(/_seconds(?:_total)?$/);
      }
      if (/^(?:Space|Size|The size|Resident memory|Heap)\b/.test(help))
        expect(name).toMatch(/_bytes$/);
      if (/^When\b/.test(help)) expect(name).toMatch(/_timestamp_seconds$/);
      // A help that says something: a sentence, not the name again.
      expect(help).toMatch(/^[A-Z0-9].{15,}\.$/);
      expect(from.length).toBeGreaterThan(0);
    },
  );

  it("keeps its series few: by metric in any service, and in all with 500 partners", () => {
    const most = (label: string) => {
      const bound = labels[label];
      if (bound === undefined || "configured" in bound) return 1;
      return "values" in bound ? bound.values.length : bound.most;
    };
    // 500 partners, each with an endpoint in and one out, in both environments.
    const ENDPOINTS = 500 * 2 * 2;
    let total = 0;
    for (const { name, type, labels: of } of metrics) {
      const byEndpoint = of.includes("endpoint");
      // An endpoint is counted with its environment.
      const sets = of
        .filter((label) => !(byEndpoint && label === "environment"))
        .reduce((product, label) => product * most(label), 1);
      // What the registries keep of a metric whose labels are not configured (MOST_SERIES of
      // service-kit, MostSeries in Go; MOST_REQUEST_SERIES for the requests, which never come near
      // the product of their labels: a route has a method or two and a few statuses).
      if (!name.startsWith("libredi_http_request")) expect(sets, name).toBeLessThanOrEqual(1000);
      const lines = type === "histogram" ? 14 : 1;
      total += (byEndpoint ? sets * ENDPOINTS : Math.min(sets, 2000)) * lines;
    }
    // A Prometheus of 1 GB (compose.monitoring.yaml) takes this many, with room.
    expect(total).toBeLessThan(150_000);
  });

  it("is what docs/metrics.md says", () => {
    expect(read("docs/metrics.md")).toBe(renderMetrics(catalogue));
  });

  it("names every metric a script writes, and only metrics that one writes", () => {
    for (const metric of metrics) {
      for (const from of metric.from.filter((path) => path.startsWith("scripts/"))) {
        // By its name, or by a prefix and a name it completes (check-storage.sh, check-postgres.sh).
        const text = read(from);
        const [, prefix, rest] = /^(libredi_[a-z]+_)(.*)$/.exec(metric.name) ?? [];
        const written =
          text.includes(metric.name) ||
          (new RegExp(`${prefix}(?:\\$|/)`).test(text) && new RegExp(`\\b${rest}\\b`).test(text));
        expect(written, `${metric.name} in ${from}`).toBe(true);
        expect(text, `the help of ${metric.name} in ${from}`).toContain(metric.help);
      }
    }
    const known = new Set(metrics.map(({ name }) => name));
    const scripts = readdirSync(fileURLToPath(new URL("scripts/", ROOT))).filter((name) =>
      name.endsWith(".sh"),
    );
    const written = scripts.flatMap((name) => [
      ...read(`scripts/${name}`).matchAll(/^\s*echo "(libredi_[a-z0-9_]+)(?:\{|\s)/gm),
    ]);
    expect(written.length).toBeGreaterThan(5);
    expect(written.map((match) => match[1]).filter((name) => !known.has(name as string))).toEqual(
      [],
    );
  });
});

type Rules = { groups: { rules: { alert?: string; expr: string }[] }[] };
const rules = (parse(read("infra/observability/prometheus/alerts.yml")) as Rules).groups.flatMap(
  (group) => group.rules,
);

describe("infra/observability", () => {
  it.each(rules.map((rule) => [rule.alert, rule.expr] as const))(
    "%s reads metrics of the catalogue, by labels they have",
    (_, expression) => {
      expect(unknown(expression)).toEqual([]);
    },
  );

  const dashboards = readdirSync(
    fileURLToPath(new URL("infra/observability/grafana/", ROOT)),
  ).filter((name) => name.endsWith(".json"));

  it.each(dashboards)("%s reads metrics of the catalogue, by labels they have", (name) => {
    const queries: string[] = [];
    JSON.parse(read(`infra/observability/grafana/${name}`), (key, value: unknown) => {
      if (key === "expr" && typeof value === "string") queries.push(value);
      // The query of a variable: label_values(metric, label).
      const variable = /^label_values\((.*), *([a-z_]+)\)$/.exec(
        key === "definition" ? String(value) : "",
      );
      if (variable !== null) queries.push(`max by (${variable[2]}) (${variable[1]})`);
      return value;
    });
    expect(queries.length).toBeGreaterThan(5);
    expect(queries.flatMap(unknown)).toEqual([]);
  });
});
