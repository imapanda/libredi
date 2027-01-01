import { defineConfig, devices } from "@playwright/test";

/*
 * The console in a real browser, against the Compose stack of scripts/e2e-compose.sh
 * (E2E_CONSOLE=1), which sets CONSOLE_URL (the proxy, which serves the console and the api under
 * /api), LIBREDI_E2E_TOKEN (an admin token of the run) and PLAYWRIGHT_OUTPUT (where the traces go,
 * in the run's folder, which the script removes). Not part of `pnpm test`: the specs end in
 * `.e2e.ts`, which vitest does not look for.
 */
export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  // The specs hand the same stack on to each other: one at a time, in order.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [["list"]],
  outputDir: process.env["PLAYWRIGHT_OUTPUT"] ?? "test-results",
  timeout: 120_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: process.env["CONSOLE_URL"] ?? "http://127.0.0.1:8080",
    trace: "retain-on-failure",
    locale: "en-GB",
    colorScheme: "light",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
