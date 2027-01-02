import { readFileSync } from "node:fs";
import { keyringFrom, open, type SealKey, sealKeyOf } from "@libredi/secrets";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import {
  type EndpointSecretRepository,
  EndpointSecretService,
  InMemoryEndpointSecretRepository,
  sealKeyFromEnv,
  secretContext,
} from "./secrets.ts";
import { ConfigurationService, checkSettings } from "./service.ts";

// Fictitious private sealing keys, for tests only.
const K1 = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64");
const K2 = Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i)).toString("base64");
/** The connectors' private key, to check what the api sealed; the api has only SEAL_KEY. */
const KEYRING = keyringFrom(`test-1:${K1}`);
const SEAL_KEY = sealKeyOf(KEYRING);

/** A password no answer, audit entry or log line may contain, whole or in part. */
const PASSWORD = "Fict1tious-SFTP-p4ssword";
const PRIVATE_KEY =
  "-----BEGIN FICTITIOUS KEY-----\nAAAAfictitious\n-----END FICTITIOUS KEY-----\n";

export interface SecretsFixture {
  readonly configuration: ConfigurationService;
  readonly repository: EndpointSecretRepository;
  /** The sealed value as the connectors would read it, for the checks of what was sealed. */
  sealedValue(endpointId: string, field: string): Promise<string | undefined>;
}

/**
 * The behaviour of the secrets of the endpoints, whatever keeps them: in memory below, and on
 * PostgreSQL as libredi_api in storage/endpoint-secrets.test.ts.
 */
