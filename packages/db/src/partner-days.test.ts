import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * What a partner sent today, kept by a trigger as its messages are recorded (#853), and what the
 * migration counts of the day it is applied on. Fictitious data only.
 */

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));

describe.skipIf(TEST_DATABASE_URL === "")("the day of a partner", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  let folder: string;
  let environment: number;
  let files = 0;

  beforeAll(async () => {
    database = await freshDatabase();
    pool = new pg.Pool({ connectionString: database.url, max: 8 });
    folder = await mkdtemp(join(tmpdir(), "libredi-partner-days-"));
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
    if (folder) await rm(folder, { recursive: true, force: true });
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

  it("has, once the migration is applied, what each partner sent on that day before it", async () => {
    const all = await readdir(MIGRATIONS);
    const [own] = all.filter((name) => name.endsWith("_partner_days.sql"));
    for (const name of all.filter((other) => other < (own as string))) {
      await copyFile(join(MIGRATIONS, name), join(folder, name));
    }
    await migrate({ connection: database.url, directory: folder });
    environment = (
      await pool.query(
        "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id",
      )
    ).rows[0].id;
    const busy = await partner("Busy Retail");
    const first = await send(busy, midnight);
    await send(busy);
    await send(busy, "now()", { duplicate_of: first });
    // Not of the day, nor the partner's doing, nor its files.
    await send(busy, `${midnight} - interval '1 second'`);
    await send(busy, "now()", { replay_of: first });
    await send(busy, "now()", { direction: "outbound" });
    await send(null);
    const quiet = await partner("Quiet Retail");
    await send(quiet, `${midnight} - interval '1 second'`);

    await migrate({ connection: database.url });
    expect(await day(busy)).toEqual({ today: true, files: 3, bytes: 20 });
    expect(await day(quiet)).toBeUndefined();
    // And goes on from there.
    await send(busy);
    await send(quiet);
    expect(await day(busy)).toEqual({ today: true, files: 4, bytes: 30 });
    expect(await day(quiet)).toEqual({ today: true, files: 1, bytes: 10 });
  });

  it("counts the files of a partner, and the bytes of the originals, whoever records them", async () => {
    const sender = await partner("Counted Retail");
    const first = await send(sender);
    await send(sender, "clock_timestamp()", { duplicate_of: first });
    await send(sender, "clock_timestamp()", { replay_of: first });
    await send(sender, "clock_timestamp()", { direction: "outbound" });
    await send(sender, "NULL"); // as a message of before 0027
    expect(await day(sender)).toEqual({ today: true, files: 2, bytes: 10 });
    // Retention removes the messages, not what was sent.
    await pool.query("DELETE FROM api.messages WHERE partner_id = $1", [sender]);
    expect(await day(sender)).toEqual({ today: true, files: 2, bytes: 10 });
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

  it("is a row that is updated in place: its key is not written again for each file", async () => {
    const sender = await partner("Steady Retail");
    for (let i = 0; i < 50; i++) await send(sender);
    await pool.query("SELECT pg_stat_force_next_flush()");
    const { rows } = await pool.query(
      `SELECT (pg_relation_size('api.partner_days_pkey') / 8192)::int AS pages,
        (SELECT count(*)::int FROM api.partner_days) AS partners`,
    );
    expect(rows[0].pages).toBeLessThanOrEqual(2);
  });
});
