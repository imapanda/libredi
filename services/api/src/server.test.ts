import { createApiClient } from "@libredi/api-client";
import { type RunningService, startService } from "@libredi/service-kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiServer, createApiServer, SERVICE } from "./server.ts";

// The api as it runs in its container: service-kit listens, the generated client calls it.
let api: ApiServer;
let running: RunningService;
let baseUrl = "";

beforeAll(async () => {
  // Port 9 (discard) on loopback refuses connections: the database is "down".
  api = await createApiServer({ PGHOST: "127.0.0.1", PGPORT: "9" }, false);
  running = await startService({
    service: SERVICE,
    createServer: () => api.server,
    onClose: () => api.close(),
    port: 0,
    host: "127.0.0.1",
  });
  baseUrl = `http://127.0.0.1:${running.port}`;
});

afterAll(() => running.close());

describe("the api service over HTTP, through the generated client", () => {
  const client = () => createApiClient({ baseUrl });

  it("is alive", async () => {
    await expect(client().getHealth()).resolves.toEqual({ status: "ok", service: SERVICE });
  });

  it("is not ready while the database is unreachable", async () => {
    await expect(client().getReadiness()).resolves.toEqual({
      status: "not_ready",
      service: SERVICE,
      checks: { database: "failed" },
    });
  });

  it("serves its OpenAPI document", async () => {
    const document = await client().getOpenApi();
    expect(document["openapi"]).toMatch(/^3\.1\./);
  });

  it("refuses an invalid PGPORT at start-up", async () => {
    await expect(createApiServer({ PGPORT: "postgres" }, false)).rejects.toThrow(/PGPORT/);
  });
});
