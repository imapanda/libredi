import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadJson } from "./load.ts";

/*
 * The catalogue of the metrics (contracts/metrics/metrics.json), and docs/metrics.md written from it:
 * `pnpm --filter @libredi/contracts generate:metrics`.
 */

/** What bounds the values of a label: a list, a most, or the endpoints of the configuration. */
export type LabelBound = { readonly means: string } & (
  | { readonly values: readonly string[] }
  | { readonly most: number }
  | { readonly configured: true }
);

export interface CataloguedMetric {
  readonly name: string;
  readonly type: "counter" | "gauge" | "histogram";
  readonly help: string;
  readonly labels: readonly string[];
  /** The values of a label in this metric, when it has not all those of the label's own list. */
  readonly values?: Readonly<Record<string, readonly string[]>>;
  /** The services that export it, by name, or the files that write it, by path: scripts, mostly. */
  readonly from: readonly string[];
}

export interface MetricsCatalogue {
  readonly labels: Readonly<Record<string, LabelBound>>;
  readonly metrics: readonly CataloguedMetric[];
  readonly external: readonly {
    readonly name: string;
    readonly labels: readonly string[];
    readonly from: string;
  }[];
}

export const loadMetrics = (): MetricsCatalogue =>
  loadJson("metrics/metrics.json") as MetricsCatalogue;

/** The sections of the page: the first whose test passes takes the metric. */
const SECTIONS: readonly (readonly [string, (metric: CataloguedMetric) => boolean])[] = [
  ["Messages, and the tokens of the api", ({ from }) => from.length === 1 && from[0] === "api"],
  ["Jobs and queues", ({ name }) => /^libredi_(jobs?|queue)_/.test(name)],
  ["Endpoints", ({ name }) => name.startsWith("libredi_connector_")],
  ["The SFTP gateway", ({ name }) => name.startsWith("libredi_sftp_gateway_")],
  ["The AS2 gateway", ({ name }) => name.startsWith("libredi_as2_")],
  ["In-app alerts", ({ name }) => name.startsWith("libredi_alert")],
  ["The synthetic probe", ({ name }) => name.startsWith("libredi_probe_")],
  ["The translator", ({ name }) => name.startsWith("libredi_translator_")],
  ["PostgreSQL", ({ name }) => name.startsWith("libredi_postgres_")],
  ["Storage and backups", ({ name }) => /^libredi_(storage|backup|pitr|archive)_/.test(name)],
  [
    "More than a service can do, and what it depends on",
    ({ name }) =>
      /^libredi_(http_(place|clients|connections|requests_(waiting|refused))|circuit|dependency)/.test(
        name,
      ),
  ],
  ["Every service", () => true],
];

const cell = (text: string) => text.replaceAll("|", "\\|");
const code = (names: readonly string[]) =>
  names.length === 0 ? "none" : names.map((name) => `\`${name}\``).join(", ");

const bound = (label: LabelBound) =>
  "values" in label
    ? code(label.values)
    : "most" in label
      ? `${label.most} at most`
      : "As many as configured";

/** docs/metrics.md. */
export function renderMetrics({ labels, metrics, external }: MetricsCatalogue): string {
  const left = new Set(metrics);
  const sections = SECTIONS.map(([title, belongs]) => {
    const rows = [...left].filter(belongs);
    for (const metric of rows) left.delete(metric);
    return [
      `## ${title}`,
      "",
      "| Metric | Type | Labels | Meaning | From |",
      "| --- | --- | --- | --- | --- |",
      ...rows.map(
        (metric) =>
          `| \`${metric.name}\` | ${metric.type} | ${code(metric.labels)} | ${cell(metric.help)} | ${metric.from.map((from) => (from.includes("/") ? `\`${from.replace(/^scripts\//, "")}\`` : from)).join(", ")} |`,
      ),
      "",
    ].join("\n");
  });
  return `<!-- Written from contracts/metrics/metrics.json: change that file, then run
    pnpm --filter @libredi/contracts generate:metrics -->

# Metrics

Every metric that the services and the scripts of Libredi export, in the Prometheus text format. The
services serve theirs on \`METRICS_PORT\`, the scripts write theirs for the textfile collector of
node_exporter with \`--metrics\` ([observability](observability.md#metrics), [monitoring](monitoring.md)).

The names and the labels are a contract
([\`contracts/metrics/metrics.json\`](../contracts/metrics/metrics.json)): the test of each
service compares it with what the service registers, and every alert and dashboard of
\`infra/observability\` is checked against it. Durations are in seconds, sizes in bytes, times in
Unix seconds; a counter ends in \`_total\`; \`1\` is yes and \`0\` is no. Prometheus adds \`job\`,
\`instance\` and \`service\` when it scrapes.

${sections.join("\n")}
## Labels

**A label is never made of what a partner or a client sends**: no partner, message, file or token
is in one (they are in the logs, with the message's id). Each has few values:

| Label | Values | Meaning |
| --- | --- | --- |
${Object.entries(labels)
  .map(([name, label]) => `| \`${name}\` | ${bound(label)} | ${cell(label.means)} |`)
  .join("\n")}

## From elsewhere

What the alerts and the dashboards also read, from the programs that watch:

| Metric | Labels | From |
| --- | --- | --- |
${external.map(({ name, labels: of, from }) => `| \`${name}\` | ${code(of)} | ${from} |`).join("\n")}
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const page = fileURLToPath(new URL("../../../docs/metrics.md", import.meta.url));
  writeFileSync(page, renderMetrics(loadMetrics()));
}
