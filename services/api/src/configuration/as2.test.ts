import { createPrivateKey, X509Certificate } from "node:crypto";
import { keyringFrom, open, type SealKey, sealKeyOf } from "@libredi/secrets";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import {
  type As2Certificate,
  type As2CertificateRepository,
  As2CertificateService,
  as2KeyContext,
  InMemoryAs2CertificateRepository,
  MAX_AS2_CERTIFICATES,
} from "./as2.ts";
import { InMemoryConfigurationRepository } from "./repository.ts";
import { ConfigurationService } from "./service.ts";
import { type TestCertificate, testCertificate } from "./test-certificate.ts";

// A fictitious private sealing key, for tests only. The api has only the public one.
const KEYRING = keyringFrom(
  `test-1:${Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64")}`,
);
const SEAL_KEY = sealKeyOf(KEYRING);
const DAY = 86_400_000;

export interface As2Fixture {
  readonly configuration: ConfigurationService;
  readonly repository: As2CertificateRepository;
  /** The sealed private key as the connectors would read it. */
  sealedKey(id: string): Promise<string | null | undefined>;
}

/** Slow to make: the same ones for every test. */
let ours: TestCertificate;
let oursNext: TestCertificate;
let partner: TestCertificate;
let third: TestCertificate;
beforeAll(() => {
  ours = testCertificate({ name: "LIBREDI TEST ONLY", serial: 1 });
  oursNext = testCertificate({ name: "LIBREDI TEST ONLY", serial: 2 });
  partner = testCertificate({ name: "ACME TEST ONLY", serial: 3 });
  third = testCertificate({ name: "ACME TEST ONLY", serial: 4 });
});

/**
 * The behaviour of the AS2 certificates, whatever keeps them: in memory below, and on PostgreSQL as
 * libredi_api in storage/as2-certificates.test.ts.
 */
