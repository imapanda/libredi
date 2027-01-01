import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * The dead letters by the thousand: the functions of the migration, and scripts/dead-letters.sh that
 * runs them, on PostgreSQL. In place of `docker compose exec`, the script gets a stand-in for docker
 * that runs the same SQL: what it says and its exit status are those of the real script. Skipped
 * without LIBREDI_TEST_DATABASE_URL (scripts/test-database.sh sets it).
 */

const DELIVER = "connectors_deliver";
const script = fileURLToPath(new URL("../../../scripts/dead-letters.sh", import.meta.url));
/** The id of an alert's delivery: a UUID of version 8 (services/worker, pipeline/alerts.ts). */
const alertId = () => randomUUID().replace(/^(.{14})./, "$18");

describe.skipIf(TEST_DATABASE_URL === "")("dead letters on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Client;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Client(database.url);
    await owner.connect();
  }, 30_000);
  afterAll(async () => {
    await owner?.end();
    await database?.drop();
  });
  beforeEach(async () => {
    await owner.query(
      `TRUNCATE pgmq.q_${DELIVER}, pgmq.q_${DELIVER}_dlq, pgmq.q_messages_dlq, pgmq.q_worker_events_dlq`,
    );
  });

  /** A message of the test environment in a state, by the columns the letters are judged on. */
  const message = async (state: string, replayOf: string | null = null): Promise<string> => {
    const id = randomUUID().replace(/^(.{14})./, "$17");
    const file = id.replaceAll("-", "").repeat(2);
    await owner.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1) ON CONFLICT DO NOTHING",
      [file],
    );
    await owner.query(
      `INSERT INTO api.messages (id, environment_id, direction, state, received_at, file_sha256, replay_of)
        SELECT $1, e.id, 'outbound', $2, now(), decode($3, 'hex'), $4
          FROM api.environments e WHERE e.key = 'test'`,
      [id, state, file, replayOf],
    );
    return id;
  };
  const bury = (
    queue: string,
    messageId: string | undefined,
    given: { group?: string; reason?: string; days?: number } = {},
  ) =>
    owner.query(
      `INSERT INTO pgmq.q_${queue}_dlq (vt, enqueued_at, headers, message)
        VALUES (now(), now() - make_interval(days => $1), $2, $3)`,
      [
        given.days ?? 0,
        given.group === undefined ? null : { "x-pgmq-group": given.group },
        {
          id: "1",
          reason: given.reason ?? "5 attempts, the last failed: 421 too many connections",
          attempts: 5,
          message: { type: "transport.deliver", ...(messageId === undefined ? {} : { messageId }) },
        },
      ],
    );
  const fate = async (queue: string, messageId: string | undefined) =>
    (
      await owner.query<{ fate: string }>("SELECT api.letter_fate($1, $2) AS fate", [
        queue,
        messageId === undefined ? {} : { messageId },
      ])
    ).rows[0]?.fate;
  const left = async (queue = `${DELIVER}_dlq`) =>
    (
      await owner.query<{ id: string | null }>(
        `SELECT coalesce(message->'message'->>'messageId', message->>'messageId') AS id
          FROM pgmq.q_${queue} ORDER BY msg_id`,
      )
    ).rows.map((row) => row.id);

  it("says what may be done with a letter, from what became of its message", async () => {
    const replayed = await message("failed");
    await message("received", replayed);
    expect(await fate(DELIVER, await message("mapped"))).toBe("waits");
    expect(await fate(DELIVER, await message("failed"))).toBe("waits");
    expect(await fate(DELIVER, replayed)).toBe("replayed");
    for (const state of ["delivered", "acknowledged", "duplicate"]) {
      expect(await fate(DELIVER, await message(state)), state).toBe("done");
    }
    expect(await fate(DELIVER, alertId())).toBe("alert");
    // A message past its retention: its file is gone too.
    expect(await fate(DELIVER, randomUUID().replace(/^(.{14})./, "$17"))).toBe("done");
    expect(await fate(DELIVER, undefined)).toBe("unreadable");
    expect(await fate(DELIVER, "not-an-id'; SELECT 1")).toBe("unreadable");
    // A step of the worker starts only from the state it expects: the message is replayed.
    expect(await fate("messages", await message("failed"))).toBe("replay");
  });

  it("never sends again what was delivered or replayed meanwhile", async () => {
    const waits = await message("failed");
    const delivered = await message("delivered");
    const replayed = await message("failed");
    await message("received", replayed);
    const alert = alertId();
    for (const id of [delivered, waits, replayed, alert]) {
      await bury(DELIVER, id, { group: "test/erp" });
    }
    const { rows } = await owner.query("SELECT moved::int FROM api.redrive_letters($1)", [DELIVER]);
    expect(rows).toEqual([{ moved: 2 }]);
    expect(await left()).toEqual([delivered, replayed]);
    expect(await left(DELIVER)).toEqual([waits, alert]);
    const sent = await owner.query(`SELECT DISTINCT headers, read_ct FROM pgmq.q_${DELIVER}`);
    expect(sent.rows).toEqual([{ headers: { "x-pgmq-group": "test/erp" }, read_ct: 0 }]);
  });

  it("removes only what nobody needs, and only once it is old", async () => {
    const waits = await message("failed");
    const delivered = await message("delivered");
    await bury(DELIVER, waits, { days: 400 });
    await bury(DELIVER, delivered, { days: 400 });
    await bury(DELIVER, delivered, { days: 2 });
    await bury(DELIVER, undefined, { days: 400 });
    const failed = await message("failed");
    await bury("messages", failed, { days: 400 });
    const purge = async (queue: string) =>
      (
        await owner.query("SELECT removed::int FROM api.purge_letters($1, interval '90 days')", [
          queue,
        ])
      ).rows[0];
    expect(await purge(DELIVER)).toEqual({ removed: 2 });
    expect(await left()).toEqual([waits, delivered]);
    // The letter keeps the whole error of a message that is still failed.
    expect(await purge("messages")).toEqual({ removed: 0 });
    await message("received", failed);
    expect(await purge("messages")).toEqual({ removed: 1 });
  });

  it.each([
    ["SELECT * FROM api.redrive_letters('messages')", "22023"],
    ["SELECT * FROM api.redrive_letters('nothing')", "42P01"],
    ["SELECT * FROM api.redrive_letters('connectors_deliver', 20000)", "22023"],
    ["SELECT * FROM api.redrive_letters('connectors_deliver', 10, 0, NULL, 0)", "22023"],
    ["SELECT * FROM api.purge_letters('connectors_deliver', interval '1 hour')", "22023"],
    ["SELECT * FROM api.purge_letters('connectors_deliver', NULL)", "22023"],
    ["SELECT * FROM api.dead_letters('messages_dlq')", "42P01"],
  ])("refuses %s", async (statement, code) => {
    await expect(owner.query(statement)).rejects.toMatchObject({ code });
  });

  it("keeps these functions to the operator", async () => {
    const { rows } = await owner.query<{ may: boolean }>(
      `SELECT bool_or(has_function_privilege(role, p.oid, 'EXECUTE')) AS may
        FROM unnest(ARRAY['libredi_api', 'libredi_worker', 'libredi_connectors']) AS role, pg_proc p
        WHERE p.pronamespace = 'api'::regnamespace
          AND p.proname IN ('letter_fate', 'letters_of', 'dead_letters', 'redrive_letters', 'purge_letters')`,
    );
    expect(rows).toEqual([{ may: false }]);
  });

  describe("scripts/dead-letters.sh", () => {
    let folder: string;
    beforeAll(() => {
      folder = mkdtempSync(join(tmpdir(), "libredi-dead-letters-"));
      // `docker compose exec -T postgres psql ...`: the psql of this machine or of its image, with
      // the options and the SQL the script gives.
      const url = new URL(database.url);
      writeFileSync(
        join(folder, "docker"),
        `#!/bin/sh
shift 5
if command -v psql >/dev/null; then
  PGPASSWORD='${url.password}' exec psql --host='${url.hostname}' --port='${url.port}' "$@" --dbname='${database.name}'
fi
container=$(${"`which -a docker | grep -v '" + folder + "' | head -n 1`"} ps --filter "publish=${url.port}" --format '{{.Names}}' | head -n 1)
exec ${"`which -a docker | grep -v '" + folder + "' | head -n 1`"} exec -i "$container" psql "$@" --dbname='${database.name}'
`,
      );
      chmodSync(join(folder, "docker"), 0o755);
    });
    afterAll(() => rmSync(folder, { recursive: true, force: true }));
    const run = (...args: string[]) => {
      const result = spawnSync("sh", [script, ...args], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${folder}:${process.env["PATH"] ?? ""}` },
      });
      return { status: result.status, out: result.stdout, err: result.stderr };
    };

    it("lists, tries, sends at a pace and by batches, then removes", async () => {
      const waits = await message("failed");
      const delivered = await message("delivered");
      await owner.query(
        `INSERT INTO pgmq.q_${DELIVER}_dlq (vt, headers, message)
          SELECT now(), '{"x-pgmq-group": "test/erp"}', jsonb_build_object('reason', 'refused: 12.50',
            'message', jsonb_build_object('messageId', $1::text, 'n', g))
          FROM generate_series(1, 2300) g`,
        [waits],
      );
      await bury(DELIVER, delivered, { group: "test/other", days: 100, reason: "conflict: a.csv" });

      const list = run("list", DELIVER);
      expect(list.err).toBe("");
      expect(list.out).toMatch(/waits\s*\|\s*test\/erp\s*\|\s*refused\s*\|\s*2300/);
      expect(list.out).toMatch(/done\s*\|\s*test\/other\s*\|\s*conflict\s*\|\s*1 /);
      // The text of an error can quote a document: only its kind is shown.
      expect(list.out).not.toMatch(/12\.50|a\.csv/);

      expect(run("send", DELIVER).out).toBe(
        `2300 letters of ${DELIVER} would be sent again. Add --yes to do it.\n`,
      );
      expect((await left()).length).toBe(2301);
      expect(run("send", DELIVER, "--limit", "1", "--yes").out).toBe(
        `1 letters of ${DELIVER} sent again.\n`,
      );
      const sent = run("send", DELIVER, "--group", "test/erp", "--per-minute", "60", "--yes");
      expect(sent).toMatchObject({ status: 0, out: `2299 letters of ${DELIVER} sent again.\n` });
      const pace = await owner.query<{ minutes: number }>(
        `SELECT extract(epoch FROM max(vt) - now())::float8 / 60 AS minutes FROM pgmq.q_${DELIVER}`,
      );
      expect(pace.rows[0]?.minutes).toBeGreaterThan(37); // 2,299 at 60 a minute
      expect(pace.rows[0]?.minutes).toBeLessThan(39);
      expect(await left()).toEqual([delivered]);

      expect(run("purge", DELIVER, "--older-than", "90").out).toContain("Up to 1 letters");
      expect(run("purge", DELIVER, "--older-than", "90", "--yes").out).toBe(
        `1 letters of ${DELIVER} removed.\n`,
      );
      expect(await left()).toEqual([]);
    }, 60_000);

    it.each([
      [["send", "messages", "--yes"], 1],
      [["list", "nothing"], 1],
      [["list"], 2],
      [["drop", DELIVER], 2],
      [["list", `${DELIVER}_dlq`], 2],
      [["list", "a; SELECT 1"], 2],
      [["purge", DELIVER], 2],
      [["purge", DELIVER, "--older-than", "0"], 2],
      [["send", DELIVER, "--limit", "ten"], 2],
      [["send", DELIVER, "--older-than", "3"], 2],
      [["send", DELIVER, "--limit"], 2],
    ])("refuses %j with the status %i, and changes nothing", async (args, status) => {
      await bury(DELIVER, await message("failed"));
      const result = run(...(args as string[]));
      expect(result.status).toBe(status);
      expect(result.err).not.toBe("");
      expect((await left()).length).toBe(1);
    });
  });
});
