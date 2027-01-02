import { createHash } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import {
  freshDatabase,
  sqlState,
  TEST_DATABASE_URL,
  type TestDatabase,
  withClient,
} from "./testing.ts";

/*
 * What the constraints and the privileges of the schema enforce. Each check runs as the group
 * role of a service (SET ROLE), as a login role of that service would.
 */

/** What the api's role may write in the schemas of the services, and the code that does. */
const API_WRITES = [
  // services/api/src/storage/alerts.ts
  "alert_acknowledgements INSERT all",
  "alert_settings INSERT all",
  "alert_settings UPDATE all",
  "alert_tests INSERT all",
  "alert_tests UPDATE all",
  // postgres.ts, the intake
  "archive_objects INSERT sha256 size",
  // audit.ts: neither the id nor the time, which are the database's
  "audit_log INSERT action actor actor_kind details entity_id entity_type environment_id",
  // endpoint-secrets.ts: a value is written through api.put_endpoint_secret
  "endpoint_secrets DELETE all",
  // configuration.ts
  "endpoints INSERT all",
  "endpoints UPDATE enabled kind name partner_id settings updated_at",
  "flow_mappings DELETE all",
  "flow_mappings INSERT all",
  "flows INSERT all",
  "flows UPDATE all",
  "mapping_versions INSERT all",
  "mapping_versions UPDATE all",
  "mappings INSERT all",
  "mappings UPDATE name",
  // postgres.ts, the intake: a message is recorded once, its state is the worker's
  "messages INSERT direction duplicate_of endpoint_id environment_id file_name file_sha256 flow_id id idempotency_key partner_id received_at state",
  // configuration.ts
  "partner_identifiers DELETE all",
  "partner_identifiers INSERT all",
  "partners INSERT all",
  "partners UPDATE active name updated_at",
  // specifications.ts
  "specifications DELETE all",
  "specifications INSERT all",
  // packages/db/src/stores/tokens.ts
  "tokens INSERT all",
  "tokens UPDATE revoked_at",
];

const sha = (text: string): Buffer => createHash("sha256").update(text).digest();

