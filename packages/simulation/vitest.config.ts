import { defineConfig } from "vitest/config";

// A test here plays hundreds of runs: seconds on a developer machine, several times that on a
// shared CI runner.
export default defineConfig({
  test: {
    testTimeout: 300_000,
    // Before any code under test, which takes functions of Node.js from it as it loads.
    setupFiles: ["./src/core/globals.ts"],
  },
});
