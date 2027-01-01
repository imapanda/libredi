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
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'libredi_test_room') THEN
        CREATE ROLE libredi_test_room LOGIN PASSWORD 'test-only-password';
      END IF;
    END $$`);
    const url = new URL(database.url);
    url.username = "libredi_test_room";
    url.password = "test-only-password";
    const service = await connect(url.toString());
    const before = await connectionRoom(service);
    expect(before.usable).toBe(
      Number((await owner.query("SHOW max_connections")).rows[0].max_connections) - 3,
    );
    // Its own session, and at least the owner's. Other tests may use the server meanwhile, each
    // with a few sessions: twenty more are seen all the same.
    expect(before.used - before.others).toBe(1);
    expect(before.others).toBeGreaterThanOrEqual(1);
    await Promise.all(Array.from({ length: 20 }, () => connect(database.url)));
    const after = await connectionRoom(service);
    expect(after.others).toBeGreaterThanOrEqual(21);
    expect(after.used - after.others).toBe(1);
  });
});
