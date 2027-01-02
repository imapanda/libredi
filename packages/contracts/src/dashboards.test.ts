import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DASHBOARDS, type Panel, renderDashboard } from "./dashboards.ts";
import { ROOT, read, series, services, unknown } from "./observability.ts";
import { readsOf, resultLabels } from "./promql.ts";

/*
 * The dashboards answer with the series that the services write: a panel that reads a metric, a label
 * or a value that none has stays empty, which looks like a quiet day.
 */

const FOLDER = "infra/observability/grafana/";
const files = readdirSync(fileURLToPath(new URL(FOLDER, ROOT)));
type Shown = Exclude<Panel, { kind: "row" }>;
const shown = (panel: Panel): panel is Shown => panel.kind !== "row";
const queriesOf = (panel: Shown): readonly string[] =>
  panel.kind === "table"
    ? panel.columns.map(({ expression }) => expression)
    : panel.queries.map(([expression]) => expression);

it("names the labels of what an expression gives", () => {
  expect(resultLabels("sum by (state) (max by (environment, state) (a))")).toEqual(["state"]);
  expect(resultLabels("topk(10, histogram_quantile(0.95, sum by (queue, le) (a)))")).toEqual([
    "queue",
  ]);
  expect(resultLabels('sum(max by (environment) (a{b="max by (c) ("}))')).toEqual([]);
  expect(resultLabels("rate(a_total[5m])")).toBeUndefined();
});

it("has a figure for each service, which says 0 when the service is gone", () => {
  const up = DASHBOARDS.flatMap(({ panels }) => panels)
    .filter(shown)
    .filter(({ title }) => title === "Replicas up")
    .flatMap(queriesOf);
  expect(up).toEqual(
    services.map((name) => `sum(up{job="libredi", service="${name}"}) or vector(0)`),
  );
});

it("has a file for each dashboard, and nothing else", () => {
  expect([...files].sort()).toEqual(DASHBOARDS.map(({ uid }) => `${uid}.json`).sort());
});