export function describeAs2Certificates(name: string, fixture: () => Promise<As2Fixture>): void {
  describe(`the certificates of the AS2 gateway, ${name}`, () => {
    /** `null`: the api has no public sealing key. */
    async function setup(sealKey: SealKey | null = SEAL_KEY) {
      const { configuration, repository, sealedKey } = await fixture();
      const tokens = new TokenService(new InMemoryTokenRepository());
      const token = async (
        role: "admin" | "operator" | "viewer",
        environments?: ("production" | "test")[],
      ) =>
        (await tokens.create({ name: role, role, ...(environments ? { environments } : {}) }))
          .secret;
      const admin = await token("admin", ["test", "production"]);
      const audit = new MemoryAuditLog();
      const lines: string[] = [];
      const app = buildApp({
        tokens,
        configuration,
        audit,
        as2Certificates: new As2CertificateService({
          configuration,
          repository,
          sealKey: sealKey ?? undefined,
        }),
        logger: { level: "trace", stream: { write: (line: string) => lines.push(line) } },
      });
      const call = (
        method: "GET" | "POST" | "PATCH" | "DELETE",
        path: string,
        payload?: unknown,
        as = admin,
      ) =>
        app.inject({
          method,
          url: `/environments/${path}`,
          headers: { authorization: `Bearer ${as}` },
          ...(payload === undefined ? {} : { payload: payload as object }),
        });
      const add = async (input: object, environment = "test") => {
        const response = await call("POST", `${environment}/as2-certificates`, input);
        expect(response.statusCode, response.body).toBe(201);
        return response.json() as As2Certificate;
      };
      const states = async (environment = "test") =>
        (
          (await call("GET", `${environment}/as2-certificates`)).json() as {
            items: As2Certificate[];
          }
        ).items.map((c) => `${c.as2Id}:${c.serialNumber}:${c.state}`);
      return { call, add, states, token, audit, lines, sealedKey, configuration };
    }

    it("adds one of ours: the key is sealed for it, and is nowhere else", async () => {
      const { add, call, sealedKey, lines, audit } = await setup();
      const added = await add({
        as2Id: "LIBREDI",
        certificate: ours.certificate,
        privateKey: ours.privateKey,
      });
      const read = new X509Certificate(ours.certificate);
      expect(added).toMatchObject({
        as2Id: "LIBREDI",
        environment: "test",
        ours: true,
        state: "current",
        keyId: "test-1",
        fingerprint: read.fingerprint256.replaceAll(":", "").toLowerCase(),
        subject: "CN=LIBREDI TEST ONLY",
        notAfter: new Date(read.validTo).toISOString(),
      });
      const sealed = (await sealedKey(added.id)) as string;
      const opened = open(KEYRING, as2KeyContext("test", added.fingerprint), sealed).reveal();
      expect(createPrivateKey(opened).equals(ours.key)).toBe(true);
      expect(() => open(KEYRING, as2KeyContext("production", added.fingerprint), sealed)).toThrow();

      const everything = [
        JSON.stringify(added),
        (await call("GET", "test/as2-certificates")).body,
        (await call("GET", `test/as2-certificates/${added.id}`)).body,
        JSON.stringify(await audit.list({ environment: "test", limit: 10 })),
        ...lines,
      ].join("\n");
      const secret = ours.privateKey.split("\n")[5] as string;
      expect(everything).not.toContain(secret);
      expect(everything).not.toContain("PRIVATE KEY");
      expect((await audit.list({ environment: "test", limit: 10 })).items[0]).toMatchObject({
        action: "certificate.add",
        targetId: added.id,
        details: { as2Id: "LIBREDI", ours: true, fingerprint: added.fingerprint },
      });
    });

    it("rotates a certificate without a moment when neither is understood", async () => {
      const { add, call, states } = await setup();
      const first = await add({ as2Id: "ACME", certificate: partner.certificate });
      expect(first).toMatchObject({ ours: false, keyId: null, state: "current" });
      const next = await add({ as2Id: "ACME", certificate: third.der });
      expect(await states()).toEqual(["ACME:03:current", "ACME:04:next"]);

      const promote = (id: string) => call("POST", `test/as2-certificates/${id}/promotion`);
      const promoted = await promote(next.id);
      expect(promoted.statusCode).toBe(200);
      expect(promoted.json()).toMatchObject({ id: next.id, state: "current" });
      expect(await states()).toEqual(["ACME:03:previous", "ACME:04:current"]);
      expect((await promote(next.id)).statusCode).toBe(409);
      // The partner was not ready: back, the same way.
      expect((await promote(first.id)).statusCode).toBe(200);
      expect(await states()).toEqual(["ACME:03:current", "ACME:04:previous"]);

      // A third one waits until one is removed.
      const waits = await call("POST", "test/as2-certificates", {
        as2Id: "ACME",
        certificate: ours.certificate,
      });
      expect(waits.statusCode).toBe(409);
      expect(waits.json().detail).toContain("two certificates already");
      // The current one does not go from under the other.
      const current = await call("DELETE", `test/as2-certificates/${first.id}`);
      expect([current.statusCode, current.json().detail]).toEqual([
        409,
        expect.stringContaining("make that one the current one first"),
      ]);
      expect((await call("DELETE", `test/as2-certificates/${next.id}`)).statusCode).toBe(204);
      expect(await states()).toEqual(["ACME:03:current"]);
      expect((await call("DELETE", `test/as2-certificates/${next.id}`)).statusCode).toBe(404);
    });

    it("keeps an identifier whole: ours or a partner's, each certificate once", async () => {
      const { add, call } = await setup();
      await add({ as2Id: "LIBREDI", certificate: ours.certificate, privateKey: ours.privateKey });
      const again = await call("POST", "test/as2-certificates", {
        as2Id: "LIBREDI",
        certificate: ours.certificate,
        privateKey: ours.privateKey,
      });
      expect([again.statusCode, again.json().detail]).toEqual([
        409,
        "The identifier has this certificate already.",
      ]);
      const mixed = await call("POST", "test/as2-certificates", {
        as2Id: "LIBREDI",
        certificate: partner.certificate,
      });
      expect(mixed.statusCode).toBe(409);
      expect(mixed.json().detail).toContain("ours or a partner's");
      // The same identifier of another environment is another one.
      await add({ as2Id: "LIBREDI", certificate: partner.certificate }, "production");
    });

    it("refuses what the gateway could not use, and never quotes a key", async () => {
      const { call } = await setup();
      const small = testCertificate({ bits: 1024 });
      const expired = testCertificate({
        from: new Date(Date.now() - 20 * DAY),
        to: new Date(Date.now() - DAY),
      });
      const backwards = testCertificate({
        from: new Date(Date.now() + 9 * DAY),
        to: new Date(Date.now() + DAY),
      });
      const encrypted = ours.key
        .export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "open sesame" })
        .toString();
      for (const [input, message] of [
        [{ certificate: "hello, not a certificate" }, "one X.509 certificate"],
        [{ certificate: ours.certificate + partner.certificate }, "one X.509 certificate"],
        [{ certificate: ours.privateKey + ours.certificate }, "holds a private key"],
        [{ certificate: "aGVsbG8=" }, "not an X.509 certificate"],
        [{ certificate: small.certificate }, "2048 bits"],
        [{ certificate: expired.certificate }, "expired on"],
        [{ certificate: backwards.certificate }, "ends before it begins"],
        [{ certificate: ours.certificate, privateKey: partner.privateKey }, "not the one of the"],
        [{ certificate: ours.certificate, privateKey: "no key" }, "cannot be read"],
        [{ certificate: ours.certificate, privateKey: encrypted }, "passphrase"],
        [
          { certificate: ours.certificate, privateKey: encrypted, passphrase: "wrong" },
          "passphrase",
        ],
      ] as const) {
        const response = await call("POST", "test/as2-certificates", { as2Id: "X", ...input });
        expect([response.statusCode, response.json().detail], message).toEqual([
          400,
          expect.stringContaining(message),
        ]);
        expect(response.body).not.toContain("BEGIN");
      }
      const opened = await call("POST", "test/as2-certificates", {
        as2Id: "X",
        certificate: ours.certificate,
        privateKey: encrypted,
        passphrase: "open sesame",
      });
      expect(opened.statusCode).toBe(201);
      for (const as2Id of [
        "",
        " X",
        "X ",
        'X"Y',
        "X\\Y",
        "X\nY",
        "$X$",
        "%X%",
        "é",
        "x".repeat(129),
      ]) {
        expect(
          (
            await call("POST", "test/as2-certificates", {
              as2Id,
              certificate: partner.certificate,
            })
          ).statusCode,
          as2Id,
        ).toBe(400);
      }
    });

    it("does not make a certificate current before it is valid, nor after", async () => {
      const { add, call } = await setup();
      await add({ as2Id: "ACME", certificate: partner.certificate });
      const later = await add({
        as2Id: "ACME",
        certificate: testCertificate({
          from: new Date(Date.now() + DAY),
          to: new Date(Date.now() + 9 * DAY),
        }).certificate,
      });
      const response = await call("POST", `test/as2-certificates/${later.id}/promotion`);
      expect([response.statusCode, response.json().detail]).toEqual([
        409,
        "The certificate is not valid yet.",
      ]);
    });

    it("keeps the current certificate of an endpoint in use", async () => {
      const { add, call, configuration } = await setup();
      const mine = await add({
        as2Id: "LIBREDI",
        certificate: ours.certificate,
        privateKey: ours.privateKey,
      });
      const theirs = await add({ as2Id: "ACME", certificate: partner.certificate });
      const acme = await configuration.createPartner("test", { name: "Acme" });
      const endpoint = await configuration.createEndpoint("test", {
        partnerId: acme.id,
        name: "acme-as2",
        kind: "as2",
        settings: { url: "https://as2.acme.example/", as2From: "LIBREDI", as2To: "ACME" },
      });
      for (const { id } of [mine, theirs]) {
        const response = await call("DELETE", `test/as2-certificates/${id}`);
        expect([response.statusCode, response.json().detail]).toEqual([
          409,
          expect.stringContaining("acme-as2"),
        ]);
      }
      const next = await add({
        as2Id: "LIBREDI",
        certificate: oursNext.certificate,
        privateKey: oursNext.privateKey,
      });
      expect((await call("DELETE", `test/as2-certificates/${next.id}`)).statusCode).toBe(204);
      await configuration.updateEndpoint("test", endpoint.id, { enabled: false });
      expect((await call("DELETE", `test/as2-certificates/${theirs.id}`)).statusCode).toBe(204);
    });

    it("is for the admins of the environment; its viewers read it", async () => {
      const { add, call, token } = await setup();
      const added = await add({ as2Id: "ACME", certificate: partner.certificate });
      const viewer = await token("viewer");
      const operator = await token("operator");
      const one = `test/as2-certificates/${added.id}`;
      expect((await call("GET", one, undefined, viewer)).json().certificate).toBe(
        partner.certificate.trim(),
      );
      expect((await call("GET", "test/as2-certificates", undefined, viewer)).body).not.toContain(
        "BEGIN CERTIFICATE",
      );
      const body = { as2Id: "X", certificate: third.certificate };
      expect((await call("POST", "test/as2-certificates", body, operator)).statusCode).toBe(403);
      expect((await call("POST", `${one}/promotion`, undefined, operator)).statusCode).toBe(403);
      expect((await call("DELETE", one, undefined, operator)).statusCode).toBe(403);
      const testOnly = await token("admin", ["test"]);
      expect((await call("POST", "production/as2-certificates", body, testOnly)).statusCode).toBe(
        403,
      );
      // An id of another environment is not found, and neither is one that is no id.
      for (const path of [`production/as2-certificates/${added.id}`, "test/as2-certificates/x"]) {
        expect((await call("GET", path)).statusCode).toBe(404);
        expect((await call("POST", `${path}/promotion`)).statusCode).toBe(404);
        expect((await call("DELETE", path)).statusCode).toBe(404);
      }
    });

    it("says that a certificate is gone when it was removed while it was made current", async () => {
      const { configuration, repository } = await fixture();
      const service = new As2CertificateService({
        configuration,
        repository: {
          list: (environment) => repository.list(environment),
          get: (environment, id) => repository.get(environment, id),
          add: (input) => repository.add(input),
          delete: (environment, id) => repository.delete(environment, id),
          async promote(environment, id) {
            await repository.delete(environment, id);
            return repository.promote(environment, id);
          },
        },
      });
      await service.add("test", { as2Id: "ACME", certificate: partner.certificate });
      const next = await service.add("test", { as2Id: "ACME", certificate: third.certificate });
      await expect(service.promote("test", next.id)).rejects.toMatchObject({ statusCode: 404 });
    });

    it("stores no private key without a sealing key, and takes a partner's certificate", async () => {
      const { call, add } = await setup(null);
      const response = await call("POST", "test/as2-certificates", {
        as2Id: "LIBREDI",
        certificate: ours.certificate,
        privateKey: ours.privateKey,
      });
      expect(response.statusCode).toBe(503);
      expect(response.json().detail).toContain("LIBREDI_SEAL_PUBLIC_KEY");
      await add({ as2Id: "ACME", certificate: partner.certificate });
    });
  });
}

