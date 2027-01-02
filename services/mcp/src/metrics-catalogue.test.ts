import { Circuit, Registry, registerServiceMetrics } from "@libredi/service-kit";
import {
  byName,
  CATALOGUE_HINT,
  cataloguedMetrics,
  registerAdmissionMetrics,
} from "@libredi/service-kit/testing";
import { expect, it } from "vitest";

it("exports the metrics that contracts/metrics/metrics.json says, no more and no less", () => {
  const registry = new Registry();
  registerServiceMetrics(registry);
  registerAdmissionMetrics(registry);
  new Circuit({ dependency: "api", registry });
  expect(byName(registry.describe()), CATALOGUE_HINT).toEqual(cataloguedMetrics("mcp"));
});
