import { defineConfig } from "vitest/config";

// Tests that start processes, databases or servers take a second or less on a developer machine and
// several times that on a shared CI runner: 5 seconds, Vitest's default, is too close, and the 10 of
// the hooks that start them too. What really hangs still fails, after 30.
export default defineConfig({
  test: { testTimeout: 30_000, hookTimeout: 30_000 },
});
