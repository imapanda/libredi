import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectionRoom } from "./room.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

describe.skipIf(TEST_DATABASE_URL === "")("the connections PostgreSQL has left", () => {
  let database: TestDatabase;
  const clients: pg.Client[] = [];
  const connect = async (url: string) => {
    const client = new pg.Client(url);
    await client.connect();
    clients.push(client);
    return client;
  };
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await Promise.all(clients.map((client) => client.end()));
    await database?.drop();
  });

  it("are counted by a service for every login, not for its own only", async () => {
    const owner = await connect(database.url);
    // Roles belong to the server: another run may have left it, or create it now.
    await owner.query(`DO $$ BEGIN
      CREATE ROLE libredi_test_room LOGIN PASSWORD 'test-only-password';
    EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
    END $$`);
    const url = new URL(database.url);
    url.username = "libredi_test_room";
    url.password = "test-only-password";
    const service = await connect(url.toString());
    const before = await connectionRoom(service);
    const setting = async (name: string) =>
      Number((await owner.query("SELECT current_setting($1) AS value", [name])).rows[0].value);
    expect(before.usable).toBe(
      (await setting("max_connections")) -
        (await setting("superuser_reserved_connections")) -
        (await setting("reserved_connections")),
    );
    // Its own session, and at least the owner's. Other tests may use the server meanwhile, each
    // with a few sessions: ten more are seen all the same.
    expect(before.used - before.others).toBe(1);
    expect(before.others).toBeGreaterThanOrEqual(1);
    await Promise.all(Array.from({ length: 10 }, () => connect(database.url)));
    const after = await connectionRoom(service);
    expect(after.others).toBeGreaterThanOrEqual(11);
    expect(after.used - after.others).toBe(1);
  });
});
