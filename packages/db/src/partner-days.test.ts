import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * What a partner sent today, kept by a trigger as its messages are recorded (#853). Fictitious data
 * only.
 */

describe.skipIf(TEST_DATABASE_URL === "")("the day of a partner", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  let environment: number;
  let files = 0;

  beforeAll(async () => {
    database = await freshDatabase();
    pool = new pg.Pool({ connectionString: database.url, max: 8 });
    await migrate({ connection: database.url });
    environment = (
      await pool.query(
        "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id",
      )
    ).rows[0].id;
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  const partner = async (name: string): Promise<string> =>
    (
      await pool.query(
        "INSERT INTO api.partners (environment_id, name) VALUES ($1, $2) RETURNING id",
        [environment, name],
      )
    ).rows[0].id;
  /** A file of 10 bytes that the partner sent, recorded at `at` (SQL); gives the message. */
  const send = async (
    partnerId: string | null,
    at = "clock_timestamp()",
    columns: { direction?: string; duplicate_of?: string; replay_of?: string } = {},
  ): Promise<string> => {
    const original = columns.duplicate_of ?? columns.replay_of;
    const sha256 =
      original === undefined
        ? (
            await pool.query(
              "INSERT INTO api.archive_objects (sha256, size) VALUES (sha256($1), 10) RETURNING sha256",
              [Buffer.from(`file ${files++}`)],
            )
          ).rows[0].sha256
        : (await pool.query("SELECT file_sha256 FROM api.messages WHERE id = $1", [original]))
            .rows[0].file_sha256;
    const { rows } = await pool.query(
      `INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256, state, duplicate_of, replay_of, recorded_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, ${at}) RETURNING id`,
      [
        environment,
        columns.direction ?? "inbound",
        partnerId,
        sha256,
        columns.duplicate_of ? "duplicate" : "received",
        columns.duplicate_of,
        columns.replay_of,
      ],
    );
    return rows[0].id;
  };
  const day = async (partnerId: string) => {
    const { rows } = await pool.query(
      `SELECT day = (now() AT TIME ZONE 'UTC')::date AS today, files::int, bytes::int
        FROM api.partner_days WHERE partner_id = $1`,
      [partnerId],
    );
    return rows[0];
  };
  const midnight = "date_trunc('day', now(), 'UTC')";

  it("counts the files of a partner, and the bytes of the originals, whoever records them", async () => {
    const sender = await partner("Counted Retail");
    const first = await send(sender);
    await send(sender, "clock_timestamp()", { duplicate_of: first });
    await send(sender, "clock_timestamp()", { replay_of: first });
    await send(sender, "clock_timestamp()", { direction: "outbound" });
    await send(sender, "NULL"); // as a message of before 0027
    expect(await day(sender)).toEqual({ today: true, files: 2, bytes: 10 });
    // The worker finds later that it is an interchange sent again: its bytes were archived.
    const again = await send(sender);
    await pool.query(
      "UPDATE api.messages SET state = 'duplicate', duplicate_of = $2 WHERE id = $1",
      [again, first],
    );
    expect(await day(sender)).toEqual({ today: true, files: 3, bytes: 20 });
    // Retention removes the messages, not what was sent.
    await pool.query(
      "DELETE FROM api.messages WHERE partner_id = $1 AND duplicate_of IS NOT NULL",
      [sender],
    );
    expect(await day(sender)).toEqual({ today: true, files: 3, bytes: 20 });
  });

  it("starts again each day, and keeps to the last one", async () => {
    const sender = await partner("Daily Retail");
    await send(sender, `${midnight} - interval '2 days'`);
    await send(sender, `${midnight} - interval '1 second'`);
    await send(sender, `${midnight} - interval '2 seconds'`);
    expect(await day(sender)).toEqual({ today: false, files: 2, bytes: 20 });
    await send(sender, midnight);
    expect(await day(sender)).toEqual({ today: true, files: 1, bytes: 10 });
    await send(sender, `${midnight} - interval '1 second'`);
    expect(await day(sender)).toEqual({ today: true, files: 1, bytes: 10 });
  });

  it("goes on after a message of a day to come", async () => {
    const sender = await partner("Early Retail");
    await send(sender, `${midnight} + interval '3 days'`);
    expect(await day(sender)).toMatchObject({ today: false });
    await send(sender);
    await send(sender);
    expect(await day(sender)).toEqual({ today: true, files: 2, bytes: 20 });
  });

  it("counts each file once when many are recorded together, and none that is undone", async () => {
    const sender = await partner("Hurried Retail");
    await Promise.all(Array.from({ length: 40 }, () => send(sender)));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO api.messages (environment_id, direction, partner_id) VALUES ($1, 'inbound', $2)",
        [environment, sender],
      );
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await day(sender)).toEqual({ today: true, files: 40, bytes: 400 });
  });

  it("is a row that is updated in its page, and its key not written again", async () => {
    const sender = await partner("Steady Retail");
    await send(sender);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO api.messages (environment_id, direction, partner_id) SELECT $1, 'inbound', $2 FROM generate_series(1, 50)",
        [environment, sender],
      );
      const { rows } = await client.query(
        `SELECT n_tup_upd::int AS updated, n_tup_hot_upd::int AS "inPage"
          FROM pg_stat_xact_user_tables WHERE relid = 'api.partner_days'::regclass`,
      );
      // With what this connection did before, when it is not told to the statistics yet.
      expect(rows[0].updated).toBeGreaterThanOrEqual(50);
      expect(rows[0].inPage).toBe(rows[0].updated);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await day(sender)).toEqual({ today: true, files: 51, bytes: 10 });
  });
});
