import { Registry, registerServiceMetrics } from "@libredi/service-kit";
import {
  byName,
  CATALOGUE_HINT,
  cataloguedMetrics,
  registerAdmissionMetrics,
} from "@libredi/service-kit/testing";
import { expect, it } from "vitest";
import { refusalCounter } from "./messages/partner-limits.ts";
import { startMessageMetrics } from "./metrics.ts";

it("exports the metrics that contracts/metrics/metrics.json says, no more and no less", () => {
  const registry = new Registry();
  registerServiceMetrics(registry);
  registerAdmissionMetrics(registry);
  startMessageMetrics({
    registry,
    source: { read: () => new Promise(() => undefined) },
    onError: () => undefined,
  }).stop();
  refusalCounter([], registry);
  expect(byName(registry.describe()), CATALOGUE_HINT).toEqual(cataloguedMetrics("api"));
});
