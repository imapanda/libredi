import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { ConfigurationService } from "../configuration/service.ts";
import {
  type EndpointTestAnswer,
  type EndpointTester,
  endpointTesterFromEnv,
  HttpEndpointTester,
  UnconfiguredEndpointTester,
} from "./endpoint-test.ts";

const SERVICE_SECRET = "service-secret-for-tests-only-0123456789";

const failedAtAuthentication: EndpointTestAnswer = {
  ok: false,
  durationMs: 812,
  steps: [
    { step: "dns", ok: true, durationMs: 3 },
    { step: "tcp", ok: true, durationMs: 20 },
    {
      step: "ssh-host-key",
      ok: true,
      durationMs: 40,
      hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
    },
    {
      step: "authentication",
      ok: false,
      durationMs: 749,
      code: "AUTHENTICATION_FAILED",
      message: "The server refused the user name or the password.",
    },
  ],
};

/** The connectors as the api reaches them: what they were asked, and what they answer. */
function fakeConnectors(answer: (body: Record<string, unknown>) => Response) {
  const asked: { authorization: string | null; body: Record<string, unknown> }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toBe("http://connectors:8080/v1/endpoints/test");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    asked.push({ authorization: new Headers(init?.headers).get("authorization"), body });
    return answer(body);
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function setup(tester: EndpointTester = new UnconfiguredEndpointTester()) {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const operator = (await tokens.create({ name: "ops", role: "operator" })).secret;
  const viewer = (await tokens.create({ name: "reader", role: "viewer" })).secret;
  const admin = (await tokens.create({ name: "root", role: "admin" })).secret;
  const configuration = new ConfigurationService();
  const audit = new MemoryAuditLog();
  const app = buildApp({ tokens, configuration, audit, endpointTester: tester });
  const sftp = await configuration.createEndpoint("test", {
    name: "retailer sftp",
    kind: "sftp-remote",
    settings: {
      host: "sftp.example.com",
      user: "edi",
      password: { env: "RETAILER_PASSWORD" },
      maxFileBytes: 2_097_152,
    },
  });
  const test = (id: string, token = operator, query = "") =>
    app.inject({
      method: "POST",
      url: `/environments/test/endpoints/${id}/test${query}`,
      headers: { authorization: `Bearer ${token}` },
    });
  return { app, configuration, audit, sftp, test, viewer, admin };
}

describe("testing the connection to an endpoint", () => {
  it("passes the connectors' answer on as is, and records the test without secrets", async () => {
    const connectors = fakeConnectors(() => json(200, failedAtAuthentication));
    const tester = new HttpEndpointTester({
      url: "http://connectors:8080",
      secret: SERVICE_SECRET,
      fetch: connectors.fetch,
    });
    const { test, sftp, audit } = await setup(tester);

    const response = await test(sftp.id, undefined, "?write=true");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(failedAtAuthentication);
    expect(response.body).not.toContain(SERVICE_SECRET);
    // The settings go as they are: the secret by reference, resolved by the connectors, with the
    // endpoint whose stored secrets they may open. Only maxFileBytes, the api's own, stays (#647).
    expect(connectors.asked).toEqual([
      {
        authorization: `Bearer ${SERVICE_SECRET}`,
        body: {
          endpointId: sftp.id,
          kind: "sftp-remote",
          settings: {
            host: "sftp.example.com",
            user: "edi",
            password: { env: "RETAILER_PASSWORD" },
          },
          write: true,
        },
      },
    ]);

    const [entry] = (await audit.list({ limit: 10 })).items;
    expect(entry).toMatchObject({
      action: "endpoint.test",
      tokenName: "ops",
      role: "operator",
      environment: "test",
      targetType: "endpoint",
      targetId: sftp.id,
      outcome: "error",
      details: {
        name: "retailer sftp",
        kind: "sftp-remote",
        write: true,
        ok: false,
        failedStep: "authentication",
        code: "AUTHENTICATION_FAILED",
        durationMs: 812,
      },
    });
    expect(JSON.stringify(entry)).not.toContain(SERVICE_SECRET);
    expect(JSON.stringify(entry)).not.toContain("RETAILER_PASSWORD");
  });

  it("is for operators and administrators, on an endpoint that exists", async () => {
    const connectors = fakeConnectors(() =>
      json(200, { ok: true, durationMs: 5, steps: [{ step: "list", ok: true, durationMs: 5 }] }),
    );
    const tester = new HttpEndpointTester({
      url: "http://connectors:8080",
      secret: SERVICE_SECRET,
      fetch: connectors.fetch,
    });
    const { test, sftp, viewer, admin } = await setup(tester);
    expect((await test(sftp.id, viewer)).statusCode).toBe(403);
    expect((await test(sftp.id, admin)).statusCode).toBe(200);
    expect((await test("nope")).statusCode).toBe(404);
    expect(connectors.asked.at(-1)?.body["write"]).toBe(false);
  });

  it("refuses the kinds the connectors do not reach, without calling them", async () => {
    const connectors = fakeConnectors(() => json(500, {}));
    const tester = new HttpEndpointTester({
      url: "http://connectors:8080",
      secret: SERVICE_SECRET,
      fetch: connectors.fetch,
    });
    const { test, configuration } = await setup(tester);
    const partner = await configuration.createPartner("test", { name: "Sample Retail" });
    const station = await configuration.createEndpoint("test", {
      partnerId: partner.id,
      name: "retail-as2",
      kind: "as2",
      settings: { url: "https://as2.example.com/", as2From: "LIBREDI", as2To: "SAMPLE-RETAIL" },
    });
    const response = await test(station.id);
    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/AS2/);
    expect(connectors.asked).toEqual([]);
  });

  it("names an account of the SFTP gateway, whose settings are the api's own", async () => {
    const result = {
      ok: false,
      durationMs: 9,
      steps: [
        {
          step: "authentication",
          ok: false,
          durationMs: 9,
          code: "GATEWAY_USER_UNKNOWN",
          message: "No user of the SFTP gateway has this endpoint.",
        },
      ],
    };
    const connectors = fakeConnectors(() => json(200, result));
    const tester = new HttpEndpointTester({
      url: "http://connectors:8080",
      secret: SERVICE_SECRET,
      fetch: connectors.fetch,
    });
    const { test, configuration } = await setup(tester);
    const gateway = await configuration.createEndpoint("test", {
      name: "retail-sftp",
      kind: "sftp-folder",
      settings: { maxFileBytes: 2_097_152 },
    });
    const response = await test(gateway.id);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(result);
    expect(connectors.asked.map(({ body }) => body)).toEqual([
      {
        endpointId: gateway.id,
        kind: "sftp-folder",
        name: "retail-sftp",
        environment: "test",
        settings: {},
        write: false,
      },
    ]);
  });

  it("answers 503 when the connectors are not configured, refuse the secret, fail or are late", async () => {
    const unconfigured = await setup();
    const response = await unconfigured.test(unconfigured.sftp.id);
    expect(response.statusCode).toBe(503);
    expect(response.json().detail).toMatch(/CONNECTORS_API_SECRET/);
    expect((await unconfigured.audit.list({ limit: 1 })).items[0]).toMatchObject({
      action: "endpoint.test",
      outcome: "error",
      details: { ok: false, failedStep: null },
    });

    for (const answer of [
      () => json(401, { title: "Unauthorized" }),
      () => json(500, { title: "boom" }),
      () => json(200, { ok: true, steps: "everything is fine" }),
      () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const tester = new HttpEndpointTester({
        url: "http://connectors:8080",
        secret: SERVICE_SECRET,
        fetch: fakeConnectors(answer).fetch,
      });
      const { test, sftp } = await setup(tester);
      const failed = await test(sftp.id);
      expect(failed.statusCode).toBe(503);
      expect(failed.body).not.toContain(SERVICE_SECRET);
    }

    const late = new HttpEndpointTester({
      url: "http://connectors:8080",
      secret: SERVICE_SECRET,
      timeoutMs: 50,
      fetch: ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        })) as typeof globalThis.fetch,
    });
    const slow = await setup(late);
    const timedOut = await slow.test(slow.sftp.id);
    expect(timedOut.statusCode).toBe(503);
    expect(timedOut.json().detail).toMatch(/did not answer within/);
  });

  it("says when to retry when the connectors run as many tests as they can", async () => {
    const busy = () => {
      const answer = json(503, { title: "Service Unavailable", code: "OVERLOADED" });
      answer.headers.set("retry-after", "4");
      return answer;
    };
    const { test, sftp } = await setup(
      new HttpEndpointTester({
        url: "http://connectors:8080",
        secret: SERVICE_SECRET,
        fetch: fakeConnectors(busy).fetch,
      }),
    );
    const refused = await test(sftp.id);
    expect(refused.statusCode).toBe(503);
    expect(refused.headers["retry-after"]).toBe("4");
    expect(refused.json()).toMatchObject({
      code: "OVERLOADED",
      detail: expect.stringMatching(/as many connection tests as they can.*Retry in 4 seconds/),
    });
  });

  it("answers 422 when the connectors refuse the endpoint's settings, without quoting them", async () => {
    const tester = new HttpEndpointTester({
      url: "http://connectors:8080",
      secret: SERVICE_SECRET,
      fetch: fakeConnectors(() => json(400, { detail: "settings.host: secret-looking text" }))
        .fetch,
    });
    const { test, sftp } = await setup(tester);
    const response = await test(sftp.id);
    expect(response.statusCode).toBe(422);
    expect(response.body).not.toContain("secret-looking text");
    // The answer says where to look: the connectors' allowed variables and folders (#349).
    expect(response.json().detail).toMatch(/allowedEnvPrefixes.*allowedDirs/);
  });
});

