import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * What the tests of the alerts must cover (infra/observability/prometheus, run with promtool by
 * scripts/check-observability.sh), which promtool cannot say: every alert fires in one of them, and
 * the three normal days, on which none may, have a series of every metric that an alert reads. An
 * alert whose metric is missing there would be silent for that reason, and prove nothing.
 */

const read = (name: string) =>
  parse(
    readFileSync(
      fileURLToPath(new URL(`../../../infra/observability/prometheus/${name}`, import.meta.url)),
      "utf8",
    ),
  );

type Rules = { groups: { name: string; rules: { alert?: string; expr: string }[] }[] };
type Tests = {
  tests: {
    name: string;
    input_series: { series: string; values: string }[];
    alert_rule_test?: { alertname: string; exp_alerts: unknown[] }[];
    promql_expr_test?: { expr: string; exp_samples: unknown[] }[];
  }[];
};

const rules = (read("alerts.yml") as Rules).groups
  .flatMap((group) => group.rules)
  .filter((rule): rule is { alert: string; expr: string } => rule.alert !== undefined);
const cases = ["alerts.test.yml", "backups.test.yml"].flatMap(
  (name) => (read(name) as Tests).tests,
);
const normal = (read("normal-days.test.yml") as Tests).tests;

/** The names that PromQL gives a meaning of its own, in the expressions of the rules. */
const WORDS = new Set(
  `abs absent and avg bool by clamp_min count count_over_time group_left group_right ignoring increase
  label_replace max max_over_time min min_over_time offset on or predict_linear rate resets sum time
  unless vector without`.split(/\s+/),
);

/** The metrics an expression reads: its names, but for the labels, the strings and PromQL's words. */
function metricsOf(expression: string): string[] {
  const bare = expression
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/\{[^}]*\}/g, "")
    .replace(/\b(?:by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)/g, "")
    .replace(/\[[^\]]*\]/g, "");
  return [...bare.matchAll(/(?<![\w.])[a-z_][a-z0-9_]*\b/g)]
    .map((match) => match[0])
    .filter((name) => !WORDS.has(name));
}

describe("docs/monitoring.md", () => {
  it.each(rules.map((rule) => rule.alert))("says which problem %s tells of", (alert) => {
    const doc = readFileSync(
      fileURLToPath(new URL("../../../docs/monitoring.md", import.meta.url)),
      "utf8",
    );
    const table = doc.split("## What tells you what")[1]?.split("\n## ")[0] ?? "";
    expect(table.match(/^\|.*$/gm)?.join("\n")).toContain(`\`${alert}\``);
  });
});

describe("the tests of the alerts", () => {
  it("read the metrics of an expression", () => {
    expect(
      metricsOf(
        'max by (queue) (a_total{queue!~".+_dlq"} or b_seconds offset 15m) > 600 and on () up',
      ),
    ).toEqual(["a_total", "b_seconds", "up"]);
    expect(metricsOf("vector(1)")).toEqual([]);
    // No rule reads nothing but the watchdog: a word of PromQL missing above would be a metric.
    expect(
      rules.filter((rule) => metricsOf(rule.expr).length === 0).map((rule) => rule.alert),
    ).toEqual(["LibrediWatchdog"]);
  });

  it.each(rules.map((rule) => rule.alert))("fire %s on the failure it is for", (alert) => {
    const firing = cases.filter((test) =>
      test.alert_rule_test?.some(
        (checked) => checked.alertname === alert && checked.exp_alerts.length > 0,
      ),
    );
    expect(firing.map((test) => test.name)).not.toEqual([]);
  });

  it("name only alerts that exist", () => {
    const known = new Set(rules.map((rule) => rule.alert));
    const named = cases.flatMap(
      (test) => test.alert_rule_test?.map((checked) => checked.alertname) ?? [],
    );
    expect(named.filter((alert) => !known.has(alert))).toEqual([]);
  });

  it("have, on the normal days, a series of every metric that an alert reads", () => {
    const given = new Set(
      normal.flatMap((test) => test.input_series.map(({ series }) => series.replace(/\{.*$/, ""))),
    );
    const missing = rules.flatMap((rule) =>
      metricsOf(rule.expr)
        .filter((metric) => !given.has(metric))
        .map((metric) => `${metric} (${rule.alert})`),
    );
    expect(missing).toEqual([]);
  });

  it("expect no alert but the watchdog at any minute of the normal days", () => {
    expect(normal).toHaveLength(1);
    for (const test of normal) {
      const [silent] = test.promql_expr_test ?? [];
      expect(silent?.expr).toContain(
        'ALERTS{alertstate="firing", alertname!="LibrediWatchdog"}[3d]',
      );
      expect(silent?.exp_samples).toEqual([]);
    }
  });
});
