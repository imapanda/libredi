import { Registry, registerServiceMetrics } from "@libredi/service-kit";
import { byName, CATALOGUE_HINT, cataloguedMetrics } from "@libredi/service-kit/testing";
import { expect, it } from "vitest";

it("exports the metrics that contracts/metrics/metrics.json says, no more and no less", () => {
  // Those of every service (runService): it has none of its own.
  const registry = new Registry();
  registerServiceMetrics(registry);
  expect(byName(registry.describe()), CATALOGUE_HINT).toEqual(cataloguedMetrics("mcp"));
});