describe("the tester of the deployment", () => {
  it("reads the service secret from a file, and is not configured without one", async () => {
    expect(endpointTesterFromEnv({})).toBeInstanceOf(UnconfiguredEndpointTester);
    const folder = mkdtempSync(join(tmpdir(), "libredi-secret-"));
    const file = join(folder, "connectors-secret");
    writeFileSync(file, `${SERVICE_SECRET}\n`);
    const asked: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      asked.push(new Headers(init?.headers).get("authorization") ?? "");
      return json(200, { ok: true, durationMs: 1, steps: [] });
    }) as typeof globalThis.fetch;
    try {
      const tester = endpointTesterFromEnv({
        CONNECTORS_API_SECRET_FILE: file,
        LIBREDI_CONNECTORS_URL: "http://connectors.internal:8080",
      });
      expect(tester).toBeInstanceOf(HttpEndpointTester);
      await tester.test({
        endpointId: "7",
        name: "erp drop",
        environment: "test",
        kind: "local-folder",
        settings: { dir: "/data/out" },
        write: false,
      });
      expect(asked).toEqual([`Bearer ${SERVICE_SECRET}`]);
    } finally {
      globalThis.fetch = original;
    }
    expect(() =>
      endpointTesterFromEnv({ CONNECTORS_API_SECRET_FILE: join(folder, "none") }),
    ).toThrow(/cannot be read/);
  });
});
