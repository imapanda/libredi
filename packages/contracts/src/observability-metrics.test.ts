import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * Every metric that an alert of infra/observability reads must be exported by the stack: a rule over
 * a series that no service writes evaluates to nothing and never fires, and `promtool test rules`
 * cannot tell, since its tests write the series themselves (#453). The dashboards may also read the
 * metrics that docs/health-dashboards.md lists as proposed, and those must not be exported yet (the
 * table would then be out of date).
 *
 * Exported means registered by a service (`.counter("name"`, `.gauge(`, `.histogram(` in
 * TypeScript, `.Counter("name"` and the like in Go), by a file of a package that a service uses,
 * or written by a script of scripts/ for the textfile collector of node_exporter.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

function files(dir: string, extension: string): string[] {
  const found: string[] = [];
  const walk = (path: string) => {
    for (const name of readdirSync(path)) {
      if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
      const full = join(path, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith(extension) && !/[._]test\.(ts|go)$/.test(name)) found.push(full);
    }
  };
  walk(join(ROOT, dir));
  return found.map((path) => relative(ROOT, path));
}

/** The metrics a PromQL expression reads; `_bucket`, `_sum` and `_count` are a histogram's. */
function metricsOf(expression: string): string[] {
  const names = expression.match(/\b(?:libredi|process|nodejs|tracing)_[a-z0-9_]+\b/g) ?? [];
  return names.map((name) => name.replace(/_(bucket|sum|count)$/, ""));
}

type Rules = { groups: { rules: { alert?: string; expr: string }[] }[] };
const rules = parse(read("infra/observability/prometheus/alerts.yml")) as Rules;
const alertMetrics = new Map<string, string[]>();
for (const rule of rules.groups.flatMap((group) => group.rules)) {
  for (const metric of metricsOf(rule.expr)) {
    alertMetrics.set(metric, [...(alertMetrics.get(metric) ?? []), rule.alert ?? "(recording)"]);
  }
}

const dashboards = readdirSync(join(ROOT, "infra/observability/grafana")).filter((name) =>
  name.endsWith(".json"),
);
const dashboardMetrics = new Map<string, string[]>();
for (const name of dashboards) {
  const text = read(`infra/observability/grafana/${name}`);
  // Every query of a panel and of a variable (`label_values(metric, label)`).
  const queries = [...text.matchAll(/"(?:expr|definition)":\s*"((?:[^"\\]|\\.)*)"/g)].map(
    (match) => JSON.parse(`"${match[1]}"`) as string,
  );
  for (const metric of queries.flatMap(metricsOf)) {
    dashboardMetrics.set(metric, [...(dashboardMetrics.get(metric) ?? []), name]);
  }
}

/** The metrics of the table "Proposed" of docs/health-dashboards.md. */
function proposedMetrics(): Set<string> {
  const doc = read("docs/health-dashboards.md").split("\n");
  const start = doc.findIndex((line) => line.startsWith("**Proposed**"));
  if (start === -1) return new Set();
  const proposed = new Set<string>();
  let inTable = false;
  for (const line of doc.slice(start + 1)) {
    if (line.startsWith("|")) {
      inTable = true;
      const name = /^\| `([a-z0-9_]+)` \|/.exec(line)?.[1];
      if (name !== undefined) proposed.add(name);
    } else if (inTable) break;
  }
  return proposed;
}

/** Each TypeScript file of a package that registers a metric, and whether a service uses it. */
function exportedByCode(): Map<string, string[]> {
  const exported = new Map<string, string[]>();
  const add = (name: string, where: string) =>
    exported.set(name, [...new Set([...(exported.get(name) ?? []), where])]);
  const serviceSources = files("services", ".ts").map(read).join("\n");

  // A package file is used when a service names one of its exports, or when a used file of the same
  // package imports it; index.ts, which only re-exports, does not count.
  const packageFiles = files("packages", ".ts").filter((path) => path.includes("/src/"));
  const used = new Set<string>();
  const exportsOf = (text: string) =>
    [...text.matchAll(/^export (?:async )?(?:function|const|class) ([A-Za-z0-9_]+)/gm)].map(
      (match) => match[1] as string,
    );
  for (const path of packageFiles) {
    if (path.endsWith("/index.ts")) continue;
    if (exportsOf(read(path)).some((name) => new RegExp(`\\b${name}\\b`).test(serviceSources))) {
      used.add(path);
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const path of [...used]) {
      for (const match of read(path).matchAll(/from "(\.\/[^"]+\.ts)"/g)) {
        const imported = join(path, "..", match[1] as string);
        if (!used.has(imported) && packageFiles.includes(imported)) {
          used.add(imported);
          grew = true;
        }
      }
    }
  }

  const registered = /\.(?:counter|gauge|histogram)\(\s*"([a-zA-Z_:][a-zA-Z0-9_:]*)"/g;
  for (const path of [...files("services", ".ts"), ...used]) {
    for (const match of read(path).matchAll(registered)) add(match[1] as string, path);
  }
  for (const path of files("services", ".go")) {
    for (const match of read(path).matchAll(
      /\.(?:Counter|Gauge|Histogram)\("([a-z_:][a-z0-9_:]*)"/g,
    )) {
      add(match[1] as string, path);
    }
  }
  // A script writes a metric by its name, or by a prefix and a name it completes (check-storage.sh
  // writes `libredi_storage_$1`, with `used_bytes` and the others as arguments).
  for (const path of files("scripts", ".sh")) {
    // Not the comments: a metric only named there is not written.
    const text = read(path)
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    for (const match of text.matchAll(/\blibredi_[a-z0-9_]+[a-z0-9]\b/g)) add(match[0], path);
    const words = new Set(text.match(/\b[a-z][a-z0-9_]*\b/g) ?? []);
    for (const match of text.matchAll(/\b(libredi_[a-z0-9]+_)(?=\$|\/)/g)) {
      for (const word of words) add(`${match[1]}${word}`, path);
    }
  }
  return exported;
}

const exported = exportedByCode();

describe("the metrics of the alerts and dashboards", () => {
  it("finds the alerts, the dashboards and the exporters", () => {
    expect(alertMetrics.size).toBeGreaterThan(5);
    expect(dashboardMetrics.size).toBeGreaterThan(5);
    // From a service, a package a service uses, Go and a script.
    expect(exported.get("libredi_messages_in_state")).toEqual(["services/api/src/metrics.ts"]);
    expect(exported.get("libredi_jobs_total")).toEqual(
      expect.arrayContaining(["packages/service-kit/src/jobs.ts"]),
    );
    expect(exported.has("process_cpu_seconds_total")).toBe(true);
    expect(exported.get("libredi_connector_poll_errors_total")).toBeDefined();
    expect(exported.get("libredi_storage_used_bytes")).toEqual(["scripts/check-storage.sh"]);
  });

  it("are exported, for every metric that an alert reads", () => {
    const missing = [...alertMetrics]
      .filter(([metric]) => !exported.has(metric))
      .map(([metric, alerts]) => `${metric} (${alerts.join(", ")})`);
    expect(missing).toEqual([]);
  });

  it("are exported or listed as proposed, for every metric that a dashboard reads", () => {
    const proposed = proposedMetrics();
    const missing = [...dashboardMetrics]
      .filter(([metric]) => !exported.has(metric) && !proposed.has(metric))
      .map(([metric, where]) => `${metric} (${[...new Set(where)].join(", ")})`);
    expect(missing).toEqual([]);
  });

  it("are not listed as proposed once a service exports them", () => {
    expect([...proposedMetrics()].filter((metric) => exported.has(metric))).toEqual([]);
  });
});
