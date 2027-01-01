import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuidv7 } from "../messages/uuid.ts";
import { PgMessageFigures } from "./postgres.ts";

/*
 * The figures of the gauges of metrics.ts (#453), counted as libredi_api, the role of the api
 * service, so that a missing grant fails here. Skipped without LIBREDI_TEST_DATABASE_URL
 * (scripts/test-database.sh sets it).
 */

describe.skipIf(TEST_DATABASE_URL === "")("PgMessageFigures", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let api: pg.Pool;
  let made = 0;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    api = new pg.Pool({ connectionString: database.url, max: 2, options: "-c role=libredi_api" });
    await owner.query(
      "INSERT INTO api.environments (key, name) VALUES ('test', 'Test'), ('production', 'Production')",
    );
  });
  afterAll(async () => {
    await api?.end();
    await owner?.end();
    await database?.drop();
  });

  /** A message of the environment, test by default, moved through `states` from `received`. */
  async function message(
    direction: "inbound" | "outbound",
    states: string[],
    environment = "test",
  ): Promise<string> {
    const id = uuidv7(Date.now());
    const sha = Buffer.alloc(32, ++made);
    await owner.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1) ON CONFLICT DO NOTHING",
      [sha],
    );
    await owner.query(
      `INSERT INTO api.messages (id, environment_id, direction, file_sha256)
        SELECT $1, id, $2, $3 FROM api.environments WHERE key = $4`,
      [id, direction, sha, environment],
    );
    let from = "received";
    for (const to of states) {
      await owner.query(
        "SELECT api.record_transition($1, $2, $3, 'worker', NULL, NULL, NULL, $4)",
        [id, from, to, to === "failed" ? { code: "X" } : null],
      );
      from = to;
    }
    return id;
  }

  const interchange = (id: string, reference: string) =>
    owner.query(
      `INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id,
          recipient_id, control_reference)
        SELECT id, 1, environment_id, direction, 'SENDER', 'RECIPIENT', $2 FROM api.messages
        WHERE id = $1`,
      [id, reference],
    );

  it("counts the messages of every environment in every state, and those that wait for a CONTRL", async () => {
    const empty = await new PgMessageFigures(api).read();
    // Every environment and state, at zero: a gauge that empties says so.
    expect(empty.states).toHaveLength(2 * 8);
    expect(empty.states.every((figure) => figure.count === 0)).toBe(true);
    expect(empty.acknowledgements).toEqual(
      expect.arrayContaining([
        { environment: "test", awaited: 0, oldestSeconds: 0 },
        { environment: "production", awaited: 0, oldestSeconds: 0 },
      ]),
    );
    expect(empty.inProgress.every((figure) => figure.oldestSeconds === 0)).toBe(true);

    await message("inbound", []);
    const replayed = await message("inbound", ["parsed", "failed"]);
    await message("inbound", ["parsed", "validated", "mapped", "failed"]);
    // Delivered to the ERP: no CONTRL is awaited for a message without an interchange.
    await message("inbound", ["parsed", "validated", "mapped", "delivered"]);
    const sent = await message("outbound", ["parsed", "validated", "mapped", "delivered"]);
    await interchange(sent, "1001");
    // Acknowledged: waits for nothing.
    const acknowledged = await message("outbound", [
      "parsed",
      "validated",
      "mapped",
      "delivered",
      "acknowledged",
    ]);
    await interchange(acknowledged, "1002");

    const figures = await new PgMessageFigures(api).read();
    const count = (environment: string, state: string) =>
      figures.states.find((f) => f.environment === environment && f.state === state)?.count;
    expect(count("test", "received")).toBe(1);
    expect(count("test", "failed")).toBe(2);
    expect(count("test", "delivered")).toBe(2);
    expect(count("test", "acknowledged")).toBe(1);
    expect(count("production", "failed")).toBe(0);
    // Two failed, neither replayed: both wait for a person.
    expect(figures.failedUnhandled.find((f) => f.environment === "test")?.count).toBe(2);
    // One replayed: its replay carries it on, it no longer waits.
    const replay = uuidv7(Date.now());
    await owner.query(
      `INSERT INTO api.messages (id, environment_id, direction, file_sha256, state, replay_of)
        SELECT $1, environment_id, direction, file_sha256, 'received', id FROM api.messages WHERE id = $2`,
      [replay, replayed],
    );
    const after = await new PgMessageFigures(api).read();
    expect(after.failedUnhandled.find((f) => f.environment === "test")?.count).toBe(1);
    // The replay fails in turn: it waits for a person, its original still does not.
    let from = "received";
    for (const to of ["parsed", "failed"]) {
      await owner.query(
        "SELECT api.record_transition($1, $2, $3, 'worker', NULL, NULL, NULL, $4)",
        [replay, from, to, to === "failed" ? { code: "X" } : null],
      );
      from = to;
    }
    const chain = await new PgMessageFigures(api).read();
    expect(chain.failedUnhandled.find((f) => f.environment === "test")?.count).toBe(2);

    // The message still `received`, a moment ago.
    const stuck = figures.inProgress.find((f) => f.environment === "test");
    expect(stuck?.oldestSeconds).toBeGreaterThanOrEqual(0);
    expect(stuck?.oldestSeconds).toBeLessThan(120);
    expect(figures.inProgress.find((f) => f.environment === "production")).toEqual({
      environment: "production",
      oldestSeconds: 0,
    });

    const test = figures.acknowledgements.find((f) => f.environment === "test");
    expect(test?.awaited).toBe(1);
    // Delivered a moment ago.
    expect(test?.oldestSeconds).toBeGreaterThanOrEqual(0);
    expect(test?.oldestSeconds).toBeLessThan(120);
    expect(figures.acknowledgements.find((f) => f.environment === "production")).toEqual({
      environment: "production",
      awaited: 0,
      oldestSeconds: 0,
    });
  });

  it("ages a message from its last transition, not from its receipt, and awaits only what was sent", async () => {
    await owner.query("INSERT INTO api.environments (key, name) VALUES ('staging', 'Staging')");
    const ago = (id: string, received: string, moved: string) =>
      Promise.all([
        owner.query(`UPDATE api.messages SET received_at = now() - $2::interval WHERE id = $1`, [
          id,
          received,
        ]),
        owner.query(`UPDATE api.transitions SET at = now() - $2::interval WHERE message_id = $1`, [
          id,
          moved,
        ]),
      ]);
    // Received three hours ago, parsed ten minutes ago: in its step for ten minutes.
    const parsed = await message("inbound", ["parsed"], "staging");
    await ago(parsed, "3 hours", "10 minutes");
    // Received five hours ago, delivered two hours ago: its CONTRL awaited for two hours.
    const sent = await message(
      "outbound",
      ["parsed", "validated", "mapped", "delivered"],
      "staging",
    );
    await interchange(sent, "2001");
    await ago(sent, "5 hours", "2 hours");
    // Older, but awaits nothing: an outbound message without an interchange, and an inbound one.
    const file = await message(
      "outbound",
      ["parsed", "validated", "mapped", "delivered"],
      "staging",
    );
    await ago(file, "9 hours", "8 hours");
    const received = await message(
      "inbound",
      ["parsed", "validated", "mapped", "delivered"],
      "staging",
    );
    await interchange(received, "2002");
    await ago(received, "9 hours", "8 hours");

    const figures = await new PgMessageFigures(api).read();
    const stuck = figures.inProgress.find((f) => f.environment === "staging")?.oldestSeconds ?? 0;
    expect(stuck).toBeGreaterThanOrEqual(600);
    expect(stuck).toBeLessThan(700);
    const awaited = figures.acknowledgements.find((f) => f.environment === "staging");
    expect(awaited?.awaited).toBe(1);
    expect(awaited?.oldestSeconds).toBeGreaterThanOrEqual(7200);
    expect(awaited?.oldestSeconds).toBeLessThan(7300);
    expect(
      figures.states.find((f) => f.environment === "staging" && f.state === "delivered")?.count,
    ).toBe(3);
  });
});
