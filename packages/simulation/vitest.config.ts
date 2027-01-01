import { defineConfig } from "vitest/config";

// A test here plays hundreds of runs: seconds on a developer machine, several times that on a
// shared CI runner.
export default defineConfig({
  test: { testTimeout: 120_000 },
});
