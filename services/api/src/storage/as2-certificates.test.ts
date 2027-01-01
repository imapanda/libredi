import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeAs2Certificates } from "../configuration/as2.test.ts";
import { As2CertificateService } from "../configuration/as2.ts";
import { ConfigurationService } from "../configuration/service.ts";
import { testCertificate } from "../configuration/test-certificate.ts";
import { PgAs2CertificateRepository } from "./as2-certificates.ts";
import { PgConfigurationRepository } from "./configuration.ts";

/*
 * The certificates of the AS2 gateway (#169) on PostgreSQL, as libredi_api: the same behaviour as in
 * memory, and what only a database can show. Skipped without LIBREDI_TEST_DATABASE_URL.
 */

describe.skipIf(TEST_DATABASE_URL === "")("the AS2 certificates on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let api: pg.Pool;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    api = new pg.Pool({ connectionString: database.url, max: 8, options: "-c role=libredi_api" });
    await owner.query(
      "INSERT INTO api.environments (key, name, is_production) VALUES ('test', 'Test', false), ('production', 'Production', true)",
    );
  });
  afterAll(async () => {
    await api?.end();
    await owner?.end();
    await database?.drop();
  });

  const fixture = async () => {
    await owner.query("TRUNCATE api.as2_certificates, api.endpoints, api.partners CASCADE");
    return {
      configuration: new ConfigurationService({ repository: new PgConfigurationRepository(api) }),
      repository: new PgAs2CertificateRepository(api),
      // As the owner: the api's role may not.
      sealedKey: async (id: string) =>
        (
          await owner.query<{ sealed_key: string | null }>(
            "SELECT sealed_key FROM api.as2_certificates WHERE id = $1",
            [id],
          )
        ).rows[0]?.sealed_key,
    };
  };
  describeAs2Certificates("on PostgreSQL", fixture);

  it("does not let the api read a sealed key, nor write but through its functions", async () => {
    const state = async (sql: string) => {
      try {
        await api.query(sql);
        return null;
      } catch (error) {
        return (error as { code?: string }).code ?? "no code";
      }
    };
    expect(await state("SELECT sealed_key FROM api.as2_certificates")).toBe("42501");
    expect(await state("SELECT * FROM api.as2_certificates")).toBe("42501");
    expect(await state("UPDATE api.as2_certificates SET state = 'current'")).toBe("42501");
    expect(await state("SELECT * FROM connectors.as2_certificates()")).toBe("42501");
    expect(await state("SELECT connectors.as2_revision()")).toBe("42501");
  });

  it("keeps one current certificate when requests come at the same moment", async () => {
    const { configuration, repository } = await fixture();
    const service = new As2CertificateService({ configuration, repository });
    const added = await Promise.allSettled(
      Array.from({ length: 4 }, (_, serial) =>
        service.add("test", {
          as2Id: "ACME",
          certificate: testCertificate({ serial: serial + 1 }).certificate,
        }),
      ),
    );
    expect(added.filter((one) => one.status === "fulfilled")).toHaveLength(2);
    const states = async () => (await service.list("test")).map((c) => c.state).sort();
    expect(await states()).toEqual(["current", "next"]);
    const [a, b] = await service.list("test");
    await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => service.promote("test", (i % 2 === 0 ? a : b)?.id ?? "")),
    );
    expect(await states()).toEqual(["current", "previous"]);
  });

  it("refuses a pair of identifiers that two requests take at the same moment", async () => {
    const { configuration } = await fixture();
    const partner = await configuration.createPartner("test", { name: "Acme" });
    const create = (name: string) =>
      configuration.createEndpoint("test", {
        partnerId: partner.id,
        name,
        kind: "as2",
        settings: { url: "https://as2.acme.example/", as2From: "LIBREDI", as2To: "ACME" },
      });
    const results = await Promise.allSettled(["a", "b", "c", "d"].map(create));
    const refused = results.filter((one) => one.status === "rejected");
    expect(refused).toHaveLength(3);
    for (const one of refused) expect(one.reason).toMatchObject({ statusCode: 409 });
  });
});
