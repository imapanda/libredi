import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeEndpointSecrets } from "../configuration/secrets.test.ts";
import { ConfigurationService } from "../configuration/service.ts";
import { PgConfigurationRepository } from "./configuration.ts";
import { PgEndpointSecretRepository } from "./endpoint-secrets.ts";

/*
 * The secrets of the endpoints (#397) on PostgreSQL, as libredi_api: the same behaviour as in
 * memory, and the api's role cannot read a sealed value back. Skipped without
 * LIBREDI_TEST_DATABASE_URL.
 */

describe.skipIf(TEST_DATABASE_URL === "")("the secrets of the endpoints on PostgreSQL", () => {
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

  describeEndpointSecrets("on PostgreSQL", async () => {
    await owner.query("TRUNCATE api.endpoint_secrets, api.endpoints CASCADE");
    return {
      configuration: new ConfigurationService({ repository: new PgConfigurationRepository(api) }),
      repository: new PgEndpointSecretRepository(api),
      // As the owner: the api's role may not.
      sealedValue: async (endpointId, field) =>
        (
          await owner.query<{ sealed: string }>(
            "SELECT sealed FROM api.endpoint_secrets WHERE endpoint_id = $1 AND field = $2",
            [endpointId, field],
          )
        ).rows[0]?.sealed,
    };
  });

  it("does not let the api read a sealed value, nor write one but through its function", async () => {
    const state = async (sql: string) => {
      try {
        await api.query(sql);
        return null;
      } catch (error) {
        return (error as { code?: string }).code ?? "no code";
      }
    };
    expect(await state("SELECT sealed FROM api.endpoint_secrets")).toBe("42501");
    expect(await state("SELECT * FROM api.endpoint_secrets")).toBe("42501");
    expect(await state("SELECT field, key_id, updated_at FROM api.endpoint_secrets")).toBeNull();
    expect(await state("UPDATE api.endpoint_secrets SET field = 'x'")).toBe("42501");
    expect(await state("SELECT connectors.endpoint_secret(1, 'password')")).toBe("42501");
  });
});
