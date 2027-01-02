import { defineConfig } from "vitest/config";

// The properties run hundreds of random files: a second here, several on a shared CI runner, where
// Vitest's default of 5 seconds is too close. A test that really hangs still fails, after 15.
export default defineConfig({
  test: { testTimeout: 15_000 },
});
