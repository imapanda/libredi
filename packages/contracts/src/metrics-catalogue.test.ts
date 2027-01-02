import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type CataloguedMetric, loadMetrics, renderMetrics } from "./metrics-catalogue.ts";
import { ROOT, read, rules, unknown } from "./observability.ts";
import { joinsOf, readsOf } from "./promql.ts";

/*
 * The metrics as a contract. What a service registers is compared with contracts/metrics/metrics.json
 * in its own tests: a metric that disappears or changes its labels fails there. Here, the rules that the
 * names and the labels follow, and that every alert reads metrics of that list, by labels and values
 * that they have (dashboards.test.ts does the same for the panels). A rule over a series that nobody
 * writes never fires, and `promtool test rules` cannot tell, since its tests write the series (#453); nor
 * does one over `outcome="dead"` when the services say `dead_lettered`.
 */

const catalogue = loadMetrics();
const { labels, metrics } = catalogue;

describe("the metrics of an expression", () => {
  it("are found with the labels of their matchers and of the groupings around them", () => {
    const queue = { label: "queue", operator: "!~", value: '.+_dlq|"}\\d' };
    expect(
      readsOf(
        `max by (queue) (a_total{x="", queue!~${JSON.stringify(queue.value)}} or b_seconds offset 15m) > 600 and on () up{job="x"}`,
      ),
    ).toEqual([
      {
        metric: "a_total",
        labels: ["x", "queue"],
        matchers: [{ label: "x", operator: "=", value: "" }, queue],
      },
      { metric: "b_seconds", labels: ["queue"], matchers: [] },
      { metric: "up", labels: ["job"], matchers: [{ label: "job", operator: "=", value: "x" }] },
    ]);
    // Any function, known here or not, and the end of the range of a graph.
    expect(readsOf("round(irate(c_total[5m] @ end()) * NaN) / 2e3")).toEqual([
      { metric: "c_total", labels: [], matchers: [] },
    ]);
    expect(
      joinsOf('a unless on (x, y) b{z="on (w)"} * on () group_left (v) sum by (u) (c)'),
    ).toEqual([
      { word: "on", label: "x" },
      { word: "on", label: "y" },
      { word: "group_left", label: "v" },
    ]);
    expect(
      readsOf("histogram_quantile(0.95, sum by (type, le) (rate(d_seconds_bucket[5m])))"),
    ).toEqual([{ metric: "d_seconds_bucket", labels: ["type", "le"], matchers: [] }]);
    expect(readsOf("vector(1)")).toEqual([]);
  });

  it("are refused where they could not be read, rather than missed", () => {
    for (const expression of [
      "a_total{x='y'}",
      "a_total{x=`y`}",
      '{__name__="a_total"}',
      'sum({x="y"})',
      "sum(rate(a_total[5m])) by (x)",
    ]) {
      expect(() => readsOf(expression), expression).toThrow("does not read this");
    }
  });

  it("say what the catalogue does not have", () => {
    expect(unknown("sum by (partner) (libredi_jobs_total)")).toEqual([
      "libredi_jobs_total has no partner",
    ]);
    expect(unknown('libredi_queue_depth{queues="x"} + libredi_gone_total')).toEqual([
      "libredi_queue_depth has no queues",
      "libredi_gone_total is not in the catalogue",
    ]);
    expect(
      unknown('libredi_jobs_total{outcome=~"retried|dead", type!="message.send", queue!~".+_dlq"}'),
    ).toEqual([
      "libredi_jobs_total never has outcome dead",
      "libredi_jobs_total never has type message.send",
    ]);
    // A value that the label has in another metric, a route of another service, a label that only the
    // series of the services have, and a join on a label that one side has not.
    expect(unknown('libredi_jobs_total{outcome="sent"}')).toHaveLength(1);
    expect(unknown('libredi_messages_in_state{state="active"}')).toHaveLength(1);
    const request = (service: string, route: string) =>
      unknown(`libredi_http_requests_total{service="${service}", route="${route}"}`);
    expect(request("translator", "/v1/mappings/run")).toEqual([]);
    expect(request("api", "/v1/mappings/run")).toHaveLength(1);
    expect(request("worker", "/messages")).toHaveLength(1);
    expect(unknown("sum by (service) (libredi_storage_free_bytes)")).toHaveLength(1);
    expect(unknown("libredi_queue_depth and on (queue) libredi_postgres_queue_length")).toEqual([]);
    expect(unknown("libredi_queue_depth and on (queue) libredi_postgres_up")).toHaveLength(1);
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

  it("lists the values that the code gives to its labels", () => {
    const valuesOf = (label: string) => {
      const bound = labels[label];
      return bound !== undefined && "values" in bound ? bound.values : [];
    };
    // The queues, by the migrations that create them.
    const migrations = readdirSync(fileURLToPath(new URL("packages/db/migrations/", ROOT)))
      .map((name) => read(`packages/db/migrations/${name}`))
      .flatMap((sql) => [...sql.matchAll(/^SELECT pgmq\.create\(queue\)[^;]*;/gm)])
      .flatMap(([statement]) => [...statement.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]));
    expect(migrations.sort()).toEqual([...valuesOf("queue")].sort());
    // The jobs, by what builds them.
    const jobs = [
      ...read("services/worker/src/pipeline/jobs.ts").matchAll(/^\s+type: "([a-z]+\..+)",$/gm),
    ];
    expect([...new Set(jobs.map((match) => match[1])), "unknown"].sort()).toEqual(
      [...valuesOf("type")].sort(),
    );
    // The requests that share places: those of the api, then of mcp and of the connectors.
    const classes = /RequestClass = (.+);/.exec(read("services/api/src/admission.ts"))?.[1] ?? "";
    expect(valuesOf("class")).toEqual([
      ...[...classes.matchAll(/"(\w+)"/g)].map((match) => match[1]),
      "tools",
      "tests",
    ]);
    // Those of the messages are states of the api's contract.
    const states = /enum: \[(received, .+)\]/.exec(read("contracts/openapi/api.yaml"))?.[1];
    const counted = metrics.find(({ name }) => name === "libredi_messages_in_state")?.values;
    expect(states?.split(", ")).toEqual(expect.arrayContaining([...(counted?.["state"] ?? [])]));
    const connectors = ["service/metrics.go", "email/auth.go", "email/imap.go", "as2/inbound.go"]
      .map((file) => read(`services/connectors/internal/${file}`))
      .join("");
    const own = (metric: string, label: string) =>
      metrics.find(({ name }) => name === metric)?.values?.[label] ?? [];
    for (const value of [
      ...own("libredi_connector_files_quarantined_total", "code"),
      ...own("libredi_connector_mails_refused_total", "reason"),
    ]) {
      expect(connectors).toContain(`"${value}"`);
    }
    const limits = /DEFAULT_LIMITS: Limits = \{([^}]+)\}/.exec(
      read("packages/mapping/src/limits.ts"),
    );
    expect(valuesOf("limit")).toEqual([
      ...[...(limits?.[1] ?? "").matchAll(/^\s+(\w+):/gm)].map((match) => match[1]),
      "memoryMb",
      "residentMb",
      "other",
    ]);
    // The values of a label in one metric are some of its own, and all of them are in one.
    const by = new Map<string, Set<string>>();
    for (const { name, labels: of, values = {} } of metrics) {
      for (const [label, some] of Object.entries(values)) {
        expect(of, name).toContain(label);
        by.set(label, new Set([...(by.get(label) ?? []), ...some]));
      }
    }
    for (const [label, some] of by) expect([...some].sort()).toEqual([...valuesOf(label)].sort());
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
      expect(help).toMatch(/^[A-Z0-9].{15,}$/);
      expect(from.length).toBeGreaterThan(0);
    },
  );

  it("keeps its series few, with 500 partners and two replicas of each service", () => {
    /** What the registries keep of a metric, whatever its labels. */
    const limit = (path: string, constant: RegExp) => Number(constant.exec(read(path))?.[1]);
    const MOST = limit("packages/service-kit/src/metrics.ts", /MOST_SERIES = (\d+);/);
    const REQUESTS = limit("packages/service-kit/src/observe.ts", /MOST_REQUEST_SERIES = (\d+);/);
    expect(MOST).toBe(
      limit("services/connectors/internal/obs/metrics.go", /const MostSeries = (\d+)/),
    );
    // Each partner with an endpoint in and one out, in both environments.
    const ENDPOINTS = 500 * 2 * 2;
    /** The polls, what comes in and what is set aside: of the endpoints in only (metrics.go, source). */
    const IN =
      /^libredi_connector_(.*poll|files_(received|too_large|quarantined|changing)|.*intake)(_|$)/;
    /** One endpoint in of two: the reasons a mail is refused are those of a mailbox only. */
    const MAILBOXES = 500;
    const most = (metric: CataloguedMetric, label: string) => {
      const bound = labels[label];
      if (bound === undefined || "configured" in bound) return 1;
      return (
        metric.values?.[label]?.length ?? ("values" in bound ? bound.values.length : bound.most)
      );
    };
    let total = 0;
    for (const metric of metrics) {
      const { name, type, labels: of, from } = metric;
      const byEndpoint = of.includes("endpoint");
      // An endpoint is counted with its environment.
      const sets = of
        .filter((label) => !(byEndpoint && label === "environment"))
        .reduce((product, label) => product * most(metric, label), 1);
      // Only the requests have more combinations than are kept, and few of them happen: a route has a
      // method or two and a few statuses.
      const kept = name === "libredi_http_requests_total" ? REQUESTS : MOST;
      if (kept === MOST) expect(sets, name).toBeLessThanOrEqual(MOST);
      const replicas = from.reduce((sum, path) => sum + (path.includes("/") ? 1 : 2), 0);
      const lines = type === "histogram" ? 14 : 1;
      // Most routes are the api's: the other services have one or two.
      const services = of.includes("route") ? 2 : replicas;
      const all = IN.test(name) ? ENDPOINTS / 2 : ENDPOINTS;
      const endpoints = of.includes("reason") ? MAILBOXES : all;
      total += (byEndpoint ? sets * endpoints : Math.min(sets, kept)) * lines * services;
    }
    // The Prometheus of compose.monitoring.yaml, which has 1 GB, holds as many with room to spare.
    expect(total, `${total} series`).toBeGreaterThan(50_000);
    expect(total).toBeLessThan(150_000);
  });

  it("has one set of buckets for a wait, in both languages, so that the waits add up", () => {
    const numbers = (text: string | undefined) => text?.split(",").map(Number);
    const go = /WaitBuckets = \[\]float64\{(.+)\}/.exec(
      read("services/connectors/internal/obs/metrics.go"),
    );
    const ts = /WAIT_BUCKETS = \[(.+)\]/.exec(read("packages/service-kit/src/jobs.ts"));
    expect(numbers(go?.[1])?.length).toBeGreaterThan(5);
    expect(numbers(go?.[1])).toEqual(numbers(ts?.[1]));
  });

  it("is what docs/metrics.md says", () => {
    expect(read("docs/metrics.md"), "run: pnpm --filter @libredi/contracts generate:metrics").toBe(
      renderMetrics(catalogue),
    );
  });

  it("names every metric a script writes, and only metrics that one writes", () => {
    for (const metric of metrics) {
      for (const from of metric.from.filter((path) => path.includes("/"))) {
        // By its name, or by a prefix and a name it completes (check-storage.sh, check-postgres.sh).
        const text = read(from);
        const written =
          text.includes(metric.name) ||
          [...metric.name.matchAll(/_/g)].some(({ index }) => {
            const [prefix, rest] = [metric.name.slice(0, index + 1), metric.name.slice(index + 1)];
            return (
              new RegExp(`\\b${prefix}(?:\\$|/)`).test(text) &&
              new RegExp(`\\b${rest}\\b`).test(text)
            );
          });
        expect(written, `${metric.name} in ${from}`).toBe(true);
        expect(text, `the help of ${metric.name} in ${from}`).toContain(metric.help);
      }
    }
    // Those that check-postgres.sh makes of the lines of its queries.
    const postgres = read("scripts/check-postgres.sh");
    const queries = [...postgres.matchAll(/^SELECT (?:format\()?'([a-z_]+)[ {]/gm)].map(
      (match) => `libredi_postgres_${match[1]}`,
    );
    expect(
      [...queries, "libredi_postgres_up", "libredi_postgres_check_timestamp_seconds"].sort(),
    ).toEqual(
      metrics
        .filter(({ from }) => from.includes("scripts/check-postgres.sh"))
        .map(({ name }) => name),
    );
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

describe("infra/observability", () => {
  it.each(rules.map((rule) => [rule.alert, rule.expr] as const))(
    "%s reads metrics of the catalogue, by labels they have",
    (_, expression) => {
      expect(unknown(expression)).toEqual([]);
    },
  );
});