export function describeEndpointSecrets(
  name: string,
  fixture: (options?: { now?: () => Date }) => Promise<SecretsFixture>,
): void {
  describe(`the secrets of the endpoints, ${name}`, () => {
    /** `null`: the api has no public sealing key. */
    async function setup(sealKey: SealKey | null = SEAL_KEY) {
      const { configuration, repository, sealedValue } = await fixture();
      const tokens = new TokenService(new InMemoryTokenRepository());
      const admin = (await tokens.create({ name: "root", role: "admin" })).secret;
      const operator = (await tokens.create({ name: "ops", role: "operator" })).secret;
      const viewer = (await tokens.create({ name: "reader", role: "viewer" })).secret;
      const everywhere = (
        await tokens.create({
          name: "root everywhere",
          role: "admin",
          environments: ["test", "production"],
        })
      ).secret;
      const audit = new MemoryAuditLog();
      const lines: string[] = [];
      const app = buildApp({
        tokens,
        configuration,
        audit,
        endpointSecrets: new EndpointSecretService({
          configuration,
          repository,
          sealKey: sealKey ?? undefined,
        }),
        logger: { level: "trace", stream: { write: (line: string) => lines.push(line) } },
      });
      const sftp = await configuration.createEndpoint("test", {
        name: "retailer sftp",
        kind: "sftp-remote",
        settings: { host: "sftp.example.com", user: "edi", password: { stored: "password" } },
      });
      const production = await configuration.createEndpoint("production", {
        name: "retailer sftp",
        kind: "sftp-remote",
        settings: { host: "sftp.example.com", user: "edi", password: { stored: "password" } },
      });
      const call = (
        method: "GET" | "PUT" | "DELETE",
        path: string,
        token: string,
        payload?: unknown,
      ) =>
        app.inject({
          method,
          url: path,
          headers: { authorization: `Bearer ${token}` },
          ...(payload === undefined ? {} : { payload: payload as object }),
        });
      const secretsOf = (id: string, environment = "test") =>
        `/environments/${environment}/endpoints/${id}/secrets`;
      return {
        app,
        audit,
        lines,
        sftp,
        production,
        call,
        secretsOf,
        sealedValue,
        admin,
        operator,
        viewer,
        everywhere,
      };
    }

    it("seals what an admin enters, for this endpoint and field, and never returns it", async () => {
      const { call, secretsOf, sftp, admin, sealedValue, lines, audit } = await setup();
      const response = await call("PUT", `${secretsOf(sftp.id)}/password`, admin, {
        value: PASSWORD,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        field: "password",
        keyId: "test-1",
        updatedAt: expect.any(String),
      });
      expect(response.body).not.toContain(PASSWORD);

      const sealed = await sealedValue(sftp.id, "password");
      expect(sealed).toMatch(/^lsec2\.test-1\./);
      expect(sealed).not.toContain(PASSWORD);
      // What the connectors open, for this endpoint's password and nowhere else.
      expect(
        open(KEYRING, secretContext("test", sftp.id, "password"), sealed as string).reveal(),
      ).toBe(PASSWORD);
      // Another endpoint, another field, another environment: it does not open there.
      for (const elsewhere of [
        secretContext("test", "999", "password"),
        secretContext("test", sftp.id, "privateKey"),
        secretContext("production", sftp.id, "password"),
      ]) {
        expect(() => open(KEYRING, elsewhere, sealed as string), elsewhere).toThrow(
          /does not open/,
        );
      }

      const [entry] = (await audit.list({ limit: 10 })).items;
      expect(entry).toMatchObject({
        action: "endpoint-secret.set",
        environment: "test",
        targetType: "endpoint",
        targetId: sftp.id,
        outcome: "success",
        details: { name: "retailer sftp", field: "password", keyId: "test-1" },
      });
      expect(JSON.stringify(entry)).not.toContain(PASSWORD);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.join("\n")).not.toContain(PASSWORD);
    });

    it("lists which secrets are set, without values, to anyone who may read the endpoint", async () => {
      const { call, secretsOf, sftp, admin, viewer } = await setup();
      await call("PUT", `${secretsOf(sftp.id)}/password`, admin, { value: PASSWORD });
      await call("PUT", `${secretsOf(sftp.id)}/privateKey`, admin, { value: PRIVATE_KEY });

      const listed = await call("GET", secretsOf(sftp.id), viewer);
      expect(listed.statusCode).toBe(200);
      expect(listed.json().items.map((item: { field: string }) => item.field)).toEqual([
        "password",
        "privateKey",
      ]);
      expect(listed.body).not.toContain(PASSWORD);
      expect(listed.body).not.toContain("FICTITIOUS KEY");
      expect(listed.body).not.toContain("lsec1");

      // Nor the endpoint itself: its settings name the secret, they do not hold it.
      const endpoints = await call("GET", "/environments/test/endpoints", viewer);
      expect(endpoints.body).not.toContain(PASSWORD);
      expect(endpoints.body).not.toContain("lsec2");
    });

    it("replaces a secret, and seals it to the current public key", async () => {
      const { call, secretsOf, sftp, admin, sealedValue } = await setup(
        sealKeyOf(keyringFrom(`test-2:${K2},test-1:${K1}`)),
      );
      await call("PUT", `${secretsOf(sftp.id)}/password`, admin, { value: "first" });
      const second = await call("PUT", `${secretsOf(sftp.id)}/password`, admin, {
        value: PASSWORD,
      });
      expect(second.json()).toMatchObject({ field: "password", keyId: "test-2" });
      const listed = await call("GET", secretsOf(sftp.id), admin);
      expect(listed.json().items).toHaveLength(1);
      const sealed = (await sealedValue(sftp.id, "password")) as string;
      expect(
        open(
          keyringFrom(`test-2:${K2}`),
          secretContext("test", sftp.id, "password"),
          sealed,
        ).reveal(),
      ).toBe(PASSWORD);
    });

    it("lets admins only store or remove a secret, in the environments of their token", async () => {
      const { call, secretsOf, sftp, production, operator, viewer, admin, everywhere } =
        await setup();
      const put = (token: string, path = `${secretsOf(sftp.id)}/password`) =>
        call("PUT", path, token, { value: PASSWORD });
      expect((await put(operator)).statusCode).toBe(403);
      expect((await put(viewer)).statusCode).toBe(403);
      expect((await call("DELETE", `${secretsOf(sftp.id)}/password`, operator)).statusCode).toBe(
        403,
      );
      // Tokens are for test unless made for production too (#274).
      const inProduction = `${secretsOf(production.id, "production")}/password`;
      expect((await put(admin, inProduction)).statusCode).toBe(403);
      expect((await put(everywhere, inProduction)).statusCode).toBe(200);
      expect((await call("GET", secretsOf(sftp.id), "not-a-token")).statusCode).toBe(401);
    });

    it("finds the endpoint in the environment of the path only", async () => {
      const { call, secretsOf, production, sftp, everywhere } = await setup();
      // The production endpoint through the test environment: not found, nothing stored.
      const crossed = await call("PUT", `${secretsOf(production.id)}/password`, everywhere, {
        value: PASSWORD,
      });
      expect(crossed.statusCode).toBe(404);
      expect((await call("GET", secretsOf("424242"), everywhere)).statusCode).toBe(404);
      expect((await call("GET", secretsOf(sftp.id, "production"), everywhere)).statusCode).toBe(
        404,
      );
    });

    it("refuses a malformed field or value without quoting the value", async () => {
      const { app, call, secretsOf, sftp, admin, lines } = await setup();
      const tooLong = `${PASSWORD}${"x".repeat(16_384)}`;
      const long = await call("PUT", `${secretsOf(sftp.id)}/password`, admin, { value: tooLong });
      expect(long.statusCode).toBe(400);
      expect(long.body).not.toContain(PASSWORD);
      // 6,000 characters, 18,000 bytes: what is sealed is bounded in bytes.
      const wide = await call("PUT", `${secretsOf(sftp.id)}/password`, admin, {
        value: `${PASSWORD}${"€".repeat(6_000)}`,
      });
      expect(wide.statusCode).toBe(400);
      expect(wide.body).not.toContain(PASSWORD);
      const empty = await call("PUT", `${secretsOf(sftp.id)}/password`, admin, { value: "" });
      expect(empty.statusCode).toBe(400);
      const other = await call("PUT", `${secretsOf(sftp.id)}/password`, admin, {
        value: PASSWORD,
        note: PASSWORD,
      });
      expect(other.statusCode).toBe(400);
      expect(other.body).not.toContain(PASSWORD);
      const field = await call("PUT", `${secretsOf(sftp.id)}/Pass%20word`, admin, {
        value: PASSWORD,
      });
      expect(field.statusCode).toBe(400);
      expect(field.body).not.toContain(PASSWORD);
      // A body that is not JSON, such as a password badly escaped in a shell: not quoted back.
      const broken = await app.inject({
        method: "PUT",
        url: `${secretsOf(sftp.id)}/password`,
        headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
        payload: `{"value": "${PASSWORD}"x}`,
      });
      expect(broken.statusCode).toBe(400);
      expect(broken.body).not.toContain(PASSWORD);
      expect(lines.join("\n")).not.toContain(PASSWORD);
      expect((await call("GET", secretsOf(sftp.id), admin)).json().items).toEqual([]);
    });

    it("stores a secret of the largest size, whatever its characters", async () => {
      const { call, secretsOf, sftp, admin, sealedValue } = await setup();
      // 16,384 bytes, in two- and one-byte characters.
      const largest = `${"é".repeat(8_000)}${"k".repeat(384)}`;
      const stored = await call("PUT", `${secretsOf(sftp.id)}/privateKey`, admin, {
        value: largest,
      });
      expect(stored.statusCode).toBe(200);
      const sealed = (await sealedValue(sftp.id, "privateKey")) as string;
      expect(open(KEYRING, secretContext("test", sftp.id, "privateKey"), sealed).reveal()).toBe(
        largest,
      );
    });

    it("answers 503 and stores nothing without a public sealing key", async () => {
      const { call, secretsOf, sftp, admin, sealedValue, lines } = await setup(null);
      const response = await call("PUT", `${secretsOf(sftp.id)}/password`, admin, {
        value: PASSWORD,
      });
      expect(response.statusCode).toBe(503);
      expect(response.json().detail).toMatch(/LIBREDI_SEAL_PUBLIC_KEY/);
      expect(response.body).not.toContain(PASSWORD);
      expect(lines.join("\n")).not.toContain(PASSWORD);
      expect(await sealedValue(sftp.id, "password")).toBeUndefined();
    });

    it("removes a secret, and says when there is none", async () => {
      const { call, secretsOf, sftp, admin, audit, sealedValue } = await setup();
      await call("PUT", `${secretsOf(sftp.id)}/password`, admin, { value: PASSWORD });
      const removed = await call("DELETE", `${secretsOf(sftp.id)}/password`, admin);
      expect(removed.statusCode).toBe(204);
      expect(await sealedValue(sftp.id, "password")).toBeUndefined();
      expect((await call("GET", secretsOf(sftp.id), admin)).json().items).toEqual([]);
      expect((await call("DELETE", `${secretsOf(sftp.id)}/password`, admin)).statusCode).toBe(404);
      const [entry] = (await audit.list({ limit: 10 })).items;
      expect(entry).toMatchObject({
        action: "endpoint-secret.delete",
        targetId: sftp.id,
        details: { name: "retailer sftp", field: "password" },
      });
    });
  });
}

