import { Registry, registerServiceMetrics } from "@libredi/service-kit";
import { byName, CATALOGUE_HINT, cataloguedMetrics } from "@libredi/service-kit/testing";
import { expect, it } from "vitest";
import { startMessageMetrics } from "./metrics.ts";

it("exports the metrics that contracts/metrics/metrics.json says, no more and no less", () => {
  const registry = new Registry();
  registerServiceMetrics(registry);
  startMessageMetrics({
    registry,
    source: { read: () => new Promise(() => undefined) },
    onError: () => undefined,
  }).stop();
  expect(byName(registry.describe()), CATALOGUE_HINT).toEqual(cataloguedMetrics("api"));
});
