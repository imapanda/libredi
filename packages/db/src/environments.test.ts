import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_ENVIRONMENTS, ensureEnvironments } from "./environments.ts";
import { migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase, withClient } from "./testing.ts";

describe("the default environments", () => {
  it("are those the api knows: test, and production marked as production", () => {
    expect(DEFAULT_ENVIRONMENTS).toEqual([
      { key: "test", name: "Test", isProduction: false },
      { key: "production", name: "Production", isProduction: true },
    ]);
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("ensureEnvironments (#419)", () => {
  let database: TestDatabase | undefined;

  afterEach(async () => {
    await database?.drop();
    database = undefined;
  });

  const rows = (url: string) =>
    withClient(url, async (client) => {
      const { rows } = await client.query(
        "SELECT key, name, is_production FROM api.environments ORDER BY id",
      );
      return rows;
    });

  it("creates test and production on a migrated database, once, whatever the number of starts", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    expect(await ensureEnvironments(database.url)).toEqual({
      created: ["test", "production"],
      markedProduction: [],
    });
    expect(await ensureEnvironments(database.url)).toEqual({ created: [], markedProduction: [] });
    expect(await rows(database.url)).toEqual([
      { key: "test", name: "Test", is_production: false },
      { key: "production", name: "Production", is_production: true },
    ]);
    // A run that creates nothing takes no value of the identity, a smallint: the next row is 3.
    const next = await withClient(database.url, async (client) => {
      const { rows } = await client.query(
        "INSERT INTO api.environments (key, name) VALUES ('other', 'Other') RETURNING id",
      );
      return rows[0]?.id;
    });
    expect(next).toBe(3);
  });

  it("keeps the name an operator gave an environment", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    await withClient(database.url, (client) =>
      client.query("INSERT INTO api.environments (key, name) VALUES ('test', 'Acceptance')"),
    );
    expect(await ensureEnvironments(database.url)).toEqual({
      created: ["production"],
      markedProduction: [],
    });
    expect(await rows(database.url)).toEqual([
      { key: "test", name: "Acceptance", is_production: false },
      { key: "production", name: "Production", is_production: true },
    ]);
  });

  it("marks production as production when an older setup left the flag off, never the reverse", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    // Both flags wrong: production off (the column's default), test on.
    await withClient(database.url, (client) =>
      client.query(
        "INSERT INTO api.environments (key, name, is_production) VALUES ('production', 'Live', false), ('test', 'Test', true)",
      ),
    );
    expect(await ensureEnvironments(database.url)).toEqual({
      created: [],
      markedProduction: ["production"],
    });
    expect(await rows(database.url)).toEqual([
      { key: "production", name: "Live", is_production: true },
      // A test environment flagged as production keeps the stricter rules: nothing is taken off.
      { key: "test", name: "Test", is_production: true },
    ]);
  });
});
