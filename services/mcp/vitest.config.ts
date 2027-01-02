import { defineConfig } from "vitest/config";

// The tests drive the real api over HTTP, dozens of calls each: a second or less on a developer
// machine, several times that on a shared CI runner. A test that really hangs still fails.
export default defineConfig({
  test: { testTimeout: 30_000, hookTimeout: 30_000 },
});
