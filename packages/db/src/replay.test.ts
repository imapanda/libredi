import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, sqlState, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * Replay and idempotent delivery (#98): a replay gives a new output linked to the one before, with
 * the mapping versions chosen; a delivery retried keeps its idempotency key.
 */

const sha = (text: string) => createHash("sha256").update(text).digest();

describe.skipIf(TEST_DATABASE_URL === "")("replay", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  const ids: Record<string, number> = {};
  let made = 0;

  const one = async (sql: string, values: unknown[] = []) =>
    (await pool.query(sql, values)).rows[0] as {
      id: unknown;
      n: unknown;
      [column: string]: unknown;
    };
  const as = async (role: string, sql: string, values: unknown[] = []) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${role}`);
      const result = await client.query(sql, values);
      await client.query("COMMIT");
      return result.rows;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };

  /** A failed message of a flow, in an environment. */
  const failedMessage = async (environment: number, flow: number): Promise<string> => {
    const content = sha(`replay ${made++}`);
    await pool.query("INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1)", [content]);
    const id = (
      await one(
        "INSERT INTO api.messages (environment_id, direction, file_sha256) VALUES ($1, 'inbound', $2) RETURNING id",
        [environment, content],
      )
    ).id as string;
    await pool.query(
      "SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, $2, NULL, '{\"code\": \"X\"}')",
      [id, flow],
    );
    return id;
  };

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    pool = new pg.Pool({ connectionString: database.url, max: 4 });
    ids["test"] = Number(
      (await one("INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id"))
        .id,
    );
    ids["prod"] = Number(
      (
        await one(
          "INSERT INTO api.environments (key, name, is_production) VALUES ('production', 'Production', true) RETURNING id",
        )
      ).id,
    );
    ids["partner"] = Number(
      (await one("INSERT INTO api.partners (name) VALUES ('Sample Retail') RETURNING id")).id,
    );
    for (const name of ["orders", "erp"]) {
      ids[name] = Number(
        (await one("INSERT INTO api.mappings (name) VALUES ($1) RETURNING id", [name])).id,
      );
      for (const [version, status] of [
        [1, "promoted"],
        [2, "promoted"],
        [3, "draft"],
      ] as const) {
        ids[`${name}${version}`] = Number(
          (
            await one(
              "INSERT INTO api.mapping_versions (mapping_id, version, document, sha256, status, promoted_at) VALUES ($1, $2, '{}', $3, $4, $5) RETURNING id",
              [
                ids[name],
                version,
                sha(`${name}${version}`),
                status,
                status === "draft" ? null : new Date(),
              ],
            )
          ).id,
        );
      }
    }
    for (const environment of ["test", "prod"]) {
      const flow = Number(
        (
          await one(
            "INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version) VALUES ($1, $2, 'orders', 'inbound', 'ORDERS', 'D.96A') RETURNING id",
            [ids[environment], ids["partner"]],
          )
        ).id,
      );
      ids[`flow-${environment}`] = flow;
      await pool.query("INSERT INTO api.flow_mappings VALUES ($1, 1, $2), ($1, 2, $3)", [
        flow,
        ids["orders1"],
        ids["erp1"],
      ]);
    }
    ids["endpoint"] = Number(
      (
        await one(
          "INSERT INTO api.endpoints (environment_id, name, kind) VALUES ($1, 'ERP folder', 'local-folder') RETURNING id",
          [ids["test"]],
        )
      ).id,
    );
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  it("numbers the outputs of a message, each linked to the one before, with its own key", async () => {
    const message = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    await pool.query("INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1)", [
      sha("orders.csv"),
    ]);
    const files = [{ sha256: sha("orders.csv").toString("hex"), fileName: "orders.csv" }];
    const first = (
      await as("libredi_worker", "SELECT * FROM api.record_output($1, $2, $3)", [
        message,
        [ids["orders1"], ids["erp1"]],
        JSON.stringify(files),
      ])
    )[0];
    const second = (
      await as("libredi_worker", "SELECT * FROM api.record_output($1, $2, $3)", [
        message,
        [ids["orders2"], ids["erp1"]],
        JSON.stringify(files),
      ])
    )[0];
    expect([first?.version, second?.version]).toEqual([1, 2]);
    expect(first?.idempotency_key).not.toBe(second?.idempotency_key);
    expect(
      await one("SELECT replay_of FROM api.outputs WHERE id = $1", [second?.output_id]),
    ).toEqual({ replay_of: first?.output_id });
  });

  it("gives a delivery retried the same idempotency key, and says when it was delivered already", async () => {
    const message = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    await pool.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1) ON CONFLICT DO NOTHING",
      [sha("orders.csv")],
    );
    const output = (
      await as("libredi_worker", "SELECT * FROM api.record_output($1, $2, $3)", [
        message,
        [ids["orders1"], ids["erp1"]],
        JSON.stringify([{ sha256: sha("orders.csv").toString("hex"), fileName: "orders.csv" }]),
      ])
    )[0];
    const attempt = (delivered: boolean) =>
      as("libredi_worker", "SELECT * FROM api.record_delivery($1, $2, $3)", [
        output?.output_id,
        ids["endpoint"],
        delivered,
      ]).then((rows) => rows[0]);
    const timedOut = await attempt(false);
    const retried = await attempt(true);
    const again = await attempt(true);
    expect(timedOut).toEqual({
      idempotency_key: output?.idempotency_key,
      attempts: 1,
      already_delivered: false,
    });
    expect(retried).toEqual({
      idempotency_key: output?.idempotency_key,
      attempts: 2,
      already_delivered: false,
    });
    expect(again).toMatchObject({
      idempotency_key: output?.idempotency_key,
      already_delivered: true,
    });
  });

  it("replays a failed message with the versions chosen, and records who asked", async () => {
    const message = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    await as(
      "libredi_api",
      "SELECT api.replay_message($1, 'user', 'ana', $2, 'unit fixed in v2')",
      [message, [ids["orders2"], ids["erp1"]]],
    );
    expect(await one("SELECT state, error FROM api.messages WHERE id = $1", [message])).toEqual({
      state: "received",
      error: null,
    });
    expect(
      await one(
        "SELECT to_state, mapping_version_ids, detail FROM api.transitions WHERE message_id = $1 ORDER BY id DESC LIMIT 1",
        [message],
      ),
    ).toEqual({
      to_state: "received",
      mapping_version_ids: [String(ids["orders2"]), String(ids["erp1"])],
      detail: { replay: true, reason: "unit fixed in v2" },
    });
    expect(
      await one("SELECT actor, action, entity_id FROM api.audit_log WHERE entity_id = $1", [
        message,
      ]),
    ).toEqual({
      actor: "ana",
      action: "message.replay",
      entity_id: message,
    });
  });

  it.each([
    [
      "versions in the wrong order",
      (v: Record<string, number>) => [v["erp1"], v["orders1"]],
      "test",
      "is not a version of the mapping at position 1",
    ],
    [
      "too few versions",
      (v: Record<string, number>) => [v["orders1"]],
      "test",
      "runs 2 mappings, not 1",
    ],
    [
      "a version that does not exist",
      () => [999_999, 1],
      "test",
      "is not a version of the mapping at position 1",
    ],
    [
      "a draft in production",
      (v: Record<string, number>) => [v["orders3"], v["erp1"]],
      "prod",
      "is a draft: production replays with promoted versions",
    ],
  ])("refuses %s", async (_label, versions, environment, message) => {
    const id = await failedMessage(
      ids[environment] as number,
      ids[`flow-${environment}`] as number,
    );
    await expect(
      as("libredi_api", "SELECT api.replay_message($1, 'user', 'ana', $2, 'try')", [
        id,
        versions(ids),
      ]),
    ).rejects.toThrow(message);
    expect(await one("SELECT state FROM api.messages WHERE id = $1", [id])).toEqual({
      state: "failed",
    });
  });

  it("allows a draft in test, refuses a message that has not failed, and is the api's", async () => {
    const id = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    expect(
      await sqlState(() =>
        as("libredi_worker", "SELECT api.replay_message($1, 'user', 'ana', $2, 'x')", [
          id,
          [ids["orders1"], ids["erp1"]],
        ]),
      ),
    ).toBe("42501");
    await as("libredi_api", "SELECT api.replay_message($1, 'user', 'ana', $2, 'try the draft')", [
      id,
      [ids["orders3"], ids["erp1"]],
    ]);
    expect(
      await sqlState(() =>
        as("libredi_api", "SELECT api.replay_message($1, 'user', 'ana', $2, 'twice')", [
          id,
          [ids["orders1"], ids["erp1"]],
        ]),
      ),
    ).toBe("40001");
  });

  it("sends the job of the replay when that move sends one", async () => {
    const owner = await pool.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE libredi_owner");
      await owner.query("SELECT pgmq.create('intake')");
      await owner.query("INSERT INTO api.enqueuing_moves VALUES ('failed', 'received', 'intake')");
      await owner.query("COMMIT");
    } finally {
      owner.release();
    }
    const id = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    const versions = [ids["orders1"], ids["erp1"]];
    await expect(
      as("libredi_api", "SELECT api.replay_message($1, 'user', 'ana', $2, 'no job')", [
        id,
        versions,
      ]),
    ).rejects.toThrow("a replay sends a job to intake");
    const job = {
      type: "message.parse",
      version: 1,
      messageId: id,
      environment: "test",
      enqueuedAt: "2030-10-15T08:30:00Z",
      payload: {},
    };
    await as("libredi_api", "SELECT api.replay_message($1, 'user', 'ana', $2, 'with job', $3)", [
      id,
      versions,
      job,
    ]);
    expect((await one("SELECT count(*)::int AS n FROM pgmq.q_intake")).n).toBe(1);
    await pool.query("DELETE FROM api.enqueuing_moves WHERE queue = 'intake'");
  });
});