describeEndpointSecrets("in memory", async () => {
  const repository = new InMemoryEndpointSecretRepository();
  return {
    configuration: new ConfigurationService(),
    repository,
    sealedValue: async (endpointId, field) => repository.sealedValue(endpointId, field),
  };
});

describe("the public sealing key of the api", () => {
  it("is optional, and refused when malformed, without quoting it", () => {
    const line = `test-1:${Buffer.from(SEAL_KEY.publicKey).toString("base64")}`;
    expect(sealKeyFromEnv({})).toBeUndefined();
    expect(sealKeyFromEnv({ LIBREDI_SEAL_PUBLIC_KEY: " " })).toBeUndefined();
    expect(sealKeyFromEnv({ LIBREDI_SEAL_PUBLIC_KEY: line })).toEqual(SEAL_KEY);
    const short = Buffer.alloc(16, 7).toString("base64");
    expect(() => sealKeyFromEnv({ LIBREDI_SEAL_PUBLIC_KEY: `test-1:${short}` })).toThrow(
      /not 32 bytes/,
    );
    try {
      sealKeyFromEnv({ LIBREDI_SEAL_PUBLIC_KEY: `test-1:${short}` });
    } catch (error) {
      expect((error as Error).message).not.toContain(short);
    }
  });

  it("is never what the api reads the private keys from", () => {
    // The connectors' variable is not the api's: an api given only private keys seals nothing.
    expect(sealKeyFromEnv({ LIBREDI_SEAL_PRIVATE_KEYS: `test-1:${K1}` })).toBeUndefined();
  });
});