describe.skipIf(TEST_DATABASE_URL === "")("the schema", () => {
  let database: TestDatabase;
  let client: pg.Client;
  let environment: number;
  let partner: number;

  /** Runs `sql` as `role` in a transaction that is rolled back, and gives its SQLSTATE or null. */
  const as = (role: string, sql: string, values: unknown[] = []) =>
    sqlState(async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${role}`);
        await client.query(sql, values);
      } finally {
        await client.query("ROLLBACK");
      }
    });

  /** As `as`, and what it changed stays. */
  const keptAs = (role: string, sql: string, values: unknown[] = []) =>
    sqlState(async () => {
      await client.query(`SET ROLE ${role}`);
      try {
        await client.query(sql, values);
      } finally {
        await client.query("RESET ROLE");
      }
    });

  /** Inserts a message and returns its id; `extra` gives its state and duplicate_of. */
  const message = async (content: string, extra = ""): Promise<string> => {
    await client.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1) ON CONFLICT DO NOTHING",
      [sha(content)],
    );
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256${extra === "" ? "" : ", state, duplicate_of"})
        VALUES ($1, 'inbound', $2, $3${extra === "" ? "" : `, ${extra}`}) RETURNING id`,
      [environment, partner, sha(content)],
    );
    return String(rows[0]?.id);
  };

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    client = await withClient(database.url, async () => undefined).then(async () => {
      const { default: pgModule } = await import("pg");
      const connected = new pgModule.Client(database.url);
      await connected.connect();
      return connected;
    });
    environment = Number(
      (
        await client.query(
          "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id",
        )
      ).rows[0]?.id,
    );
    partner = Number(
      (
        await client.query(
          "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
          [environment],
        )
      ).rows[0]?.id,
    );
  });
  afterAll(async () => {
    await client?.end();
    await database?.drop();
  });

  describe("duplicates (ADR 5)", () => {
    it("allows one original per content, and records a resend as its duplicate", async () => {
      const original = await message("same bytes");
      expect(await sqlState(() => message("same bytes"))).toBe("23505");
      const resend = await message("same bytes", `'duplicate', '${original}'`);
      expect(resend > original).toBe(true);
      // A duplicate has an original, and only a duplicate has one; a message is not its own.
      expect(await sqlState(() => message("other bytes", `'received', '${original}'`))).toBe(
        "23514",
      );
      expect(await sqlState(() => message("other bytes", "'duplicate', NULL"))).toBe("23514");
      // A message enters as received or duplicate, never further on.
      expect(await sqlState(() => message("other bytes", "'acknowledged', NULL"))).toBe("23514");
    });

    it("tells partners apart: the same bytes from two partners are two originals", async () => {
      const other = Number(
        (
          await client.query(
            "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Other') RETURNING id",
            [environment],
          )
        ).rows[0]?.id,
      );
      await message("price list");
      await client.query(
        "INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256) VALUES ($1, 'inbound', $2, $3)",
        [environment, other, sha("price list")],
      );
      // Without a partner, still one original: NULLS NOT DISTINCT.
      const noPartner = () =>
        client.query(
          "INSERT INTO api.messages (environment_id, direction, file_sha256) VALUES ($1, 'inbound', $2)",
          [environment, sha("price list")],
        );
      await noPartner();
      expect(await sqlState(noPartner)).toBe("23505");
    });

    it("allows one original interchange per sender, recipient and control reference", async () => {
      const first = await message("interchange A");
      const second = await message("interchange B");
      const insert = (messageId: string, duplicateOf: number | null, environmentId = environment) =>
        client.query(
          `INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id, sender_qualifier,
            recipient_id, recipient_qualifier, control_reference, duplicate_of)
            VALUES ($1, 1, $2, 'inbound', '9520000000011', '14', '9520000000035', '14', 'IC000101', $3) RETURNING id`,
          [messageId, environmentId, duplicateOf],
        );
      const original = Number((await insert(first, null)).rows[0]?.id);
      expect(await sqlState(() => insert(second, null))).toBe("23505");
      expect(await sqlState(() => insert(second, original))).toBeNull();
      // An interchange is in the environment of its message: it cannot claim another to escape.
      const production = Number(
        (
          await client.query(
            "INSERT INTO api.environments (key, name) VALUES ('production', 'Production') RETURNING id",
          )
        ).rows[0]?.id,
      );
      const third = await message("interchange C");
      expect(await sqlState(() => insert(third, null, production))).toBe("23503");
    });
  });

  describe("the idempotency key of the intake (#83)", () => {
    const keyed = async (content: string, key: string | null, env = environment) => {
      await client.query(
        "INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1) ON CONFLICT DO NOTHING",
        [sha(content)],
      );
      return sqlState(() =>
        client.query(
          "INSERT INTO api.messages (environment_id, direction, file_sha256, idempotency_key) VALUES ($1, 'outbound', $2, $3)",
          [env, sha(content), key],
        ),
      );
    };

    it("allows a key once per environment, and messages without a key as often as they come", async () => {
      const other = Number(
        (
          await client.query(
            "INSERT INTO api.environments (key, name) VALUES ('idem-production', 'Idempotency production') RETURNING id",
          )
        ).rows[0]?.id,
      );
      expect(await keyed("idem-1", "order-2030-0001")).toBeNull();
      expect(await keyed("idem-2", "order-2030-0001")).toBe("23505");
      expect(await keyed("idem-2", "order-2030-0001", other)).toBeNull();
      expect(await keyed("idem-3", null)).toBeNull();
      expect(await keyed("idem-4", null)).toBeNull();
    });

    it("refuses a key that is not 1 to 255 letters, digits, dots, colons, dashes or underscores", async () => {
      for (const bad of ["", "with space", "x".repeat(256), "é", "a/b"]) {
        expect(await keyed(`idem-bad-${bad.length}-${bad.charCodeAt(0)}`, bad), bad).toBe("23514");
      }
      expect(await keyed("idem-ok", "A.b_c:d-9")).toBeNull();
    });

    it("lets the api set the key when it records a message", async () => {
      await client.query(
        "INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1) ON CONFLICT DO NOTHING",
        [sha("idem-api")],
      );
      expect(
        await as(
          "libredi_api",
          "INSERT INTO api.messages (environment_id, direction, file_sha256, idempotency_key) VALUES ($1, 'inbound', $2, 'k1')",
          [environment, sha("idem-api")],
        ),
      ).toBeNull();
    });
  });

  describe("the lifecycle", () => {
    it("moves a message through api.record_transition, and records each move", async () => {
      const id = await message("lifecycle");
      const steps = ["received", "parsed", "validated", "mapped", "delivered", "acknowledged"];
      await client.query("BEGIN");
      // As its owner: no service calls it, the worker goes through api.try_transition (#558).
      await client.query("SET LOCAL ROLE libredi_owner");
      for (let i = 1; i < steps.length; i++) {
        await client.query("SELECT api.record_transition($1, $2, $3, 'worker')", [
          id,
          steps[i - 1],
          steps[i],
        ]);
      }
      await client.query("COMMIT");
      const { rows } = await client.query(
        "SELECT from_state, to_state FROM api.transitions WHERE message_id = $1 ORDER BY id",
        [id],
      );
      expect(rows.map((row) => `${row.from_state}>${row.to_state}`)).toEqual([
        "received>parsed",
        "parsed>validated",
        "validated>mapped",
        "mapped>delivered",
        "delivered>acknowledged",
      ]);
      const state = await client.query("SELECT state FROM api.messages WHERE id = $1", [id]);
      expect(state.rows[0]?.state).toBe("acknowledged");
    });

    it("keeps a message in the environment of its flow, and its updates on their page (HOT)", async () => {
      const id = await message("hot");
      const other = Number(
        (
          await client.query(
            "INSERT INTO api.environments (key, name) VALUES ('other', 'Other') RETURNING id",
          )
        ).rows[0]?.id,
      );
      const flow = Number(
        (
          await client.query(
            `WITH partner AS (INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id)
              INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version)
              SELECT $1, id, 'f', 'inbound', 'ORDERS', 'D.96A' FROM partner RETURNING id`,
            [other],
          )
        ).rows[0]?.id,
      );
      expect(
        await as(
          "libredi_owner",
          "SELECT api.record_transition($1, 'received', 'parsed', 'worker', NULL, $2)",
          [id, flow],
        ),
      ).toBe("23503");
      const counts = async () =>
        (
          await client.query<{ updated: string; hot: string }>(
            "SELECT pg_stat_get_xact_tuples_updated('api.messages'::regclass) AS updated, pg_stat_get_xact_tuples_hot_updated('api.messages'::regclass) AS hot",
          )
        ).rows[0];
      await client.query("BEGIN");
      const before = await counts();
      for (const [from, to] of [
        ["received", "parsed"],
        ["parsed", "validated"],
        ["validated", "mapped"],
        ["mapped", "delivered"],
      ]) {
        await client.query("SELECT api.record_transition($1, $2, $3, 'worker')", [id, from, to]);
      }
      const after = await counts();
      await client.query("ROLLBACK");
      expect(Number(after?.updated) - Number(before?.updated)).toBe(4);
      expect(Number(after?.hot) - Number(before?.hot)).toBe(4);
    });

    it("keeps the messages in progress apart, from their reception to their last step", async () => {
      const inProgress = async (id: string) =>
        (await client.query("SELECT FROM api.messages_in_progress WHERE message_id = $1", [id]))
          .rowCount === 1;
      const delivered = await message("progress, delivered");
      expect(await inProgress(delivered)).toBe(true);
      for (const [from, to, still] of [
        ["received", "parsed", true],
        ["parsed", "validated", true],
        ["validated", "mapped", true],
        ["mapped", "delivered", false],
        ["delivered", "acknowledged", false],
      ] as const) {
        await client.query("SELECT api.record_transition($1, $2, $3, 'worker')", [
          delivered,
          from,
          to,
        ]);
        expect(await inProgress(delivered), to).toBe(still);
      }
      const failed = await message("progress, failed");
      await client.query(
        "SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, NULL, NULL, $2)",
        [failed, { code: "X" }],
      );
      expect(await inProgress(failed)).toBe(false);
      // A copy is never in progress, and a message that retention removes leaves nothing.
      const removed = await message("progress, removed");
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO api.messages (environment_id, direction, state, duplicate_of)
          VALUES ($1, 'inbound', 'duplicate', $2) RETURNING id`,
        [environment, delivered],
      );
      expect(await inProgress(rows[0]?.id as string)).toBe(false);
      await client.query("DELETE FROM api.messages WHERE id = $1", [removed]);
      expect(await inProgress(removed)).toBe(false);
      // The api reads the list, and only the triggers write it.
      expect(await as("libredi_api", "SELECT * FROM api.messages_in_progress")).toBeNull();
      expect(await as("libredi_api", "DELETE FROM api.messages_in_progress")).toBe("42501");
      expect(await as("libredi_worker", "SELECT * FROM api.messages_in_progress")).toBe("42501");
    });

    it("gives an error to a failure recorded without one, and to nothing else", async () => {
      const id = await message("failing without a word");
      await client.query("SELECT api.record_transition($1, 'received', 'failed', 'worker')", [id]);
      const { rows } = await client.query("SELECT error FROM api.messages WHERE id = $1", [id]);
      expect(rows[0]?.error).toMatchObject({ code: "UNKNOWN" });
      // The index of the failed messages relies on it.
      for (const sql of [
        "UPDATE api.messages SET error = NULL WHERE id = $1",
        "UPDATE api.messages SET state = 'delivered' WHERE id = $1",
      ]) {
        expect(await as("libredi_owner", sql, [id])).toBe("23514");
      }
    });

    it("refuses a move the lifecycle does not have, and a message no longer in the state given", async () => {
      const id = await message("refused moves");
      expect(
        await as(
          "libredi_owner",
          "SELECT api.record_transition($1, 'received', 'delivered', 'worker')",
          [id],
        ),
      ).toBe("23503");
      expect(
        await as(
          "libredi_owner",
          "SELECT api.record_transition($1, 'parsed', 'validated', 'worker')",
          [id],
        ),
      ).toBe("40001");
    });

    it("keeps the error of a failed message, and clears it when a late result delivers it", async () => {
      const id = await message("failing");
      await client.query(
        "SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, NULL, NULL, $2)",
        [id, { code: "UNT_COUNT_MISMATCH" }],
      );
      expect(
        (await client.query("SELECT error FROM api.messages WHERE id = $1", [id])).rows[0]?.error,
      ).toEqual({
        code: "UNT_COUNT_MISMATCH",
      });
      await client.query("SELECT api.record_transition($1, 'failed', 'delivered', 'worker')", [id]);
      expect(
        (await client.query("SELECT error FROM api.messages WHERE id = $1", [id])).rows[0]?.error,
      ).toBeNull();
    });
  });

  describe("who may do what (ADR 10)", () => {
    it("lets the worker call the functions of api, and not read or write its tables", async () => {
      expect(await as("libredi_worker", "SELECT * FROM api.messages")).toBe("42501");
      expect(await as("libredi_worker", "UPDATE api.messages SET state = 'failed'")).toBe("42501");
      // It numbers through api.allocate_flow_reference, which runs as its owner (#558).
      expect(
        await as(
          "libredi_worker",
          "SELECT api.allocate_reference($1::smallint, $2, 'interchange')",
          [environment, partner],
        ),
      ).toBe("42501");
      expect(await as("libredi_worker", "CREATE TABLE worker.jobs_seen (id bigint)")).toBe("42501");
    });

    it("lets the worker run each api.worker_ function, and nobody else unless granted", async () => {
      // A grant lost by a later migration (as one that narrows the roles, #558) fails here.
      const { rows } = await client.query<{
        name: string;
        worker: boolean;
        api: boolean;
        anyone: boolean;
      }>(
        `SELECT p.oid::regprocedure::text AS name,
            has_function_privilege('libredi_worker', p.oid, 'EXECUTE') AS worker,
            has_function_privilege('libredi_api', p.oid, 'EXECUTE') AS api,
            has_function_privilege('public', p.oid, 'EXECUTE') AS anyone
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'api' AND p.proname LIKE 'worker\\_%'
          ORDER BY 1`,
      );
      expect(rows.length).toBeGreaterThan(10);
      expect(rows.filter((row) => !row.worker || row.anyone)).toEqual([]);
      // The partners a sender could be: the worker's only, as it counts other partners.
      expect(rows.find((row) => row.name === "api.worker_sender_partners(text,text,text)")).toEqual(
        {
          name: "api.worker_sender_partners(text,text,text)",
          worker: true,
          api: false,
          anyone: false,
        },
      );
    });

    it("lets the api change a state only through the function, and never the audit log", async () => {
      expect(await as("libredi_api", "UPDATE api.messages SET state = 'failed'")).toBe("42501");
      expect(await as("libredi_api", "UPDATE api.messages SET flow_id = NULL")).toBe("42501");
      expect(
        await as(
          "libredi_api",
          "INSERT INTO api.audit_log (actor_kind, actor, action, entity_type, entity_id) VALUES ('user', 'ana', 'flow.update', 'flow', '1')",
        ),
      ).toBeNull();
      expect(await as("libredi_api", "UPDATE api.audit_log SET actor = 'x'")).toBe("42501");
      expect(await as("libredi_api", "DELETE FROM api.audit_log")).toBe("42501");
      expect(await as("libredi_api", "DELETE FROM api.messages")).toBe("42501");
      expect(
        await as(
          "libredi_api",
          "INSERT INTO api.transitions (message_id, from_state, to_state, component) SELECT id, 'received', 'parsed', 'api' FROM api.messages LIMIT 1",
        ),
      ).toBe("42501");
      expect(
        await as(
          "libredi_api",
          "INSERT INTO api.messages (environment_id, direction, error) VALUES (1, 'inbound', '{}')",
        ),
      ).toBe("42501");
      expect(await as("libredi_api", "UPDATE api.reference_counters SET next_value = 1")).toBe(
        "42501",
      );
      expect(await as("libredi_api", "UPDATE api.reference_counters SET width = 6")).toBe("42501");
    });

    it("lets the api add to the audit log in the name of a token, never of a service nor at a time of its choice", async () => {
      const add = (columns: string, values: string) =>
        as(
          "libredi_api",
          `INSERT INTO api.audit_log (${columns}, actor, action, entity_type, entity_id)
            VALUES (${values}, 'x', 'flow.update', 'flow', '1') RETURNING id`,
        );
      expect(await add("actor_kind", "'token'")).toBeNull();
      // What the triggers and the functions of the schema record, as its owner.
      expect(await add("actor_kind", "'service'")).toBe("42501");
      expect(await add("actor_kind, at", "'token', '2020-01-01'")).toBe("42501");
      expect(
        await as(
          "libredi_api",
          `INSERT INTO api.audit_log (id, actor_kind, actor, action, entity_type, entity_id)
            OVERRIDING SYSTEM VALUE VALUES (1, 'token', 'x', 'flow.update', 'flow', '1')`,
        ),
      ).toBe("42501");
    });

    it("gives the api the rights its code uses, and no other", async () => {
      // A right added here names the code that needs it; one that no code uses fails the test.
      const { rows } = await client.query<{ name: string; right: string; columns: string }>(
        `SELECT c.relname AS name, r.priv AS right,
            CASE WHEN has_table_privilege('libredi_api', c.oid, r.priv) THEN 'all' ELSE (
              SELECT string_agg(a.attname, ' ' ORDER BY a.attname COLLATE "C") FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                AND r.priv IN ('INSERT', 'UPDATE')
                AND has_column_privilege('libredi_api', c.oid, a.attnum, r.priv)) END AS columns
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('TRIGGER')) r (priv)
          WHERE n.nspname IN ('api', 'worker', 'connectors') AND c.relkind IN ('r', 'p', 'v')
          ORDER BY c.relname COLLATE "C", r.priv COLLATE "C"`,
      );
      const writes = rows
        .filter((row) => row.columns !== null)
        .map((row) => `${row.name} ${row.right} ${row.columns}`);
      expect(writes).toEqual(API_WRITES);
      // What it may also do through functions that run as their owner.
      const functions = await client.query<{ name: string }>(
        `SELECT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname IN ('api', 'worker', 'connectors') AND p.prosecdef
            AND has_function_privilege('libredi_api', p.oid, 'EXECUTE')
          ORDER BY p.proname COLLATE "C"`,
      );
      expect(functions.rows.map((row) => row.name)).toEqual([
        // add_, delete_ and promote_as2_certificate keep one current for an identifier (as2_certificates).
        "add_as2_certificate",
        "alert_messages",
        "delete_as2_certificate",
        "promote_as2_certificate",
        "put_endpoint_secret",
        "queue_state",
        "replay_message",
        "resend_acknowledgement",
        "set_interchange_numbering",
        "set_legal_hold",
      ]);
    });

    it("keeps every service out of the schemas of the others, and of public", async () => {
      expect(await as("libredi_connectors", "SELECT * FROM api.partners")).toBe("42501");
      expect(await as("libredi_api", "CREATE TABLE public.shared (id int)")).toBe("42501");
      expect(await as("libredi_api", "SELECT pgmq.create('made_by_api')")).toBe("42501");
    });

    it("lets only the roles of Libredi connect to its database", async () => {
      const { default: pgModule } = await import("pg");
      const login = async (role: string, member: string | null) => {
        await client.query(`DROP ROLE IF EXISTS ${role}`);
        await client.query(`CREATE ROLE ${role} LOGIN PASSWORD 'test-only-password'`);
        if (member !== null) await client.query(`GRANT ${member} TO ${role}`);
        const url = new URL(database.url);
        url.username = role;
        url.password = "test-only-password";
        const other = new pgModule.Client(url.toString());
        const state = await sqlState(() => other.connect());
        await other.end().catch(() => undefined);
        await client.query(`DROP ROLE ${role}`);
        return state;
      };
      // Another role of the cluster, such as the one of SFTPGo, is refused.
      expect(await login("libredi_test_outsider", null)).toBe("42501");
      // A login role of a service connects through its group role.
      expect(await login("libredi_test_worker_login", "libredi_worker")).toBeNull();
    });

    it("gives a consumer the dead-letter queue of its queue too", async () => {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE libredi_owner");
      await client.query("SELECT pgmq.create('render')");
      await client.query("SELECT pgmq.create('render_dlq')");
      await client.query("SELECT api.grant_queue('render', 'libredi_worker')");
      await client.query("COMMIT");
      expect(await as("libredi_worker", `SELECT pgmq.send('render_dlq', '{"id": 1}')`)).toBeNull();
      expect(
        await as("libredi_worker", "UPDATE pgmq.q_render SET vt = now() WHERE msg_id = 0"),
      ).toBeNull();
      expect(await as("libredi_connectors", `SELECT pgmq.send('render_dlq', '{"id": 1}')`)).toBe(
        "42501",
      );
    });

    it("lets the services use a queue that a migration creates, as the owner", async () => {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE libredi_owner");
      await client.query("SELECT pgmq.create('translate')");
      await client.query("SELECT api.grant_queue('translate', 'libredi_api')");
      await client.query("SELECT api.grant_queue('translate', 'libredi_worker')");
      await client.query("COMMIT");
      // A service that was not given the queue cannot read it.
      expect(await as("libredi_connectors", "SELECT * FROM pgmq.read('translate', 30, 1)")).toBe(
        "42501",
      );
      expect(
        await as("libredi_api", `SELECT pgmq.send('translate', '{"type": "translate"}')`),
      ).toBeNull();
      await client.query("SET ROLE libredi_api");
      await client.query(`SELECT pgmq.send('translate', '{"type": "translate"}')`);
      await client.query("SET ROLE libredi_worker");
      const read = await client.query("SELECT msg_id FROM pgmq.read('translate', 30, 1)");
      expect(read.rowCount).toBe(1);
      await client.query("SELECT pgmq.archive('translate', $1::bigint)", [read.rows[0]?.msg_id]);
      await client.query("RESET ROLE");
    });
  });

  it("keeps a partner in one environment, with what refers to it", async () => {
    const production = Number(
      (
        await client.query(
          "INSERT INTO api.environments (key, name, is_production) VALUES ('promoted', 'Promoted', true) RETURNING id",
        )
      ).rows[0]?.id,
    );
    // The test and production partners of one company: two rows, the same name and identifier.
    const promoted = Number(
      (
        await client.query(
          "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
          [production],
        )
      ).rows[0]?.id,
    );
    const identify = (environmentId: number, partnerId: number, gln = "9520000000042") =>
      client.query(
        "INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value) VALUES ($1, $2, 'gln', '14', $3)",
        [environmentId, partnerId, gln],
      );
    await identify(environment, partner);
    await identify(production, promoted);
    // One name and one identifier per environment.
    expect(
      await sqlState(() =>
        client.query(
          "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail')",
          [production],
        ),
      ),
    ).toBe("23505");
    const twin = Number(
      (
        await client.query(
          "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail 2') RETURNING id",
          [production],
        )
      ).rows[0]?.id,
    );
    expect(await sqlState(() => identify(production, twin))).toBe("23505");
    // An identifier, an endpoint, a flow, a counter or a message never points to the partner of
    // another environment.
    expect(await sqlState(() => identify(environment, promoted, "3010000000024"))).toBe("23503");
    expect(
      await sqlState(() =>
        client.query(
          "INSERT INTO api.endpoints (environment_id, partner_id, name, kind) VALUES ($1, $2, 'retail-sftp', 'sftp-remote')",
          [environment, promoted],
        ),
      ),
    ).toBe("23503");
    expect(
      await sqlState(() =>
        client.query(
          "INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version) VALUES ($1, $2, 'orders', 'inbound', 'ORDERS', 'D96A')",
          [environment, promoted],
        ),
      ),
    ).toBe("23503");
    expect(
      await sqlState(() =>
        client.query("SELECT api.allocate_reference($1::smallint, $2, 'interchange')", [
          environment,
          promoted,
        ]),
      ),
    ).toBe("23503");
    expect(
      await sqlState(() =>
        client.query(
          "INSERT INTO api.messages (environment_id, direction, partner_id) VALUES ($1, 'inbound', $2)",
          [environment, promoted],
        ),
      ),
    ).toBe("23503");
    // An endpoint of the ERP has no partner.
    expect(
      await sqlState(() =>
        client.query(
          "INSERT INTO api.endpoints (environment_id, name, kind) VALUES ($1, 'erp-out', 'local-folder')",
          [environment],
        ),
      ),
    ).toBeNull();
  });

  it("freezes a promoted mapping version", async () => {
    const mapping = Number(
      (await client.query("INSERT INTO api.mappings (name) VALUES ('orders') RETURNING id")).rows[0]
        ?.id,
    );
    const version = Number(
      (
        await client.query(
          "INSERT INTO api.mapping_versions (mapping_id, version, document, sha256) VALUES ($1, 1, '{}', $2) RETURNING id",
          [mapping, sha("{}")],
        )
      ).rows[0]?.id,
    );
    await client.query("UPDATE api.mapping_versions SET document = '{\"a\": 1}' WHERE id = $1", [
      version,
    ]);
    await client.query(
      "UPDATE api.mapping_versions SET status = 'promoted', promoted_at = now() WHERE id = $1",
      [version],
    );
    expect(
      await sqlState(() =>
        client.query("UPDATE api.mapping_versions SET document = '{}' WHERE id = $1", [version]),
      ),
    ).toBe("23000");
    expect(
      await sqlState(() =>
        client.query("UPDATE api.mapping_versions SET status = 'retired' WHERE id = $1", [version]),
      ),
    ).toBeNull();
  });

  it("takes the status of a mapping version forward only, and its promotion once (#804)", async () => {
    const mapping = (
      await client.query("INSERT INTO api.mappings (name) VALUES ('in order') RETURNING id")
    ).rows[0]?.id;
    const version = (
      await client.query(
        "INSERT INTO api.mapping_versions (mapping_id, version, document, sha256) VALUES ($1, 1, '{}', $2) RETURNING id",
        [mapping, sha("{}")],
      )
    ).rows[0]?.id;
    // As the role whose code held these rules alone.
    const set = (columns: string) =>
      keptAs("libredi_api", `UPDATE api.mapping_versions SET ${columns} WHERE id = $1`, [version]);
    const promoted = "status = 'promoted', promoted_at = '2030-01-01T00:00:00Z'";
    expect(await set("status = 'retired', promoted_at = now()")).toBe("23000");
    expect(await set(promoted)).toBeNull();
    // The same again changes nothing: an upsert of the version as it is.
    expect(await set(promoted)).toBeNull();
    expect(await set("promoted_at = now()")).toBe("23000");
    expect(await set("status = 'draft', promoted_at = NULL")).toBe("23000");
    expect(await set("status = 'retired'")).toBeNull();
    expect(await set("status = 'promoted'")).toBe("23000");
    expect(await set("promoted_at = now()")).toBe("23000");
    const { rows } = await client.query(
      "SELECT status, promoted_at FROM api.mapping_versions WHERE id = $1",
      [version],
    );
    expect(rows[0]).toEqual({ status: "retired", promoted_at: new Date("2030-01-01T00:00:00Z") });
  });

  it("neither undoes the revocation of a token nor puts it off (#804)", async () => {
    await client.query(
      "INSERT INTO api.tokens (id, name, role, secret_hash, created_at) VALUES ('revoked', 'Revoked', 'viewer', repeat('0', 64), '2030-01-01T00:00:00Z')",
    );
    const set = (date: string | null) =>
      keptAs("libredi_api", "UPDATE api.tokens SET revoked_at = $1 WHERE id = 'revoked'", [date]);
    expect(await set("2030-01-05T00:00:00Z")).toBeNull();
    expect(await set(null)).toBe("23000");
    expect(await set("2030-01-06T00:00:00Z")).toBe("23000");
    expect(await set("2030-01-05T00:00:00Z")).toBeNull();
    // An earlier one, of a revocation that had begun before.
    expect(await set("2030-01-04T00:00:00Z")).toBeNull();
    const { rows } = await client.query("SELECT revoked_at FROM api.tokens WHERE id = 'revoked'");
    expect(rows[0]?.revoked_at).toEqual(new Date("2030-01-04T00:00:00Z"));
  });

  describe("each role does what its service does, and nothing more (#558)", () => {
    const SENDERS = [
      ["libredi_api", "messages"],
      ["libredi_connectors", "worker_events"],
      ["libredi_worker", "connectors_deliver"],
    ] as const;

    it.each(SENDERS)("lets %s send to %s, and nothing else there", async (role, queue) => {
      expect(await as(role, "SELECT pgmq.send($1, '{}'::jsonb)", [queue])).toBeNull();
      expect(await as(role, "SELECT * FROM pgmq.read($1, 1, 1)", [queue])).toBe("42501");
      // The ids only, which send returns: never the jobs.
      expect(await as(role, `SELECT message FROM pgmq.q_${queue}`)).toBe("42501");
      expect(await as(role, `UPDATE pgmq.q_${queue} SET vt = now()`)).toBe("42501");
      expect(await as(role, `DELETE FROM pgmq.q_${queue}`)).toBe("42501");
      expect(await as(role, `SELECT count(*) FROM pgmq.a_${queue}`)).toBe("42501");
      expect(await as(role, `SELECT count(*) FROM pgmq.q_${queue}_dlq`)).toBe("42501");
      expect(await as(role, "SELECT pgmq.send($1, '{}'::jsonb)", [`${queue}_dlq`])).toBe("42501");
      // A job as pgmq.send makes it, with a delay too: not one whose id, reads or dates it chose.
      expect(
        await as(role, "SELECT pgmq.send($1, '{}'::jsonb, 30)", [queue]),
        "a delayed send",
      ).toBeNull();
      expect(
        await as(role, `INSERT INTO pgmq.q_${queue} (vt, message) VALUES (now(), '{}')`),
      ).toBeNull();
      for (const column of ["msg_id", "read_ct", "enqueued_at", "last_read_at"]) {
        const value = column === "msg_id" || column === "read_ct" ? "1" : "now()";
        expect(
          await as(
            role,
            `INSERT INTO pgmq.q_${queue} (${column}, vt, message) OVERRIDING SYSTEM VALUE VALUES (${value}, now(), '{}')`,
          ),
          column,
        ).toBe("42501");
      }
      // The ids, which send returns, say how many jobs wait: never what they are.
      expect(await as(role, `SELECT count(msg_id), max(msg_id) FROM pgmq.q_${queue}`)).toBeNull();
      // The ids come from the identity column: the sequence is not the sender's.
      expect(await as(role, `SELECT nextval('pgmq.q_${queue}_msg_id_seq')`)).toBe("42501");
    });

    it.each([
      ["libredi_worker", "messages"],
      ["libredi_worker", "worker_events"],
      ["libredi_connectors", "connectors_deliver"],
    ] as const)("still lets %s take the jobs of %s, and dead-letter them", async (role, queue) => {
      expect(await as(role, "SELECT * FROM pgmq.read($1, 1, 1)", [queue])).toBeNull();
      expect(await as(role, `DELETE FROM pgmq.q_${queue}`)).toBeNull();
      expect(await as(role, "SELECT pgmq.send($1, '{}'::jsonb)", [`${queue}_dlq`])).toBeNull();
    });

    it("keeps api.grant_send to the migrations", async () => {
      for (const role of ["libredi_api", "libredi_worker", "libredi_connectors"]) {
        expect(await as(role, "SELECT api.grant_send('messages', 'libredi_api')"), role).toBe(
          "42501",
        );
        // Not only for want of the schema: the function itself is not the services'.
        const { rows } = await client.query<{ may: boolean }>(
          "SELECT has_function_privilege($1, 'api.grant_send(text, text)', 'EXECUTE') AS may",
          [role],
        );
        expect(rows[0]?.may, role).toBe(false);
      }
    });

    it("lets no sender write when a queue was last notified, nor how often: the trigger does", async () => {
      for (const [role] of SENDERS) {
        for (const change of ["last_notified_at = now()", "throttle_interval_ms = 600000"]) {
          expect(await as(role, `UPDATE pgmq.notify_insert_throttle SET ${change}`), change).toBe(
            "42501",
          );
        }
      }
    });

    it("leaves moves, numbers and outputs to the functions the worker calls", async () => {
      const may = async (role: string, names: readonly string[]) =>
        (
          await client.query<{ may: boolean }>(
            `SELECT bool_or(has_function_privilege($1, p.oid, 'EXECUTE')) AS may
              FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'api' AND p.proname = ANY($2)`,
            [role, names],
          )
        ).rows[0]?.may;
      const inner = [
        "record_transition",
        "allocate_reference",
        "record_output",
        "record_delivery",
        "move_and_enqueue",
      ];
      for (const role of ["libredi_api", "libredi_worker", "libredi_connectors"]) {
        expect(await may(role, inner), role).toBe(false);
      }
      for (const name of ["try_transition", "allocate_flow_reference", "worker_record_output"]) {
        expect(await may("libredi_worker", [name]), name).toBe(true);
        expect(await may("libredi_api", [name]), name).toBe(false);
      }
    });
  });

  it("lets the api read the environments, never create or change one (#441)", async () => {
    expect(await as("libredi_api", "SELECT key, is_production FROM api.environments")).toBeNull();
    // 0028 takes this one back: 0002 gave it.
    expect(
      await as("libredi_api", "INSERT INTO api.environments (key, name) VALUES ('other', 'Other')"),
    ).toBe("42501");
    // Nor through a privilege on a column, which a revocation on the table leaves.
    const { rows } = await client.query<{ granted: boolean }>(
      "SELECT has_any_column_privilege('libredi_api', 'api.environments', 'INSERT, UPDATE') AS granted",
    );
    expect(rows[0]?.granted).toBe(false);
    // Guards against a later grant: 0022 took UPDATE back, and DELETE was never given.
    expect(await as("libredi_api", "UPDATE api.environments SET is_production = true")).toBe(
      "42501",
    );
    expect(await as("libredi_api", "DELETE FROM api.environments")).toBe("42501");
  });

  describe("the sealed secrets of the endpoints (#397)", () => {
    // Shaped as a value sealed to a public key; the database checks the shape only, the services
    // the sealing.
    const sealed = (keyId: string, mark: string) =>
      `lsec2.${keyId}.${mark.repeat(43)}.${mark.repeat(40)}`;
    let endpoint: string;

    beforeAll(async () => {
      endpoint = String(
        (
          await client.query(
            "INSERT INTO api.endpoints (environment_id, name, kind) VALUES ($1, 'sealed sftp', 'sftp-remote') RETURNING id",
            [environment],
          )
        ).rows[0]?.id,
      );
    });

    it("lets the api store a value and know it is set, never read it", async () => {
      expect(
        await as("libredi_api", "SELECT * FROM api.put_endpoint_secret($1, 'password', $2)", [
          endpoint,
          sealed("k1", "A"),
        ]),
      ).toBeNull();
      expect(await as("libredi_api", "SELECT sealed FROM api.endpoint_secrets")).toBe("42501");
      expect(
        await as(
          "libredi_api",
          "INSERT INTO api.endpoint_secrets (endpoint_id, field, sealed) VALUES ($1, 'x', $2)",
          [endpoint, sealed("k1", "A")],
        ),
      ).toBe("42501");
      expect(await as("libredi_api", "UPDATE api.endpoint_secrets SET sealed = 'x'")).toBe("42501");
      expect(
        await as("libredi_api", "DELETE FROM api.endpoint_secrets WHERE field = 'password'"),
      ).toBeNull();
    });

    it("keeps what the context binds: the api cannot move an endpoint nor rename an environment", async () => {
      expect(
        await as(
          "libredi_api",
          "UPDATE api.endpoints SET name = 'renamed', settings = '{}' WHERE id = $1",
          [endpoint],
        ),
      ).toBeNull();
      expect(
        await as(
          "libredi_api",
          "UPDATE api.endpoints SET environment_id = environment_id WHERE id = $1",
          [endpoint],
        ),
      ).toBe("42501");
      expect(await as("libredi_api", "UPDATE api.environments SET key = 'staging'")).toBe("42501");
      expect(await as("libredi_api", "UPDATE api.environments SET name = 'Other'")).toBe("42501");
    });

    it("refuses what is not a sealed value, or not a field", async () => {
      const put = (field: string, value: string) =>
        sqlState(() =>
          client.query("SELECT * FROM api.put_endpoint_secret($1, $2, $3)", [
            endpoint,
            field,
            value,
          ]),
        );
      expect(await put("password", "a password in clear")).toBe("23514");
      // The former format, under a master key the api held too, is no longer stored.
      expect(await put("password", `lsec1.k1.${"A".repeat(80)}.${"B".repeat(40)}`)).toBe("23514");
      expect(await put("password", sealed("k1", "A").replace("lsec2", "lsec3"))).toBe("23514");
      expect(await put("password", `lsec2.k1.${"A".repeat(42)}.${"B".repeat(40)}`)).toBe("23514");
      expect(await put("password", `lsec2.k1.${"A".repeat(43)}.${"B".repeat(37)}`)).toBe("23514");
      expect(await put("Password", sealed("k1", "A"))).toBe("23514");
      expect(await put("pass word", sealed("k1", "A"))).toBe("23514");
    });

    it("gives the connectors one value and the ones to rewrap, through their functions only", async () => {
      await client.query("SELECT * FROM api.put_endpoint_secret($1, 'password', $2)", [
        endpoint,
        sealed("k1", "A"),
      ]);
      const before = (
        await client.query("SELECT updated_at FROM api.endpoint_secrets WHERE endpoint_id = $1", [
          endpoint,
        ])
      ).rows[0]?.updated_at;
      expect(await as("libredi_connectors", "SELECT * FROM api.endpoint_secrets")).toBe("42501");
      expect(
        await as("libredi_worker", "SELECT * FROM connectors.endpoint_secret($1, 'password')", [
          endpoint,
        ]),
      ).toBe("42501");
      expect(
        await as("libredi_api", "SELECT * FROM connectors.endpoint_secrets_to_rewrap('k2')"),
      ).toBe("42501");

      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL ROLE libredi_connectors");
        // The value, with the key of its endpoint's environment: part of the context it opens with.
        const one = await client.query("SELECT * FROM connectors.endpoint_secret($1, 'password')", [
          endpoint,
        ]);
        expect(one.rows).toEqual([{ sealed: sealed("k1", "A"), environment: "test" }]);
        const none = await client.query(
          "SELECT * FROM connectors.endpoint_secret($1, 'privateKey')",
          [endpoint],
        );
        expect(none.rows).toEqual([]);
        const old = await client.query("SELECT * FROM connectors.endpoint_secrets_to_rewrap('k2')");
        expect(old.rows).toContainEqual({
          endpoint_id: endpoint,
          field: "password",
          sealed: sealed("k1", "A"),
          environment: "test",
        });
        expect(
          (await client.query("SELECT * FROM connectors.endpoint_secrets_to_rewrap('k1')")).rows,
        ).toEqual([]);
        // Compare and swap: a value changed meanwhile is kept.
        const stale = await client.query(
          "SELECT connectors.rewrap_endpoint_secret($1, 'password', $2, $3) AS done",
          [endpoint, sealed("k1", "C"), sealed("k2", "B")],
        );
        expect(stale.rows[0]?.done).toBe(false);
        const done = await client.query(
          "SELECT connectors.rewrap_endpoint_secret($1, 'password', $2, $3) AS done",
          [endpoint, sealed("k1", "A"), sealed("k2", "B")],
        );
        expect(done.rows[0]?.done).toBe(true);
        expect(
          (await client.query("SELECT * FROM connectors.endpoint_secrets_to_rewrap('k2')")).rows,
        ).toEqual([]);
      } finally {
        await client.query("COMMIT");
      }
      const after = (
        await client.query(
          "SELECT key_id, updated_at FROM api.endpoint_secrets WHERE endpoint_id = $1",
          [endpoint],
        )
      ).rows[0];
      expect(after?.key_id).toBe("k2");
      // A rewrap is not a change of the secret.
      expect(after?.updated_at).toEqual(before);
    });
  });

  it("lets the connectors, and them only, keep the failures of their files (#275)", async () => {
    const { rows } = await client.query<{ owner: string }>(
      "SELECT tableowner AS owner FROM pg_tables WHERE schemaname = 'connectors' AND tablename = 'file_failures'",
    );
    // Owned by libredi_owner, so that the default privileges of the connectors' schema apply.
    expect(rows[0]?.owner).toBe("libredi_owner");
    const key = ["test/partner-sftp", "orders.edi", 42, "2026-12-12T01:00:00Z"];
    // The statements of the connectors' store (services/connectors/internal/quarantine).
    const failed = `INSERT INTO connectors.file_failures (endpoint, name, size, modified_at, failures, last_code)
      VALUES ($1, $2, $3, $4, 1, 'FAILED')
      ON CONFLICT (endpoint, name, size, modified_at) DO UPDATE
        SET failures = file_failures.failures + 1, last_failed_at = now()
      RETURNING failures`;
    const quarantined = `SELECT quarantined_at IS NOT NULL AND released_at IS NULL FROM connectors.file_failures
      WHERE endpoint = $1 AND name = $2 AND size = $3 AND modified_at = $4`;
    const cleared = `DELETE FROM connectors.file_failures
      WHERE endpoint = $1 AND name = $2 AND size = $3 AND modified_at = $4`;
    const prune = `DELETE FROM connectors.file_failures t USING (
        SELECT endpoint, name, size, modified_at, row_number() OVER (PARTITION BY endpoint ORDER BY last_failed_at DESC) AS n
        FROM connectors.file_failures) old
      WHERE old.n > 10000 AND (t.endpoint, t.name, t.size, t.modified_at) = (old.endpoint, old.name, old.size, old.modified_at)`;
    expect(await as("libredi_connectors", failed, key)).toBeNull();
    expect(await as("libredi_connectors", quarantined, key)).toBeNull();
    expect(await as("libredi_connectors", cleared, key)).toBeNull();
    expect(await as("libredi_connectors", prune)).toBeNull();
    expect(await as("libredi_api", quarantined, key)).toBe("42501");
    expect(await as("libredi_worker", failed, key)).toBe("42501");
  });

  it("lets the connectors, and them only, keep when their sources are due", async () => {
    const { rows } = await client.query<{ owner: string }>(
      "SELECT tableowner AS owner FROM pg_tables WHERE schemaname = 'connectors' AND tablename = 'turns'",
    );
    expect(rows[0]?.owner).toBe("libredi_owner");
    // The statements of services/connectors/internal/lease/postgres.go.
    const rest = `INSERT INTO connectors.turns AS t (key, replica, ran_at, next_at, open_at)
      VALUES ($1, 'r1', clock_timestamp(), clock_timestamp() + interval '5 min', clock_timestamp() + interval '5 min 30 s')
      ON CONFLICT (key) DO UPDATE SET replica = excluded.replica, ran_at = excluded.ran_at,
        next_at = excluded.next_at, open_at = excluded.open_at`;
    const due = "SELECT next_at, open_at FROM connectors.turns WHERE key = $1";
    const hasten =
      "UPDATE connectors.turns SET next_at = clock_timestamp(), open_at = clock_timestamp() WHERE key = $1";
    const key = ["remote:test/partner-sftp"];
    for (const statement of [rest, rest, due, hasten]) {
      expect(await as("libredi_connectors", statement, key)).toBeNull();
    }
    expect(await as("libredi_api", due, key)).toBe("42501");
    expect(await as("libredi_worker", rest, key)).toBe("42501");
  });
});
