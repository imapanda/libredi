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

  /** Inserts, as the api, a message and returns its id. */
  const message = async (content: string, extra = ""): Promise<number> => {
    await client.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1) ON CONFLICT DO NOTHING",
      [sha(content)],
    );
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256${extra === "" ? "" : ", state, duplicate_of"})
        VALUES ($1, 'inbound', $2, $3${extra === "" ? "" : `, ${extra}`}) RETURNING id`,
      [environment, partner, sha(content)],
    );
    return Number(rows[0]?.id);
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
      (await client.query("INSERT INTO api.partners (name) VALUES ('Sample Retail') RETURNING id"))
        .rows[0]?.id,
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
      const resend = await message("same bytes", `'duplicate', ${original}`);
      expect(resend).toBeGreaterThan(original);
      expect(await sqlState(() => message("other bytes", `'parsed', ${original}`))).toBe("23514");
    });

    it("allows one original interchange per sender, recipient and control reference", async () => {
      const first = await message("interchange A");
      const second = await message("interchange B");
      const insert = (messageId: number, duplicateOf: number | null) =>
        client.query(
          `INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id, sender_qualifier,
            recipient_id, recipient_qualifier, control_reference, duplicate_of)
            VALUES ($1, 1, $2, 'inbound', '9520000000011', '14', '9520000000035', '14', 'IC000101', $3) RETURNING id`,
          [messageId, environment, duplicateOf],
        );
      const original = Number((await insert(first, null)).rows[0]?.id);
      expect(await sqlState(() => insert(second, null))).toBe("23505");
      expect(await sqlState(() => insert(second, original))).toBeNull();
    });
  });

  describe("the lifecycle", () => {
    it("moves a message through api.record_transition, as the worker, and records each move", async () => {
      const id = await message("lifecycle");
      const steps = ["received", "parsed", "validated", "mapped", "delivered", "acknowledged"];
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE libredi_worker");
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

    it("refuses a move the lifecycle does not have, and a message no longer in the state given", async () => {
      const id = await message("refused moves");
      expect(
        await as(
          "libredi_worker",
          "SELECT api.record_transition($1, 'received', 'delivered', 'worker')",
          [id],
        ),
      ).toBe("23503");
      expect(
        await as(
          "libredi_worker",
          "SELECT api.record_transition($1, 'parsed', 'validated', 'worker')",
          [id],
        ),
      ).toBe("40001");
    });

    it("keeps the error of a failed message, and clears it on replay", async () => {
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
      await client.query("SELECT api.record_transition($1, 'failed', 'received', 'api')", [id]);
      expect(
        (await client.query("SELECT error FROM api.messages WHERE id = $1", [id])).rows[0]?.error,
      ).toBeNull();
    });
  });

  describe("who may do what (ADR 10)", () => {
    it("lets the worker call the functions of api, and not read or write its tables", async () => {
      expect(await as("libredi_worker", "SELECT * FROM api.messages")).toBe("42501");
      expect(await as("libredi_worker", "UPDATE api.messages SET state = 'failed'")).toBe("42501");
      expect(
        await as(
          "libredi_worker",
          "SELECT api.allocate_reference($1::smallint, $2, 'interchange')",
          [environment, partner],
        ),
      ).toBeNull();
      expect(await as("libredi_worker", "CREATE TABLE worker.jobs_seen (id bigint)")).toBe("42501");
    });

    it("lets the api change a state only through the function, and never the audit log", async () => {
      expect(await as("libredi_api", "UPDATE api.messages SET state = 'failed'")).toBe("42501");
      expect(await as("libredi_api", "UPDATE api.messages SET flow_id = NULL")).toBeNull();
      expect(
        await as(
          "libredi_api",
          "INSERT INTO api.audit_log (actor_kind, actor, action, entity_type, entity_id) VALUES ('user', 'ana', 'flow.update', 'flow', '1')",
        ),
      ).toBeNull();
      expect(await as("libredi_api", "UPDATE api.audit_log SET actor = 'x'")).toBe("42501");
      expect(await as("libredi_api", "DELETE FROM api.audit_log")).toBe("42501");
      expect(await as("libredi_api", "DELETE FROM api.messages")).toBe("42501");
    });

    it("keeps every service out of the schemas of the others, and of public", async () => {
      expect(await as("libredi_connectors", "SELECT * FROM api.partners")).toBe("42501");
      expect(await as("libredi_api", "CREATE TABLE public.shared (id int)")).toBe("42501");
      expect(await as("libredi_api", "SELECT pgmq.create('made_by_api')")).toBe("42501");
    });

    it("lets the services use a queue that a migration creates, as the owner", async () => {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE libredi_owner");
      await client.query("SELECT pgmq.create('translate')");
      await client.query("COMMIT");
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
});
