import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { PgMessageStore } from "./stores/messages.ts";
import { freshDatabase, sqlState, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * The flows the worker runs (#452, migration 0020): api.worker_flow gives the worker, and only it,
 * the flow of a message with its mapping versions and the names of its endpoints; a change of
 * configuration notifies libredi_configuration when it commits.
 */

describe.skipIf(TEST_DATABASE_URL === "")("the flows of the worker", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  const ids: Record<string, string> = {};

  const one = async (sql: string, values: unknown[] = []) =>
    (await pool.query(sql, values)).rows[0] as Record<string, unknown>;
  const id = async (sql: string, values: unknown[] = []) =>
    String((await one(`${sql} RETURNING id`, values))["id"]);

  /** Runs `work` as `role`, in a transaction rolled back afterwards. */
  async function as<T>(role: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${role}`);
      return await work(client);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  const version = (mapping: string, number: number, status = "draft") =>
    id(
      `INSERT INTO api.mapping_versions (mapping_id, version, document, sha256, status, promoted_at)
        VALUES ($1, $2, $3::jsonb, sha256(convert_to($3::text, 'UTF8')), $4,
          CASE WHEN $4 = 'draft' THEN NULL ELSE now() END)`,
      [mapping, number, JSON.stringify({ name: `document ${number}`, fields: {} }), status],
    );

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    pool = new pg.Pool({ connectionString: database.url, max: 4 });
    ids["test"] = await id(
      "INSERT INTO api.environments (key, name, is_production) VALUES ('test', 'Test', false)",
    );
    ids["partner"] = await id(
      "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail')",
      [ids["test"]],
    );
    ids["source"] = await id(
      "INSERT INTO api.endpoints (environment_id, partner_id, name, kind) VALUES ($1, $2, 'partner-drop', 'local-folder')",
      [ids["test"], ids["partner"]],
    );
    ids["destination"] = await id(
      "INSERT INTO api.endpoints (environment_id, name, kind) VALUES ($1, 'erp-orders', 'local-folder')",
      [ids["test"]],
    );
    ids["erp mapping"] = await id("INSERT INTO api.mappings (name) VALUES ('ERP orders')");
    ids["partner mapping"] = await id("INSERT INTO api.mappings (name) VALUES ('Partner orders')");
    ids["partner v1"] = await version(ids["partner mapping"] as string, 1, "promoted");
    ids["partner v2"] = await version(ids["partner mapping"] as string, 2);
    ids["erp v1"] = await version(ids["erp mapping"] as string, 1, "promoted");
    ids["flow"] = await id(
      `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type,
          message_version, source_endpoint_id, destination_endpoint_id, settings)
        VALUES ($1, $2, 'Orders', 'inbound', 'ORDERS', 'D.96A', $3, $4, '{"format": {"format": "csv"}}')`,
      [ids["test"], ids["partner"], ids["source"], ids["destination"]],
    );
    await pool.query(
      "INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id) VALUES ($1, 1, $2), ($1, 2, $3)",
      [ids["flow"], ids["partner v1"], ids["erp v1"]],
    );
  }, 30_000);
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  it("gives the worker the flow, its mapping versions in order and the names of its endpoints", async () => {
    const row = await as(
      "libredi_worker",
      async (client) =>
        (await client.query("SELECT * FROM api.worker_flow($1)", [ids["flow"]])).rows[0],
    );
    expect(row).toMatchObject({
      id: ids["flow"],
      environment: "test",
      is_production: false,
      direction: "inbound",
      syntax: "edifact",
      message_type: "ORDERS",
      message_version: "D.96A",
      association_code: "",
      acknowledgement: "none",
      settings: { format: { format: "csv" } },
      enabled: true,
      source_endpoint: "partner-drop",
      destination_endpoint: "erp-orders",
    });
    expect(
      row.mappings.map((m: Record<string, unknown>) => [
        m["versionId"],
        m["name"],
        m["version"],
        m["status"],
      ]),
    ).toEqual([
      [ids["partner v1"], "Partner orders", 1, "promoted"],
      [ids["erp v1"], "ERP orders", 1, "promoted"],
    ]);
    expect(row.mappings[0].document).toEqual({ name: "document 1", fields: {} });
  });

  it("gives a replay's versions instead of the flow's, leaving out one that does not exist", async () => {
    const mappings = async (chosen: string[]) =>
      (
        await as("libredi_worker", (client) =>
          client.query("SELECT mappings FROM api.worker_flow($1, $2::bigint[])", [
            ids["flow"],
            chosen,
          ]),
        )
      ).rows[0]?.mappings.map((m: Record<string, unknown>) => m["versionId"]);
    expect(await mappings([ids["partner v2"] as string, ids["erp v1"] as string])).toEqual([
      ids["partner v2"],
      ids["erp v1"],
    ]);
    expect(await mappings(["999999", ids["erp v1"] as string])).toEqual([ids["erp v1"]]);
    // In the order given, not the flow's: a replay runs what it was given, as it was given.
    expect(await mappings([ids["erp v1"] as string, ids["partner v1"] as string])).toEqual([
      ids["erp v1"],
      ids["partner v1"],
    ]);
  });

  it("gives nothing for a flow that does not exist, and is for the worker only", async () => {
    const rows = await as(
      "libredi_worker",
      async (client) => (await client.query("SELECT * FROM api.worker_flow(999999)")).rows,
    );
    expect(rows).toEqual([]);
    for (const role of ["libredi_api", "libredi_connectors"]) {
      expect(
        await sqlState(() =>
          as(role, (client) => client.query("SELECT * FROM api.worker_flow($1)", [ids["flow"]])),
        ),
      ).toBe("42501");
    }
  });

  it("writes an audit entry when a message fails for its parties, with ids and the code only", async () => {
    const message = async (n: number) => {
      await pool.query(
        "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1) ON CONFLICT DO NOTHING",
        [String(n).repeat(64).slice(0, 64)],
      );
      return String(
        (
          await one(
            `INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256)
              VALUES ($1, 'inbound', $2, $3, decode($4, 'hex')) RETURNING id`,
            [ids["test"], ids["partner"], ids["flow"], String(n).repeat(64).slice(0, 64)],
          )
        )["id"],
      );
    };
    const refused = await message(1);
    const other = await message(2);
    const worker = new pg.Pool({
      connectionString: database.url,
      max: 1,
      options: "-c role=libredi_worker",
    });
    const fail = (id: string, code: string) =>
      new PgMessageStore().record(worker, id, {
        from: "received",
        to: "failed",
        at: new Date(),
        component: "worker",
        error: { code, message: "Message 1 of the file names a buyer that is not expected." },
      });
    try {
      expect(await fail(refused, "UNEXPECTED_PARTY")).toBe(true);
      expect(await fail(other, "UNT_COUNT_MISMATCH")).toBe(true);
    } finally {
      await worker.end();
    }
    const entries = (
      await pool.query(
        "SELECT actor_kind, actor, action, entity_id, details FROM api.audit_log WHERE entity_type = 'message'",
      )
    ).rows;
    expect(entries).toEqual([
      {
        actor_kind: "service",
        actor: "worker",
        action: "message.parties-refused",
        entity_id: refused,
        details: {
          transitionId: expect.any(Number),
          code: "UNEXPECTED_PARTY",
          partnerId: Number(ids["partner"]),
          flowId: Number(ids["flow"]),
          endpointId: null,
        },
      },
    ]);
  });

  it("notifies libredi_configuration when a change of configuration commits, and not before", async () => {
    const listener = new pg.Client({ connectionString: database.url });
    await listener.connect();
    const heard: string[] = [];
    listener.on("notification", (message) => {
      if (message.channel === "libredi_configuration") heard.push(message.payload ?? "");
    });
    await listener.query("LISTEN libredi_configuration");
    const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
    /** Until `count` notifications were heard, for five seconds at most. */
    const heardAll = async (count: number) => {
      for (let i = 0; i < 50 && heard.length < count; i++) await settle();
    };
    try {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE libredi_api");
        // As the api replaces a mapping of a flow: removed, then added again.
        await client.query("DELETE FROM api.flow_mappings WHERE flow_id = $1 AND position = 1", [
          ids["flow"],
        ]);
        await client.query(
          "INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id) VALUES ($1, 1, $2)",
          [ids["flow"], ids["partner v2"]],
        );
        await client.query(
          "UPDATE api.mapping_versions SET status = 'promoted', promoted_at = now() WHERE id = $1",
          [ids["partner v2"]],
        );
        await client.query("UPDATE api.flows SET updated_at = now() WHERE id = $1", [ids["flow"]]);
        await settle();
        expect(heard).toEqual([]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      await heardAll(3);
      await settle();
      // One notification per table changed, whatever the rows.
      expect(heard.sort()).toEqual(["flow_mappings", "flows", "mapping_versions"]);
      heard.length = 0;
      for (const sql of [
        "UPDATE api.endpoints SET name = 'erp-orders-2' WHERE id = $1",
        "UPDATE api.mappings SET name = 'ERP orders, new' WHERE id = $1",
      ]) {
        await pool.query(sql, [
          sql.includes("endpoints") ? ids["destination"] : ids["erp mapping"],
        ]);
      }
      await heardAll(2);
      expect(heard.sort()).toEqual(["endpoints", "mappings"]);
    } finally {
      await listener.end();
    }
  });
});
