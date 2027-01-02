import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, sqlState, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * Replay and idempotent delivery (#98): a replay is a new message linked to the original, with the
 * mapping versions chosen; outputs are numbered and linked; a delivery retried keeps its key.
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
    const id = await receivedMessage(environment);
    await pool.query(
      "SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, $2, NULL, '{\"code\": \"X\"}')",
      [id, flow],
    );
    return id;
  };

  /** A message just received, with a file of its own. */
  const receivedMessage = async (environment: number, direction = "inbound"): Promise<string> => {
    const content = sha(`replay ${made++}`);
    await pool.query("INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1)", [content]);
    return (
      await one(
        "INSERT INTO api.messages (environment_id, direction, file_sha256, file_name) VALUES ($1, $2, $3, 'orders.edi') RETURNING id",
        [environment, direction, content],
      )
    ).id as string;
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
    for (const environment of ["test", "prod"]) {
      ids[`partner-${environment}`] = Number(
        (
          await one(
            "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
            [ids[environment]],
          )
        ).id,
      );
    }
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
            [ids[environment], ids[`partner-${environment}`]],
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
      await as("libredi_owner", "SELECT * FROM api.record_output($1, $2, $3)", [
        message,
        [ids["orders1"], ids["erp1"]],
        JSON.stringify(files),
      ])
    )[0];
    const second = (
      await as("libredi_owner", "SELECT * FROM api.record_output($1, $2, $3)", [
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
      await as("libredi_owner", "SELECT * FROM api.record_output($1, $2, $3)", [
        message,
        [ids["orders1"], ids["erp1"]],
        JSON.stringify([{ sha256: sha("orders.csv").toString("hex"), fileName: "orders.csv" }]),
      ])
    )[0];
    const attempt = (delivered: boolean) =>
      as("libredi_owner", "SELECT * FROM api.record_delivery($1, $2, $3)", [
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

  const replay = (id: string, versions: unknown[], reason = "try", role = "libredi_api") =>
    as(role, "SELECT api.replay_message($1, 'user', 'ana', $2, $3) AS id", [id, versions, reason]);
  const replays = async (id: string) =>
    Number((await one("SELECT count(*)::int AS n FROM api.messages WHERE replay_of = $1", [id])).n);

  it("records a replay in the name of who asked, never of a service", async () => {
    const original = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    await expect(
      as("libredi_api", "SELECT api.replay_message($1, 'service', 'worker', $2, 'try') AS id", [
        original,
        [ids["orders2"], ids["erp1"]],
      ]),
    ).rejects.toThrow(/audit_log_replay_author/);
    expect(await replays(original)).toBe(0);
  });

  it("replays a message as a new message linked to it, with the versions chosen, and records who asked", async () => {
    const original = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    const [row] = await replay(original, [ids["orders2"], ids["erp1"]], "unit fixed in v2");
    const id = row?.id as string;
    expect(id).not.toBe(original);
    const before = await one(
      "SELECT environment_id, direction, partner_id, flow_id, endpoint_id, file_sha256, file_name FROM api.messages WHERE id = $1",
      [original],
    );
    expect(
      await one(
        "SELECT environment_id, direction, partner_id, flow_id, endpoint_id, file_sha256, file_name FROM api.messages WHERE id = $1",
        [id],
      ),
    ).toEqual(before);
    expect(
      await one(
        "SELECT state, error, replay_of, replay_mapping_version_ids FROM api.messages WHERE id = $1",
        [id],
      ),
    ).toEqual({
      state: "received",
      error: null,
      replay_of: original,
      replay_mapping_version_ids: [String(ids["orders2"]), String(ids["erp1"])],
    });
    // The original keeps its state, its error and its history.
    expect(await one("SELECT state, error FROM api.messages WHERE id = $1", [original])).toEqual({
      state: "failed",
      error: { code: "X" },
    });
    expect(
      (
        await one("SELECT count(*)::int AS n FROM api.transitions WHERE message_id = $1", [
          original,
        ])
      ).n,
    ).toBe(1);
    expect(
      await one(
        "SELECT actor, action, entity_id, details FROM api.audit_log WHERE entity_id = $1",
        [original],
      ),
    ).toEqual({
      actor: "ana",
      action: "message.replay",
      entity_id: original,
      details: {
        replayId: id,
        mappingVersionIds: [ids["orders2"], ids["erp1"]],
        reason: "unit fixed in v2",
      },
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
    await expect(replay(id, versions(ids))).rejects.toThrow(message);
    expect(await replays(id)).toBe(0);
  });

  it("allows a draft in test and a second replay, refuses a message in progress, and is the api's", async () => {
    const id = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    expect(
      await sqlState(() => replay(id, [ids["orders1"], ids["erp1"]], "x", "libredi_worker")),
    ).toBe("42501");
    await replay(id, [ids["orders3"], ids["erp1"]], "try the draft");
    await replay(id, [ids["orders1"], ids["erp1"]], "and again");
    expect(await replays(id)).toBe(2);
    // A message still in progress is not replayed: it has not finished.
    const inProgress = await receivedMessage(ids["test"] as number);
    expect(await sqlState(() => replay(inProgress, [ids["orders1"], ids["erp1"]]))).toBe("55000");
  });

  it("replays a message that had no flow with the one given, of its partner only (#680)", async () => {
    const test = ids["test"] as number;
    const stuck = async (code: string) => {
      const id = await receivedMessage(test);
      await pool.query("UPDATE api.messages SET partner_id = $2 WHERE id = $1", [
        id,
        ids["partner-test"],
      ]);
      await pool.query(
        "SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, NULL, NULL, $2)",
        [id, { code }],
      );
      return id;
    };
    const given = (id: string, versions: unknown[] | null, flow: unknown) =>
      as("libredi_api", "SELECT api.replay_message($1, 'token', 'x', $2, NULL, NULL, $3) AS id", [
        id,
        versions,
        flow,
      ]);
    const id = await stuck("FLOW_NOT_CONFIGURED");
    const versions = [ids["orders1"], ids["erp1"]];
    await expect(given(id, versions, null)).rejects.toThrow("has no flow: name the one");
    await expect(given(id, versions, ids["flow-prod"])).rejects.toThrow("is not one that could");
    await expect(given(id, [ids["orders1"]], ids["flow-test"])).rejects.toThrow("runs 2 mappings");
    const [row] = await given(id, versions, ids["flow-test"]);
    expect(
      await one(
        "SELECT flow_id, partner_id, replay_mapping_version_ids FROM api.messages WHERE id = $1",
        [row?.id],
      ),
    ).toEqual({
      flow_id: String(ids["flow-test"]),
      partner_id: String(ids["partner-test"]),
      replay_mapping_version_ids: versions.map(String),
    });
    expect(
      (await one("SELECT details FROM api.audit_log WHERE entity_id = $1", [id]))["details"],
    ).toMatchObject({ flowId: ids["flow-test"] });
    // A message that has its flow keeps it.
    const own = await failedMessage(test, ids["flow-test"] as number);
    await expect(given(own, versions, ids["flow-prod"])).rejects.toThrow("not of flow");

    const contrl = await stuck("CONTRL_INVALID");
    await expect(given(contrl, versions, null)).rejects.toThrow("runs 0 mappings, not 2");
    const [read] = await given(contrl, null, null);
    expect(
      await one("SELECT flow_id, replay_mapping_version_ids FROM api.messages WHERE id = $1", [
        read?.id,
      ]),
    ).toEqual({ flow_id: null, replay_mapping_version_ids: null });
  });

  it("replays a duplicate whose bytes are not its original's (#680)", async () => {
    const test = ids["test"] as number;
    const original = await failedMessage(test, ids["flow-test"] as number);
    const duplicate = async () => {
      const id = await receivedMessage(test);
      await pool.query(
        "SELECT api.record_transition($1, 'received', 'duplicate', 'worker', NULL, $2, NULL, NULL, $3)",
        [id, ids["flow-test"], original],
      );
      return id;
    };
    const versions = [ids["orders1"], ids["erp1"]];
    const other = await duplicate();
    // As the api of the release before asks: it knows no duplicate to replay.
    await expect(replay(other, versions)).rejects.toThrow(
      `message ${other} is a duplicate of message ${original}: it is replayed once`,
    );
    const looked = (id: string) =>
      as(
        "libredi_api",
        "SELECT api.replay_message($1, 'token', 'x', $2, NULL, NULL, NULL, true) AS id",
        [id, versions],
      );
    const [row] = await looked(other);
    expect(
      await one("SELECT state, duplicate_of, replay_of FROM api.messages WHERE id = $1", [row?.id]),
    ).toEqual({ state: "received", duplicate_of: null, replay_of: other });
    // The worker processes it: its references, claimed by the original, are not found again.
    const claim = (id: unknown) =>
      as("libredi_worker", "SELECT * FROM api.worker_claim_interchanges($1, $2::jsonb)", [
        id,
        JSON.stringify([
          {
            senderId: "SHOP",
            senderQualifier: "14",
            recipientId: "US",
            recipientQualifier: "14",
            reference: "1",
          },
        ]),
      ]);
    const first = await receivedMessage(test);
    expect(await claim(first)).toEqual([]);
    expect(await claim(await receivedMessage(test))).toHaveLength(1);
    expect(await claim(row?.id)).toEqual([]);
    expect(
      await one("SELECT replay FROM api.interchanges WHERE message_id = $1", [row?.id]),
    ).toEqual({ replay: true });
    const copy = await duplicate();
    await pool.query(
      "UPDATE api.messages m SET file_sha256 = o.file_sha256 FROM api.messages o WHERE m.id = $1 AND o.id = $2",
      [copy, original],
    );
    await expect(looked(copy)).rejects.toThrow(`is a copy of message ${original}`);
  });

  it("leaves the interchanges of an inbound replay out of the reference key, not those of an outbound one", async () => {
    const interchange = (message: string, direction: string) =>
      pool.query(
        "INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id, recipient_id, control_reference) VALUES ($1, 1, $2, $3, 'SENDER', 'RECIPIENT', $4)",
        [message, ids["test"], direction, `REF${direction}`],
      );
    for (const direction of ["inbound", "outbound"]) {
      const original = await receivedMessage(ids["test"] as number, direction);
      await interchange(original, direction);
      await pool.query(
        "SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, $2, NULL, '{\"code\": \"X\"}')",
        [original, ids["flow-test"]],
      );
      const [row] = await replay(original, [ids["orders1"], ids["erp1"]]);
      const result = await sqlState(() => interchange(row?.id as string, direction));
      // Inbound: the partner's reference again. Outbound: a reference used twice is refused.
      expect(result).toBe(direction === "inbound" ? null : "23505");
    }
    // The mark comes from the message, whatever the caller says.
    expect(
      (
        await one(
          "SELECT count(*)::int AS n FROM api.interchanges WHERE replay AND sender_id = 'SENDER'",
        )
      ).n,
    ).toBe(1);
  });

  it("lets the late result of a delivery move a failed message to delivered, and clears its error", async () => {
    const id = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    await pool.query("SELECT api.record_transition($1, 'failed', 'delivered', 'worker')", [id]);
    expect(await one("SELECT state, error FROM api.messages WHERE id = $1", [id])).toEqual({
      state: "delivered",
      error: null,
    });
    // Traced in the audit log, whoever made the move.
    const entry = await one(
      "SELECT environment_id, actor_kind, actor, action, entity_type, details FROM api.audit_log WHERE entity_id = $1",
      [id],
    );
    expect(entry).toMatchObject({
      environment_id: ids["test"],
      actor_kind: "service",
      actor: "worker",
      action: "message.late-delivery",
      entity_type: "message",
    });
    expect(Object.keys(entry["details"] as object).sort()).toEqual(["failedAt", "transitionId"]);
    // A failed message no longer goes back to received: it is replayed as a new message.
    const other = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    expect(
      await sqlState(() =>
        pool.query("SELECT api.record_transition($1, 'failed', 'received', 'api')", [other]),
      ),
    ).toBe("23503");
  });

  it("makes one replay of a request repeated with its Idempotency-Key, and refuses the key for another message", async () => {
    const original = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    const versions = [ids["orders1"], ids["erp1"]];
    const keyed = (id: string, key: string) =>
      as("libredi_api", "SELECT api.replay_message($1, 'user', 'ana', $2, 'retry', $3) AS id", [
        id,
        versions,
        key,
      ]);
    const [first] = await keyed(original, "replay-click-1");
    const [again] = await keyed(original, "replay-click-1");
    expect(again?.id).toBe(first?.id);
    // Two requests at the same moment: still one replay.
    const both = await Promise.all([
      keyed(original, "replay-click-2"),
      keyed(original, "replay-click-2"),
    ]);
    expect(both[0]?.[0]?.id).toBe(both[1]?.[0]?.id);
    expect(await replays(original)).toBe(2);
    expect(
      (
        await one(
          "SELECT count(*)::int AS n FROM api.audit_log WHERE action = 'message.replay' AND entity_id = $1",
          [original],
        )
      ).n,
    ).toBe(2);
    const other = await failedMessage(ids["test"] as number, ids["flow-test"] as number);
    expect(await sqlState(() => keyed(other, "replay-click-1"))).toBe("23505");
    // Without a key, each request is a replay of its own.
    await replay(original, versions);
    expect(await replays(original)).toBe(3);
  });

  it("lets a partner's CONTRL, once read, end acknowledged", async () => {
    const id = await receivedMessage(ids["test"] as number);
    for (const [from, to] of [
      ["received", "parsed"],
      ["parsed", "validated"],
      ["validated", "acknowledged"],
    ]) {
      await pool.query("SELECT api.record_transition($1, $2, $3, 'worker')", [id, from, to]);
    }
    expect((await one("SELECT state FROM api.messages WHERE id = $1", [id]))["state"]).toBe(
      "acknowledged",
    );
  });
});
