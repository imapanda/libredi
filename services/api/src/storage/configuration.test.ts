import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeConfigurationService } from "../configuration/configuration.test.ts";
import { ConfigurationService } from "../configuration/service.ts";
import { EnvironmentMissing, PgConfigurationRepository } from "./configuration.ts";

/*
 * The same behaviour of the configuration (#288) on PostgreSQL, as libredi_api, with each test on
 * empty configuration tables. Skipped without LIBREDI_TEST_DATABASE_URL.
 */

describe.skipIf(TEST_DATABASE_URL === "")("the configuration on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let api: pg.Pool;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    api = new pg.Pool({ connectionString: database.url, max: 4, options: "-c role=libredi_api" });
    await owner.query(
      "INSERT INTO api.environments (key, name, is_production) VALUES ('test', 'Test', false), ('production', 'Production', true)",
    );
  });
  afterAll(async () => {
    await api?.end();
    await owner?.end();
    await database?.drop();
  });

  describeConfigurationService("on PostgreSQL", async () => {
    await owner.query(
      "TRUNCATE api.flow_mappings, api.flows, api.mapping_versions, api.mappings, api.partner_identifiers, api.endpoints, api.partners CASCADE",
    );
    return new ConfigurationService({ repository: new PgConfigurationRepository(api) });
  });
});

describe.skipIf(TEST_DATABASE_URL === "")(
  "the configuration on a database without its environments (#419)",
  () => {
    let database: TestDatabase;
    let api: pg.Pool;

    beforeAll(async () => {
      database = await freshDatabase();
      await migrate({ connection: database.url });
      api = new pg.Pool({ connectionString: database.url, max: 2, options: "-c role=libredi_api" });
    });
    afterAll(async () => {
      await api?.end();
      await database?.drop();
    });

    it("refuses partners, endpoints and flows with 503 rather than answer for nothing stored", async () => {
      const service = new ConfigurationService({ repository: new PgConfigurationRepository(api) });
      const partner = service.createPartner("production", { name: "Sample Retail" });
      await expect(partner).rejects.toBeInstanceOf(EnvironmentMissing);
      await expect(partner).rejects.toMatchObject({
        statusCode: 503,
        message: expect.stringMatching(/no environment "production": nothing was stored/),
      });
      await expect(
        service.createEndpoint("test", { name: "erp-despatch", kind: "local-folder" }),
      ).rejects.toBeInstanceOf(EnvironmentMissing);
      expect(await service.listPartners("production")).toEqual([]);
      expect(await service.listEndpoints("test")).toEqual([]);
    });
  },
);
