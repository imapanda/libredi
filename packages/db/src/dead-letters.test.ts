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
 * that runs the psql of this machine: what it says and its exit status are those of the real script.
 * Skipped without LIBREDI_TEST_DATABASE_URL (scripts/test-database.sh sets it).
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
    await owner.query("INSERT INTO api.environments (key, name) VALUES ('test', 'Test')");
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

  /**
   * A message of the test environment in a state, by the columns the letters are judged on. Its
   * history is not written: the triggers, which refuse a message that is not new, are off for it.
   */
  const message = async (state: string, replayOf: string | null = null): Promise<string> => {
    const { rows } = await owner.query<{ id: string }>("SELECT uuidv7() AS id");
    const id = rows[0]?.id as string;
    await owner.query("BEGIN");
    await owner.query("SET LOCAL session_replication_role = replica");
    await owner.query(
      `INSERT INTO api.messages (id, environment_id, direction, state, duplicate_of, replay_of, replay,
          error)
        SELECT $1, e.id, 'outbound', $2, $3, $4::uuid, $4::uuid IS NOT NULL, $5
          FROM api.environments e WHERE e.key = 'test'`,
      [
        id,
        state,
        state === "duplicate" ? randomUUID() : null,
        replayOf,
        state === "failed" ? { code: "UNREACHABLE", message: "refused" } : null,
      ],
    );
    await owner.query("COMMIT");
    return id;
  };
  const bury = (
    queue: string,
    messageId: string | undefined,
    given: { group?: string; reason?: string; days?: number; payload?: object } = {},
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
          message: {
            type: "transport.deliver",
            ...(messageId === undefined ? {} : { messageId }),
            ...(given.payload === undefined ? {} : { payload: given.payload }),
          },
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
    // Failed because the partner refused it, or failed once it was delivered: the partner has the
    // file, and would get it twice.
    const refused = await message("failed");
    await owner.query("UPDATE api.messages SET error = $2 WHERE id = $1", [
      refused,
      { code: "CONTRL_REJECTED", message: "refused" },
    ]);
    expect(await fate(DELIVER, refused)).toBe("done");
    const delivered = await message("failed");
    await owner.query("BEGIN");
    await owner.query("SET LOCAL session_replication_role = replica");
    await owner.query(
      "INSERT INTO api.transitions (message_id, from_state, to_state, component) VALUES ($1, 'mapped', 'delivered', 'test')",
      [delivered],
    );
    await owner.query("COMMIT");
    expect(await fate(DELIVER, delivered)).toBe("done");
    // A mail whose server did not answer: whoever it is for may have it.
    const unconfirmed = await message("failed");
    await owner.query("UPDATE api.messages SET error = $2 WHERE id = $1", [
      unconfirmed,
      { code: "UNCONFIRMED", message: "it may have been sent" },
    ]);
    expect(await fate(DELIVER, unconfirmed)).toBe("unsure");
    // Only the delivery is in doubt: a step of the worker for it is replayed, as for any other.
    expect(await fate("messages", unconfirmed)).toBe("replay");
    expect(await fate(DELIVER, alertId())).toBe("alert");
    // A message past its retention: its file is gone too.
    expect(await fate(DELIVER, randomUUID().replace(/^(.{14})./, "$17"))).toBe("done");
    expect(await fate(DELIVER, undefined)).toBe("unreadable");
    expect(await fate(DELIVER, "not-an-id'; SELECT 1")).toBe("unreadable");
    // A step of the worker starts only from the state it expects: the message is replayed.
    expect(await fate("messages", await message("failed"))).toBe("replay");
    // The worker could not fail the message: it is where the step starts, and replaying it is refused.
    expect(await fate("messages", await message("parsed"))).toBe("waits");
    // A job of a schedule is about no message, and the next one does its work.
    expect(await fate("worker_retention", undefined)).toBe("scheduled");
  });

  it.each([
    ["PermanentError: price 12.50 for 5412345000013", "PermanentError"],
    ["5 attempts, the last failed: dropfolder: a file already exists: orders.csv", "dropfolder"],
    ["poison: read 11 times without finishing", "poison"],
    // What the connectors write can begin with anything a server or a file says.
    ["3 attempts, the last failed: open /data/in/ACME/ORDERS_123.edi: no such file", "other"],
    ["ORDERS_123.edi: refused", "other"],
    ["a sentence with no colon at all, 12.50", "other"],
    ["\u001b]0;title\u0007: x", "other"],
    ["", "other"],
  ])("shows of the reason %j the kind only", async (reason, cause) => {
    const { rows } = await owner.query("SELECT api.letter_cause($1) AS cause", [reason]);
    expect(rows).toEqual([{ cause }]);
  });

  it("does not take the letters that fail again while it sends", async () => {
    const waits = await message("failed");
    await bury(DELIVER, waits);
    await bury(DELIVER, waits);
    const { rows: last } = await owner.query("SELECT api.last_letter($1) AS id", [DELIVER]);
    await bury(DELIVER, waits); // sent, and failed again already
    const { rows } = await owner.query(
      "SELECT moved::int FROM api.redrive_letters($1, 10, p_up_to => $2)",
      [DELIVER, last[0].id],
    );
    expect(rows).toEqual([{ moved: 2 }]);
    expect(await left()).toEqual([waits]);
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
    expect(rows).toEqual([{ moved: 1 }]);
    // Nor an alert, which the worker sends again by itself.
    expect(await left()).toEqual([delivered, replayed, alert]);
    expect(await left(DELIVER)).toEqual([waits]);
    const sent = await owner.query(`SELECT DISTINCT headers, read_ct FROM pgmq.q_${DELIVER}`);
    expect(sent.rows).toEqual([{ headers: { "x-pgmq-group": "test/erp" }, read_ct: 0 }]);
  });

  it("sends of a file replayed more than once the delivery of the newest message only", async () => {
    // Replayed, failed again, and replayed again from its original; then from the last one.
    const original = await message("failed");
    const first = await message("failed", original);
    const second = await message("failed", original);
    const fates = async () => Promise.all([original, first, second].map((id) => fate(DELIVER, id)));
    expect(await fates()).toEqual(["replayed", "replayed", "waits"]);
    const third = await message("delivered", first);
    expect(await fates()).toEqual(["replayed", "replayed", "replayed"]);
    // Replayed on purpose once delivered: that delivery is still to be done.
    const fourth = await message("failed", third);
    expect(await fate(DELIVER, fourth)).toBe("waits");
    expect(await fate(DELIVER, third)).toBe("replayed");
    // Retention removed the original: what links the replays is gone with it (0041).
    const one = await message("failed", await message("failed"));
    expect(await fate(DELIVER, one)).toBe("waits");
    await owner.query("UPDATE api.messages SET replay_of = NULL WHERE id = $1", [one]);
    expect(await fate(DELIVER, one)).toBe("replayed");
  });

  it("judges the letters of a batch and no more, however many wait", async () => {
    // Judging a letter reads its message, its replays and its files: a batch that judged them all
    // would cost each of the hundred batches of 100,000 letters the whole queue.
    const [waits, done] = [await message("failed"), await message("delivered")];
    await owner.query(
      `INSERT INTO pgmq.q_${DELIVER}_dlq (vt, enqueued_at, message)
        SELECT now(), now() - interval '400 days', jsonb_build_object('reason', 'refused: x', 'message',
            jsonb_build_object('messageId', CASE WHEN g % 2 = 0 THEN $1::text ELSE $2::text END))
          FROM generate_series(1, 5000) g`,
      [waits, done],
    );
    await owner.query(`ANALYZE pgmq.q_${DELIVER}_dlq`);
    await owner.query("SET track_functions = 'all'");
    // The counters of a connection keep the calls of its transactions before.
    const calls = async () =>
      (
        await owner.query<{ calls: number }>(
          `SELECT coalesce(sum(calls), 0)::int AS calls FROM pg_stat_xact_user_functions
            WHERE schemaname = 'api' AND funcname = 'letter_fate'`,
        )
      ).rows[0]?.calls ?? 0;
    const judged = async (statement: string) => {
      const before = await calls();
      await owner.query("BEGIN");
      const { rows } = await owner.query<{ n: number }>(statement, [DELIVER]);
      const after = await calls();
      await owner.query("ROLLBACK");
      expect(rows[0]?.n).toBe(50);
      return after - before;
    };
    try {
      // One in two waits, the other is done.
      expect(await judged("SELECT moved::int AS n FROM api.redrive_letters($1, 50)")).toBe(100);
      expect(
        await judged("SELECT removed::int AS n FROM api.purge_letters($1, interval '90 days', 50)"),
      ).toBe(99);
    } finally {
      await owner.query("RESET track_functions");
    }
  });

  it("writes in the audit log what was sent and removed, by whom", async () => {
    await owner.query("TRUNCATE api.audit_log");
    await bury(DELIVER, await message("failed"));
    await bury(DELIVER, await message("failed"));
    await bury(DELIVER, await message("delivered"), { days: 400 });
    const ids = await owner.query<{ id: string }>(
      `SELECT msg_id::text AS id FROM pgmq.q_${DELIVER}_dlq ORDER BY msg_id`,
    );
    const [first, second, third] = ids.rows.map((row) => Number(row.id));
    for (let i = 0; i < 2; i++) await owner.query("SELECT api.redrive_letters($1)", [DELIVER]);
    await owner.query("SELECT api.purge_letters($1, interval '90 days')", [DELIVER]);
    const { rows } = await owner.query(
      `SELECT actor_kind, actor = session_user AS owner, action, entity_type, entity_id, details
        FROM api.audit_log ORDER BY id`,
    );
    const entry = { actor_kind: "user", owner: true, entity_type: "queue", entity_id: DELIVER };
    // A run that found nothing says nothing.
    expect(rows).toEqual([
      {
        ...entry,
        action: "dead-letters.send",
        details: { letters: 2, first, last: second },
      },
      {
        ...entry,
        action: "dead-letters.purge",
        details: { letters: 1, first: third, last: third },
      },
    ]);
  });

  describe("judged by its own file", () => {
    const erp = "a1".repeat(32);
    const second = "a2".repeat(32);
    const contrl = "b2".repeat(32);
    /** Records the files that a message sends; those of `delivered` have reached their endpoint. */
    const outputs = async (id: string, files: string[], delivered: string[] = []) => {
      for (const file of files) {
        await owner.query(
          "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1) ON CONFLICT DO NOTHING",
          [file],
        );
      }
      await owner.query("SELECT * FROM api.record_output($1, '{}', $2)", [
        id,
        JSON.stringify(files.map((sha256, i) => ({ sha256, fileName: `orders-${i}.csv` }))),
      ]);
      for (const file of delivered) {
        await owner.query("SELECT api.worker_mark_delivered($1, $2, now())", [id, file]);
      }
    };
    const of = async (messageId: string, archiveSha256: string, reason: string | null = null) =>
      (
        await owner.query<{ fate: string }>("SELECT api.letter_fate($1, $2, $3) AS fate", [
          DELIVER,
          { messageId, payload: { archiveSha256 } },
          reason,
        ])
      ).rows[0]?.fate;

    it("keeps the CONTRL that a partner waits for, whatever became of the message it answers", async () => {
      const delivered = await message("delivered");
      const replayed = await message("failed");
      await message("received", replayed);
      for (const id of [delivered, replayed]) await outputs(id, [erp]);
      // The ERP has its file, or gets it from the replay; neither answers the partner.
      expect(await of(delivered, erp)).toBe("done");
      expect(await of(delivered, contrl)).toBe("waits");
      expect(await of(replayed, erp)).toBe("replayed");
      expect(await of(replayed, contrl)).toBe("waits");
      const unsure = "the mail server did not say whether it took the mail: EOF";
      expect(await of(delivered, contrl, unsure)).toBe("unsure");
      expect(await of(delivered, erp, unsure)).toBe("done");

      // The same through the functions: never removed, and sent again once asked.
      for (const [id, sha256] of [
        [delivered, erp],
        [delivered, contrl],
        [replayed, contrl],
      ] as const) {
        await bury(DELIVER, id, { days: 400, payload: { archiveSha256: sha256 } });
      }
      const list = "SELECT fate, letters::int FROM api.dead_letters($1) ORDER BY fate";
      expect((await owner.query(list, [DELIVER])).rows).toEqual([
        { fate: "done", letters: 1 },
        { fate: "waits", letters: 2 },
      ]);
      const purge = "SELECT removed::int FROM api.purge_letters($1, interval '90 days')";
      expect((await owner.query(purge, [DELIVER])).rows).toEqual([{ removed: 1 }]);
      expect(await left()).toEqual([delivered, replayed]);
      // Both failed in the history of their messages (0038), and another one that has no letter.
      const other = "b3".repeat(32);
      await owner.query("BEGIN");
      await owner.query("SET LOCAL session_replication_role = replica");
      await owner.query(
        `INSERT INTO api.acknowledgements (message_id, role, sha256, position,
            interchange_reference, outcome, control_reference, failed_at, error)
          SELECT id::uuid, 'acknowledgement-sent', decode(sha256, 'hex'), position, 'IC1', 'accepted',
            'CT1', now(), '{"code": "UNREACHABLE", "message": "refused"}'
          FROM (VALUES ($1, $3, 1), ($2, $3, 1), ($1, $4, 2)) AS given (id, sha256, position)`,
        [delivered, replayed, contrl, other],
      );
      await owner.query("COMMIT");
      const send = "SELECT moved::int FROM api.redrive_letters($1)";
      expect((await owner.query(send, [DELIVER])).rows).toEqual([{ moved: 2 }]);
      expect(await left(DELIVER)).toEqual([delivered, replayed]);
      const failed = await owner.query(
        "SELECT encode(sha256, 'hex') AS sha256 FROM api.acknowledgements WHERE error IS NOT NULL",
      );
      expect(failed.rows).toEqual([{ sha256: other }]);
    });

    it("sends the file of a message that did not go, and not the one that did", async () => {
      const id = await message("mapped");
      await outputs(id, [erp, second], [erp]);
      await owner.query("BEGIN");
      await owner.query("SET LOCAL session_replication_role = replica");
      await owner.query("UPDATE api.messages SET state = 'failed', error = $2 WHERE id = $1", [
        id,
        { code: "UNREACHABLE", message: "refused" },
      ]);
      await owner.query("COMMIT");
      expect(await of(id, erp)).toBe("done");
      expect(await of(id, second)).toBe("waits");
    });
  });

  // The worker has not recorded yet what the connectors reported: the reason of the letter tells.
  it.each([
    "the mail server did not say whether it took the mail: read tcp: i/o timeout",
    "jobs: the last run of the job stopped past the point of no return",
  ])("sends a mail that may have arrived only when it is named: %s", async (reason) => {
    const unsure = await message("mapped");
    const waits = await message("failed");
    await bury(DELIVER, unsure, { reason, days: 400 });
    await bury(DELIVER, waits);
    const { rows } = await owner.query(`SELECT min(msg_id) AS id FROM pgmq.q_${DELIVER}_dlq`);
    const moved = async (letter: unknown) =>
      (
        await owner.query("SELECT moved::int FROM api.redrive_letters($1, p_letter => $2)", [
          DELIVER,
          letter,
        ])
      ).rows[0];
    expect(await moved(null)).toEqual({ moved: 1 });
    expect(await left()).toEqual([unsure]);
    await owner.query("SELECT * FROM api.purge_letters($1, interval '90 days')", [DELIVER]);
    expect(await left()).toEqual([unsure]);
    expect(await moved(rows[0].id)).toEqual({ moved: 1 });
    expect(await left()).toEqual([]);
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
    ["SELECT * FROM api.redrive_letters('connectors_deliver', NULL)", "22023"],
    ["SELECT * FROM api.purge_letters('connectors_deliver', interval '9 days', NULL)", "22023"],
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
          AND p.proname IN ('letter_fate', 'letter_cause', 'letters_of', 'last_letter', 'dead_letters',
            'redrive_letters', 'purge_letters', 'record_letters')`,
    );
    expect(rows).toEqual([{ may: false }]);
  });

  describe.skipIf(spawnSync("psql", ["--version"]).status !== 0)("scripts/dead-letters.sh", () => {
    let folder: string;
    beforeAll(() => {
      folder = mkdtempSync(join(tmpdir(), "libredi-dead-letters-"));
      // `docker compose exec -T postgres psql ...` becomes the psql of this machine, on the test's
      // database, with the options and the SQL the script gives.
      const url = new URL(database.url);
      writeFileSync(
        join(folder, "docker"),
        `#!/bin/sh
shift 5
PGPASSWORD='${url.password}' exec psql --host='${url.hostname}' --port='${url.port}' "$@" --dbname='${database.name}'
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

      const wouldSend = run("send", DELIVER);
      expect(wouldSend).toMatchObject({ status: 0, err: "" });
      expect(wouldSend.out).toMatch(/waits.*2300/);
      expect(wouldSend.out).not.toContain("done");
      expect(wouldSend.out).toContain("Add --yes to do it.");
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

      // Shown as they would go: not the recent one of the same group and cause.
      await bury(DELIVER, delivered, { group: "test/other", days: 1, reason: "conflict: b.csv" });
      expect(run("purge", DELIVER, "--older-than", "90").out).toMatch(/done.*conflict\s*\|\s*1 /);
      expect(run("purge", DELIVER, "--older-than", "90", "--yes").out).toBe(
        `1 letters of ${DELIVER} removed.\n`,
      );
      expect(await left()).toEqual([delivered]);
    }, 60_000);

    it("says how far it went when the database stops answering half-way, and goes on when run again", async () => {
      const waits = await message("failed");
      await owner.query(
        `INSERT INTO pgmq.q_${DELIVER}_dlq (vt, message)
          SELECT now(), jsonb_build_object('reason', 'refused: x',
            'message', jsonb_build_object('messageId', $1::text)) FROM generate_series(1, 2500)`,
        [waits],
      );
      // The third batch is refused: a job that no batch may send.
      await owner.query(
        `ALTER TABLE pgmq.q_${DELIVER} ADD CONSTRAINT full_disk CHECK (msg_id % 100000 <= 2000) NOT VALID`,
      );
      await owner.query(`ALTER TABLE pgmq.q_${DELIVER} ALTER COLUMN msg_id RESTART WITH 100001`);
      const stopped = run("send", DELIVER, "--yes");
      await owner.query(`ALTER TABLE pgmq.q_${DELIVER} DROP CONSTRAINT full_disk`);
      expect(stopped.status).toBe(1);
      expect(stopped.err).toContain(`2000 letters of ${DELIVER} sent again.`);
      expect(stopped.err).toContain("the database refused, or does not answer");
      expect((await left()).length).toBe(500);
      expect(run("send", DELIVER, "--yes").out).toBe(`500 letters of ${DELIVER} sent again.\n`);
    }, 60_000);

    it("sends a mail that may have arrived when its letter is named, and no other", async () => {
      const unsure = await message("failed");
      const reason = "the mail server did not say whether it took the mail: EOF";
      for (const id of [unsure, await message("failed"), unsure]) {
        await bury(DELIVER, id, id === unsure ? { reason } : {});
      }
      const { rows } = await owner.query<{ id: string }>(
        `SELECT min(msg_id)::text AS id FROM pgmq.q_${DELIVER}_dlq`,
      );
      const letter = rows[0]?.id ?? "";
      expect(run("list", DELIVER).out).toMatch(/unsure/);
      expect(run("send", DELIVER).out).not.toMatch(/unsure/);
      expect(run("send", DELIVER, "--letter", letter).out).toMatch(/unsure.*\| +1 \|/);
      expect(await left()).toHaveLength(3);
      expect(run("send", DELIVER, "--letter", letter, "--yes")).toMatchObject({
        status: 0,
        out: `1 letters of ${DELIVER} sent again.\n`,
      });
      expect(await left()).toHaveLength(2);
      expect(run("send", DELIVER, "--yes").out).toBe(`1 letters of ${DELIVER} sent again.\n`);
      expect(run("purge", DELIVER, "--older-than", "1", "--yes").out).toBe(
        `0 letters of ${DELIVER} removed.\n`,
      );
      expect(await left()).toEqual([unsure]);
      // Named or not, a letter whose message was replayed since is not sent.
      await message("received", unsure);
      const last = await owner.query<{ id: string }>(
        `SELECT max(msg_id)::text AS id FROM pgmq.q_${DELIVER}_dlq`,
      );
      const settled = last.rows[0]?.id ?? "";
      expect(run("send", DELIVER, "--letter", settled, "--yes").out).toBe(
        `0 letters of ${DELIVER} sent again.\n`,
      );
      expect(await left()).toEqual([unsure]);
    });

    it("removes a letter that a person settled when it is named, and no other", async () => {
      const settled = await message("failed");
      const waits = await message("failed");
      await bury(DELIVER, settled);
      await bury(DELIVER, waits);
      const { rows } = await owner.query<{ id: string }>(
        `SELECT min(msg_id)::text AS id FROM pgmq.q_${DELIVER}_dlq`,
      );
      const letter = rows[0]?.id ?? "";
      expect(run("purge", DELIVER, "--letter", letter).out).toMatch(/waits.*\| +1 \|/);
      expect(await left()).toEqual([settled, waits]);
      expect(run("purge", DELIVER, "--letter", letter, "--yes").out).toBe(
        `1 letters of ${DELIVER} removed.\n`,
      );
      expect(await left()).toEqual([waits]);
    });

    it("sends nothing of the steps whose message is to be replayed", async () => {
      await bury("messages", await message("failed"));
      expect(run("send", "messages", "--yes")).toMatchObject({
        status: 0,
        out: "0 letters of messages sent again.\n",
      });
    });

    it.each([
      [["list", "nothing"], 1],
      [["list"], 2],
      [["drop", DELIVER], 2],
      [["list", `${DELIVER}_dlq`], 2],
      [["list", "a; SELECT 1"], 2],
      [["purge", DELIVER], 2],
      [["purge", DELIVER, "--older-than", "0"], 2],
      [["purge", DELIVER, "--older-than", "4000"], 2],
      [["send", DELIVER, "--group", "", "--yes"], 2],
      [["send", DELIVER, "--limit", "ten"], 2],
      [["send", DELIVER, "--letter", "0"], 2],
      [["send", DELIVER, "--letter", "1; SELECT 1"], 2],
      [["purge", DELIVER, "--letter", "1", "--older-than", "9"], 2],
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