describeAs2Certificates("in memory", async () => {
  const repository = new InMemoryAs2CertificateRepository();
  return {
    configuration: new ConfigurationService(),
    repository,
    sealedKey: async (id) => repository.sealedKey(id),
  };
});

it("has room for so many certificates in an environment, and says so", async () => {
  const repository = new InMemoryAs2CertificateRepository();
  const service = new As2CertificateService({
    configuration: new ConfigurationService(),
    repository,
  });
  const first = await service.add("test", { as2Id: "ACME", certificate: partner.certificate });
  for (let n = 1; n < MAX_AS2_CERTIFICATES; n++) {
    await repository.add({ ...first, as2Id: `PARTNER-${n}`, sealedKey: null });
  }
  const more = { as2Id: "ONE-MORE", certificate: partner.certificate };
  await expect(service.add("test", more)).rejects.toMatchObject({
    statusCode: 409,
    message: expect.stringContaining("the most there can be"),
  });
  await service.add("production", more); // each environment has its own room
});

describe("the as2 endpoints", () => {
  const settings = { url: "https://as2.acme.example/in", as2From: "LIBREDI", as2To: "ACME" };
  const setup = async () => {
    const configuration = new ConfigurationService();
    const acme = await configuration.createPartner("test", { name: "Acme" });
    const create = (over: object = {}, environment = "test", partnerId: string | null = acme.id) =>
      configuration.createEndpoint(environment, {
        partnerId,
        name: "acme-as2",
        kind: "as2",
        settings: { ...settings, ...over },
      });
    return { configuration, create };
  };

  it("have settings the gateway can use", async () => {
    const { create, configuration } = await setup();
    for (const [over, message] of [
      [{ url: undefined }, "settings.url"],
      [{ url: "http://as2.acme.example/" }, "allowHttp"],
      [{ url: "https://user:word@as2.acme.example/" }, "holds credentials"],
      [{ url: "https:as2.acme.example" }, "settings.url"],
      [{ url: "https://@as2.acme.example/" }, "settings.url"],
      [{ url: "https://as2.acme.example/%zz" }, "settings.url"],
      [{ url: "https://as2.acme.example/#in" }, "settings.url"],
      [{ as2From: "$properties.x$" }, "settings.as2From"],
      [{ receiptUrl: "http://receipts.acme.example/" }, "allowHttp"],
      [{ as2To: "LIBREDI" }, "must differ"],
      [{ as2From: 'A"B' }, "settings.as2From"],
      [{ as2From: "A\\B" }, "settings.as2From"],
      [{ as2From: "A%B" }, "settings.as2From"],
      [{ as2From: " A" }, "settings.as2From"],
      [{ as2From: "É" }, "settings.as2From"],
      [{ as2From: "A".repeat(129) }, "settings.as2From"],
      [{ encryption: "3des" }, "settings.encryption"],
      [{ signature: "sha1" }, "settings.signature"],
      [{ receipt: "maybe" }, "settings.receipt"],
      [{ contentType: "application/EDIFACT\r\nX: y" }, "settings.contentType"],
      [{ compression: true }, "settings"],
    ] as const) {
      await expect(create(over), JSON.stringify(over)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining(message),
      });
    }
    await expect(create({}, "test", null)).rejects.toThrow("belongs to a partner");
    const endpoint = await create({
      allowHttp: true,
      url: "http://erp.internal/as2",
      compress: true,
    });
    await expect(
      configuration.updateEndpoint("test", endpoint.id, { name: "ACME over AS2" }),
    ).rejects.toThrow("lower-case letters");
    await expect(
      configuration.updateEndpoint("test", endpoint.id, { settings: { url: "x" } }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("written before their settings were checked can be disabled, also by a form that sends the whole", async () => {
    const repository = new InMemoryConfigurationRepository();
    const configuration = new ConfigurationService({ repository });
    const partner = await configuration.createPartner("test", { name: "Acme" });
    const old = { partnerId: partner.id, name: "ACME AS2", settings: { url: "x" }, enabled: true };
    const at = new Date();
    await repository.saveEndpoint({
      ...{ id: "900", environment: "test", kind: "as2", createdAt: at, updatedAt: at },
      ...old,
    });
    const update = (input: object) => configuration.updateEndpoint("test", "900", input);
    await expect(update(old)).rejects.toMatchObject({ statusCode: 400 });
    expect(await update({ ...old, enabled: false })).toMatchObject({ enabled: false });
    await expect(update({ settings: { url: "y" } })).rejects.toMatchObject({ statusCode: 400 });
    expect(await update({ name: "acme-as2", settings })).toMatchObject({ settings });
  });

  it("do not share the identifier of a partner with another one", async () => {
    const { create, configuration } = await setup();
    const first = await create();
    const beta = await configuration.createPartner("test", { name: "Beta" });
    const taking = configuration.createEndpoint("test", {
      partnerId: beta.id,
      name: "beta-as2",
      kind: "as2",
      settings: { ...settings, as2From: "LIBREDI-2" },
    });
    await expect(taking).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("belongs to one partner"),
    });
    // The partner may have several endpoints, and another environment its own partners.
    await configuration.createEndpoint("test", {
      partnerId: first.partnerId,
      name: "acme-invoices",
      kind: "as2",
      settings: { ...settings, as2From: "LIBREDI-2" },
    });
    const other = await configuration.createPartner("production", { name: "Other" });
    await create({ as2From: "LIBREDI-PROD" }, "production", other.id);
  });

  it("have a pair of identifiers of their own, in every environment", async () => {
    const { create, configuration } = await setup();
    const first = await create();
    const other = await configuration.createPartner("production", { name: "Acme" });
    await expect(create({}, "production", other.id)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.not.stringContaining("test"),
    });
    // The other way round is the same pair: what the one receives, the other would send.
    await expect(
      create({ as2From: "ACME", as2To: "LIBREDI" }, "production", other.id),
    ).rejects.toMatchObject({ statusCode: 409 });
    const second = await create({ as2From: "LIBREDI-PROD" }, "production", other.id);
    await expect(
      configuration.updateEndpoint("production", second.id, { settings }),
    ).rejects.toMatchObject({ statusCode: 409 });
    // One that is disabled takes no message.
    await configuration.updateEndpoint("test", first.id, { enabled: false });
    await configuration.updateEndpoint("production", second.id, { settings });
    await expect(
      configuration.updateEndpoint("test", first.id, { enabled: true }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});
