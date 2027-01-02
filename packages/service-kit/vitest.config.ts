import { defineConfig } from "vitest/config";

// The tests of the scripts run a shell script several times each, and each run starts a hundred small
// programs: about a second on a developer machine, and several times that on a CI runner that runs
// the other files beside them. A test that really hangs still fails, after 30 seconds.
export default defineConfig({
  test: { testTimeout: 30_000 },
});
