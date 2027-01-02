import { defineConfig } from "vitest/config";

// Tests that start processes, databases or servers take a second or less on a developer machine and
// several times that on a shared CI runner: 5 seconds, Vitest's default, is too close. A test that
// really hangs still fails, after 30.
export default defineConfig({
  test: { testTimeout: 30_000 },
});
