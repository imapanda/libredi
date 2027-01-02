import { Registry, registerServiceMetrics } from "@libredi/service-kit";
import { byName, CATALOGUE_HINT, cataloguedMetrics } from "@libredi/service-kit/testing";
import { expect, it } from "vitest";
import { createApp } from "./server.ts";
import { memoryArchive, testConfig } from "./testing.ts";

it("exports the metrics that contracts/metrics/metrics.json says, no more and no less", async () => {
  const registry = new Registry();
  registerServiceMetrics(registry);
  const app = createApp(testConfig({ poolSize: 1 }), memoryArchive(), registry);
  expect(byName(registry.describe()), CATALOGUE_HINT).toEqual(cataloguedMetrics("translator"));
  await app.close();
});
