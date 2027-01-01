import { ApiError, createApiClient } from "@libredi/api-client";
import { type RunningService, startService } from "@libredi/service-kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { type ApiServer, createApiServer, logOptions, SERVICE } from "./server.ts";

// The api as it runs in its container: service-kit listens, the generated client calls it.
let api: ApiServer;
let running: RunningService;
let baseUrl = "";
const ADMIN_TOKEN = `libredi_0123456789abcdef_${"s".repeat(43)}`;

beforeAll(async () => {
  // Port 9 (discard) on loopback refuses connections: the database is "down".
  api = await createApiServer(
    { PGHOST: "127.0.0.1", PGPORT: "9", LIBREDI_ADMIN_TOKEN: ADMIN_TOKEN },
    false,
  );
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

  it("accepts LIBREDI_ADMIN_TOKEN as an admin token, which creates and revokes tokens", async () => {
    const admin = createApiClient({ baseUrl, token: ADMIN_TOKEN });
    await expect(admin.getCurrentToken()).resolves.toMatchObject({ role: "admin" });
    const { token, secret } = await admin.createToken({ body: { name: "viewer", role: "viewer" } });
    const viewer = createApiClient({ baseUrl, token: secret });
    await expect(viewer.getCurrentToken()).resolves.toMatchObject({ id: token.id });
    await expect(viewer.listTokens()).rejects.toMatchObject({ status: 403 });
    await admin.revokeToken({ params: { id: token.id } });
    const error = await viewer.getCurrentToken().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, problem: { title: "Unauthorized" } });
  });

  it("receives a file idempotently through the client", async () => {
    const admin = createApiClient({ baseUrl, token: ADMIN_TOKEN });
    const body = new TextEncoder().encode("UNB+UNOC:3+A:14+B:14+261201:0100+REF1'UNZ+0+REF1'");
    // A file sent to the api is a partner's, of the environment (#480).
    const partner = await admin.createPartner({
      params: { environment: "test" },
      body: { name: "Client Retail", identifiers: [] },
    });
    const intake = {
      query: { environment: "test", partnerId: partner.id },
      headers: { "Idempotency-Key": "upload-1" },
      body,
    };
    const first = await admin.receiveMessage(intake);
    const retry = await admin.receiveMessage(intake);
    expect(retry.id).toBe(first.id);
    await expect(admin.getMessage({ params: { id: first.id } })).resolves.toEqual(first);
    await expect(admin.getMessageContent({ params: { id: first.id } })).resolves.toEqual(body);
  });

  it("refuses an invalid PGPORT or LIBREDI_ADMIN_TOKEN at start-up", async () => {
    await expect(createApiServer({ PGPORT: "postgres" }, false)).rejects.toThrow(/PGPORT/);
    await expect(createApiServer({ LIBREDI_ADMIN_TOKEN: "secret" }, false)).rejects.toThrow(
      /LIBREDI_ADMIN_TOKEN is invalid/,
    );
  });

  it("starts with registries that it cannot use, and says so: the intake does not need them (#713)", async () => {
    const lines: string[] = [];
    const started = await createApiServer(
      { LIBREDI_REGISTRY_DIR: "/nowhere/registries" },
      { ...logOptions({}), stream: { write: (line: string) => lines.push(line) } },
    );
    await started.close();
    const errors = lines.map((line) => JSON.parse(line)).filter((line) => line.level === "error");
    expect(errors).toEqual([
      expect.objectContaining({
        msg: "no sample can be checked: the registries cannot be used",
        reason: expect.stringContaining("/nowhere/registries"),
      }),
    ]);
  });
});

describe("the request log", () => {
  it("names the route asked for, never what its query holds", async () => {
    const lines: string[] = [];
    const app = buildApp({
      logger: { ...logOptions({}), stream: { write: (line: string) => lines.push(line) } },
    });
    await app.inject("/messages?environment=test&fileName=Order%20of%20Example%20Retail.edi");
    await app.close();
    const requests = lines.map((line) => JSON.parse(line)).filter((line) => line.req !== undefined);
    expect(requests.map((line) => line.req.url)).toEqual(["/messages"]);
    expect(requests[0].req).toMatchObject({ method: "GET", remoteAddress: "127.0.0.1" });
    expect(lines.join("")).not.toContain("Example");
  });
});
