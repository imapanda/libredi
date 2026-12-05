import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe } from "vitest";
import { describeConfigurationService } from "../configuration/configuration.test.ts";
import { ConfigurationService } from "../configuration/service.ts";
import { PgConfigurationRepository } from "./configuration.ts";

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