describe.each(DASHBOARDS.map((dashboard) => [dashboard.uid, dashboard] as const))(
  "%s",
  (uid, dashboard) => {
    const panels = dashboard.panels.filter(shown);

    it("is the file that generate:dashboards writes", () => {
      expect(
        read(`${FOLDER}${uid}.json`),
        "run: pnpm --filter @libredi/contracts generate:dashboards",
      ).toBe(renderDashboard(dashboard));
    });

    it("says what it shows: a title, a sentence and a unit for each panel", () => {
      expect(dashboard.description).toMatch(/^[A-Z].+\.$/);
      const titles = panels.map(({ title }) => title);
      expect(titles).toEqual([...new Set(titles)]);
      for (const panel of panels) {
        expect(panel.description, panel.title).toMatch(/^[A-Z0-9].{7,}\.$/);
        if (panel.kind !== "table") expect(panel.options.unit, panel.title).toBeDefined();
        else for (const column of panel.columns) expect(column.unit, column.name).toBeDefined();
      }
    });

    it("reads metrics of the catalogue, by labels and values they have", () => {
      expect(panels.flatMap(queriesOf).flatMap(unknown)).toEqual([]);
    });

    it("names each series by the labels that tell it from the others", () => {
      for (const panel of panels) {
        if (panel.kind === "table") {
          // Several queries become one line by endpoint: all must give the labels of the line.
          expect(panel.columns.length, panel.title).toBeGreaterThan(1);
          for (const { name, expression } of panel.columns)
            expect(resultLabels(expression), name).toEqual(panel.by);
          continue;
        }
        for (const [expression, legend] of panel.queries) {
          const named = [...legend.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1] as string);
          const given = resultLabels(expression);
          if (given !== undefined) {
            expect([...named].sort(), `${panel.title}: ${expression}`).toEqual([...given].sort());
            continue;
          }
          // Not aggregated: a line for each replica.
          expect(named, panel.title).toContain("instance");
          for (const { metric } of readsOf(expression))
            expect(series.get(metric), panel.title).toEqual(expect.arrayContaining(named));
        }
        // Two queries of a panel do not share a legend.
        const legends = panel.queries.map(([, legend]) => legend);
        expect(legends, panel.title).toEqual([...new Set(legends)]);
        if (legends.length > 1) expect(legends, panel.title).not.toContain("");
      }
    });

    it("uses its variables, and each is a label that the series have", () => {
      const queries = panels.flatMap(queriesOf).join("\n");
      const used = new Set([...queries.matchAll(/\$(\w+)/g)].map((match) => match[1]));
      const variables = dashboard.variables ?? [];
      expect([...used].sort()).toEqual(variables.map(({ name }) => name).sort());
      for (const { name, query } of variables) {
        const [, selector = "", label] = /^label_values\((.+), (\w+)\)$/.exec(query) ?? [];
        expect(label).toBe(name);
        // A selector by the name of the metrics: each of them.
        const byName = /^\{__name__=~"([^"]+)"(?:, )?(.*)\}$/.exec(selector);
        const pattern = new RegExp(`^(?:${byName?.[1]})$`);
        const selectors =
          byName === null
            ? [selector]
            : [...series.keys()]
                .filter((metric) => pattern.test(metric))
                .map((metric) => `${metric}{${byName[2]}}`);
        expect(selectors.length).toBeGreaterThan(0);
        expect(selectors.flatMap((one) => unknown(`max by (${label}) (${one})`))).toEqual([]);
      }
    });

    it("shows what its panels say: numbers of now, tables with their columns, lines at the limits", () => {
      type Target = { expr: string; refId: string; instant?: boolean };
      const rendered = JSON.parse(renderDashboard(dashboard)) as {
        panels: {
          type: string;
          title: string;
          targets: Target[];
          fieldConfig: {
            defaults: { custom?: { thresholdsStyle?: { mode: string } } };
            overrides: { matcher: { options: string } }[];
          };
          transformations: { id: string; options: { renameByName: Record<string, string> } }[];
        }[];
      };
      for (const panel of panels) {
        const { title, kind } = panel;
        const json = rendered.panels.find((one) => one.title === title && one.type !== "row");
        // A source that stopped has no value now: over a range, a number would keep its last one.
        for (const target of json?.targets ?? []) {
          expect(target.instant, title).toBe(kind === "graph" ? undefined : true);
        }
        if (kind === "table") {
          // One line by endpoint, and each query under the name of its column.
          expect(json?.transformations.map(({ id }) => id)).toEqual(["merge", "organize"]);
          const named = json?.transformations[1]?.options.renameByName ?? {};
          const columns = panel.columns.map(({ name }) => name);
          expect(json?.targets.map(({ refId }) => named[`Value #${refId}`])).toEqual(columns);
          expect(json?.fieldConfig.overrides.map(({ matcher }) => matcher.options)).toEqual(
            columns,
          );
        } else if (kind === "graph") {
          expect(json?.fieldConfig.defaults.custom?.thresholdsStyle?.mode, title).toBe(
            panel.options.steps === undefined ? undefined : "line",
          );
        }
      }
    });

    it("places the panels without an overlap, within the 24 columns", () => {
      const rendered = JSON.parse(renderDashboard(dashboard)) as {
        panels: { id: number; gridPos: { x: number; y: number; w: number; h: number } }[];
      };
      const taken = new Set<string>();
      for (const { gridPos } of rendered.panels) {
        expect(gridPos.x + gridPos.w).toBeLessThanOrEqual(24);
        for (let x = gridPos.x; x < gridPos.x + gridPos.w; x++) {
          for (let y = gridPos.y; y < gridPos.y + gridPos.h; y++) {
            expect(taken.has(`${x}/${y}`)).toBe(false);
            taken.add(`${x}/${y}`);
          }
        }
      }
      const ids = rendered.panels.map(({ id }) => id);
      expect(new Set(ids).size).toBe(ids.length);
    });
  },
);