describe("the settings of an endpoint", () => {
  const VALUE = "Fict1tious-value";
  const refused = [
    { password: VALUE },
    { imap: { password: VALUE } },
    { servers: [{ apiKey: VALUE }] },
    { nested: [[{ pwd: VALUE }]] },
    { webhookSecret: 12 },
    { privateKey: { stored: "privateKey", env: "PW" } },
    { token: { value: VALUE } },
    { headers: { Authorization: `Bearer ${VALUE}` } },
    { headers: { "X-Api-Key": VALUE } },
    { secretAccessKey: VALUE },
    { accessKey: VALUE },
    { bearer_token: VALUE },
    { pass: VALUE },
    { tokens: [VALUE] },
    { privateKeyPem: VALUE },
    { secretBase64: VALUE },
    { bearer: VALUE },
    { auth: VALUE },
    { auth: { password: VALUE } },
    { auth: { type: "basic", value: VALUE } },
    { auth: { basic: `edi:${VALUE}` } },
    { auth: [VALUE] },
    { auth: { user: { name: VALUE, pin: 1234 }, pair: [VALUE] } },
    { hmac: VALUE },
    { pw: VALUE },
    { apikeys: [VALUE] },
    { headers: { "X-Auth": VALUE } },
  ];
  const accepted = [
    { password: { stored: "password" } },
    { password: { env: "LIBREDI_ENDPOINT_PW" } },
    { privateKey: { file: "/run/secrets/key" } },
    { password: null },
    { requirePassword: true },
    { host: "sftp.example.com", user: "edi", hostKeyFingerprint: "SHA256:fictitious" },
    { hostKeyAlgorithms: ["ssh-ed25519"], keyId: "2026-12", publicKey: "ssh-ed25519 AAAA" },
    { tokenUrl: "https://auth.example.com/token", passwordFile: "/run/secrets/pw" },
    { passive: true, bypass: "proxy" },
    { url: "sftp://edi@example.com/in", note: "password: ask the partner" },
    { auth: { type: "basic", user: "edi", password: { stored: "password" } } },
    { certificatePem: "-----BEGIN CERTIFICATE-----", publicKeyPem: "-----BEGIN PUBLIC KEY-----" },
  ];

  it("never hold a secret's value, at any depth: viewers read them", async () => {
    const configuration = new ConfigurationService();
    for (const settings of refused) {
      const created = configuration.createEndpoint("test", {
        name: "refused",
        kind: "sftp-remote",
        settings,
      });
      await expect(created, JSON.stringify(settings)).rejects.toMatchObject({ statusCode: 400 });
      await created.catch((error: Error) => {
        expect(error.message).toMatch(/holds a secret: name it by reference/);
        expect(error.message).not.toContain(VALUE);
      });
    }
    // Nor an address with a password in it, whatever its name and its scheme (#469).
    for (const settings of [
      { url: `https://edi:${VALUE}@example.com/in` },
      { servers: [{ at: ` sftp://edi:${VALUE}@example.com` }] },
      { url: `https://${VALUE}@example.com/in` },
      { url: `https:edi:${VALUE}@example.com/in` },
    ]) {
      const created = configuration.createEndpoint("test", {
        name: "refused",
        kind: "http-webhook",
        settings,
      });
      await expect(created, JSON.stringify(settings)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(
          /^The setting "(url|servers\[0\]\.at)" is an address that holds/,
        ),
      });
      await created.catch((error: Error) => expect(error.message).not.toContain(VALUE));
    }
    expect(await configuration.listEndpoints("test")).toEqual([]);
    // Settings nested too deep for a check are refused, not walked until the stack ends.
    let deep: Record<string, unknown> = { host: "x" };
    for (let level = 0; level < 40; level++) deep = { a: deep };
    await expect(
      configuration.createEndpoint("test", { name: "deep", kind: "sftp-remote", settings: deep }),
    ).rejects.toMatchObject({ statusCode: 400 });
    for (const [index, settings] of accepted.entries()) {
      await configuration.createEndpoint("test", {
        name: `ok ${index}`,
        kind: "sftp-remote",
        settings,
      });
    }
  });

  // The console's form refuses the same ones before it sends them (services/web, settings.test.ts).
  it.each(
    (
      JSON.parse(
        readFileSync(
          new URL("../../../../packages/contracts/src/secret-setting-cases.json", import.meta.url),
          "utf8",
        ),
      ) as { cases: { settings: Record<string, unknown>; held: string | null }[] }
    ).cases,
  )("hold a secret or not, as the console says: $settings", ({ settings, held }) => {
    const check = () => checkSettings(settings);
    if (held === null) expect(check).not.toThrow();
    // The setting is named by its path: `auth.pin`, `proxy[0]`.
    else expect(check).toThrow(new RegExp(`"(.+\\.)?${held}(\\[\\d+\\])*(\\.\\w+)?"`));
  });

  it("are checked on an update too", async () => {
    const configuration = new ConfigurationService();
    const endpoint = await configuration.createEndpoint("test", {
      name: "sftp",
      kind: "sftp-remote",
      settings: { password: { stored: "password" } },
    });
    await expect(
      configuration.updateEndpoint("test", endpoint.id, { settings: { password: VALUE } }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect((await configuration.getEndpoint("test", endpoint.id)).settings).toEqual({
      password: { stored: "password" },
    });
  });
});
