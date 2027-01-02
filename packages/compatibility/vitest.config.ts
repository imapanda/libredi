import { defineConfig } from "vitest/config";

// These tests unpack two versions of the repository, start an api, mapping workers and the MCP
// servers, and compare thousands of schemas: seconds on a quiet machine, several times that on a
// shared runner. A test that really hangs still fails.
export default defineConfig({
  test: { testTimeout: 60_000, hookTimeout: 60_000 },
});
