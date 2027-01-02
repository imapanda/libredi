import { Circuit, Registry, registerServiceMetrics } from "@libredi/service-kit";
import { byName, CATALOGUE_HINT, cataloguedMetrics } from "@libredi/service-kit/testing";
import { expect, it } from "vitest";
import { alertMetrics } from "./alerts.ts";
import { countJobs } from "./metrics.ts";

it("exports the metrics that contracts/metrics/metrics.json says, no more and no less", () => {
  const registry = new Registry();
  registerServiceMetrics(registry);
  countJobs("messages", registry);
  alertMetrics(registry);
  new Circuit({ dependency: "translator", registry });
  expect(byName(registry.describe()), CATALOGUE_HINT).toEqual(cataloguedMetrics("worker"));
});
