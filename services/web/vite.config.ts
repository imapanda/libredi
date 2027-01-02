import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The console is served under / by the proxy, next to the api under /api.
// `pnpm dev` forwards /api to an api running locally (API_URL, default http://127.0.0.1:8080).
export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist", sourcemap: true },
  server: {
    proxy: {
      "/api": {
        target: process.env["API_URL"] ?? "http://127.0.0.1:8080",
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["src/test-setup.ts"],
    // A test draws whole pages: a second on a developer machine, several on a shared CI runner.
    testTimeout: 30_000,
  },
});
