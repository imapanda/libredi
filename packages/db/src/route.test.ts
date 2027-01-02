import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { PgMessageStore } from "./stores/messages.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * The flow of an inbound file is the one that reads its message (#679): api.worker_route_message,
 * as the worker calls it. Skipped without LIBREDI_TEST_DATABASE_URL.
 */

describe.skipIf(TEST_DATABASE_URL === "")("the flow of an inbound file", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  const store = new PgMessageStore();
  const ids: Record<string, string> = {};
  let files = 0;
  const one = async (sql: string, values: unknown[]) =>
    (await pool.query<{ id: string | null }>(sql, values)).rows[0]?.id ?? null;

  const flow = async (
    partner: string,
    type: string,
    fields: {
      version?: string;
      code?: string;
      source?: string | null;
      enabled?: boolean;
      direction?: string;
      syntax?: string;
    } = {},
  ) =>
    (await one(
      `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type,
          message_version, association_code, source_endpoint_id, enabled, syntax)
        VALUES ($1, $2, $3, $8, $3, $4, $5, $6, $7, $9) RETURNING id::text AS id`,
      [
        ids["test"],
        partner,
        type,
        fields.version ?? "D96A",
        fields.code ?? "",
        fields.source === undefined ? ids["drop"] : fields.source,
        fields.enabled ?? true,
        fields.direction ?? "inbound",
        fields.syntax ?? "edifact",
      ],
    )) as string;
  const message = async (
    partner: string | null,
    flowId: string | null,
    fields: { endpoint?: string | null; direction?: string; replayOf?: string } = {},
  ) => {
    const file = createHash("sha256").update(`file ${files++}`).digest();
    await pool.query("INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1)", [file]);
    return (await one(
      `INSERT INTO api.messages (environment_id, direction, partner_id, endpoint_id, flow_id,
          file_sha256, replay_of)
        VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        ids["test"],
        fields.direction ?? "inbound",
        partner,
        fields.endpoint === undefined ? ids["drop"] : fields.endpoint,
        flowId,
        file,
        fields.replayOf ?? null,
      ],
    )) as string;
  };
  /** What the worker gets, in its role, and what the message keeps. */
  const routed = async (id: string, type: string, version = "D96A", association = "") => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE libredi_worker");
      const flowId = await store.route(client, id, { type, version, association });
      await client.query("COMMIT");
      expect(
        (await one("SELECT flow_id::text AS id FROM api.messages WHERE id = $1", [id])) ?? "",
      ).toBe(flowId);
      return flowId;
    } finally {
      client.release();
    }
  };
  const partner = async (name: string) =>
    (await one(
      "INSERT INTO api.partners (environment_id, name) VALUES ($1, $2) RETURNING id::text AS id",
      [ids["test"], name],
    )) as string;
  const endpoint = async (name: string) =>
    (await one(
      "INSERT INTO api.endpoints (environment_id, name, kind) VALUES ($1, $2, 'local-folder') RETURNING id::text AS id",
      [ids["test"], name],
    )) as string;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    pool = new pg.Pool({ connectionString: database.url, max: 4 });
    ids["test"] = (await one(
      "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id::text AS id",
      [],
    )) as string;
    ids["drop"] = await endpoint("drop");
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  it("is the one of its type and version, whichever the intake gave it", async () => {
    const shop = await partner("Shop");
    const orders = await flow(shop, "ORDERS");
    const invoices = await flow(shop, "INVOIC", { version: "D.01B" });
    for (const given of [orders, invoices, null]) {
      expect(await routed(await message(shop, given), "ORDERS")).toBe(orders);
      expect(await routed(await message(shop, given), "INVOIC", "D01B")).toBe(invoices);
    }
    // None reads it: the flow it has says what it reads instead.
    expect(await routed(await message(shop, orders), "DESADV")).toBe(orders);
    expect(await routed(await message(shop, orders), "INVOIC", "D96A")).toBe(orders);
    expect(await routed(await message(shop, null), "DESADV")).toBe("");
  });

  it("is an enabled one, of its partner, that takes the files of its endpoint or of any", async () => {
    const shop = await partner("Another shop");
    const elsewhere = await endpoint("elsewhere");
    const first = await flow(shop, "INVOIC");
    await flow(shop, "ORDERS", { enabled: false });
    await flow(shop, "DESADV", { source: elsewhere });
    await flow(await partner("A third"), "PRICAT");
    await flow(shop, "INVRPT", { direction: "outbound" });
    await flow(shop, "SLSRPT", { syntax: "x12" });
    const anywhere = await flow(shop, "RECADV", { source: null });
    for (const type of ["ORDERS", "DESADV", "PRICAT", "INVRPT", "SLSRPT"]) {
      expect(await routed(await message(shop, first), type), type).toBe(first);
    }
    expect(await routed(await message(shop, first), "RECADV")).toBe(anywhere);
    // Sent to the api by the partner itself, through no endpoint.
    expect(await routed(await message(shop, null, { endpoint: null }), "INVOIC")).toBe(first);
  });

  it("is the one of its association assigned code, when several read its type", async () => {
    const shop = await partner("Shop of codes");
    const [eight, nine] = [
      await flow(shop, "INVOIC", { code: "EAN008" }),
      await flow(shop, "INVOIC", { code: "EAN009" }),
    ];
    expect(await routed(await message(shop, eight), "INVOIC", "D96A", "EAN009")).toBe(nine);
    expect(await routed(await message(shop, nine), "INVOIC", "D96A", "EAN008")).toBe(eight);
    // Neither is for it: no guess.
    expect(await routed(await message(shop, nine), "INVOIC", "D96A", "EAN010")).toBe(nine);
    expect(await routed(await message(shop, null), "INVOIC", "D96A", "EAN010")).toBe("");
    const any = await flow(shop, "INVOIC");
    expect(await routed(await message(shop, nine), "INVOIC", "D96A", "EAN010")).toBe(any);
    // Written as its trade writes it: the German energy market has codes with dots and lower case.
    const energy = await flow(shop, "UTILMD", { version: "D.11A", code: "2.8e" });
    await flow(shop, "UTILMD", { version: "D.11A", code: "S1.1" });
    expect(await routed(await message(shop, nine), "UTILMD", "D11A", "2.8e")).toBe(energy);
    // The only flow of a type reads it whatever its code, as before.
    const only = await flow(shop, "ORDERS", { code: "EAN008" });
    expect(await routed(await message(shop, null), "ORDERS", "D96A", "")).toBe(only);
  });

  it("stays the one the message has, of two that read it as well", async () => {
    const shop = await partner("Shop of two spellings");
    const flows = [await flow(shop, "ORDERS"), await flow(shop, "ORDERS", { version: "D.96A" })];
    for (const given of flows) {
      expect(await routed(await message(shop, given), "ORDERS")).toBe(given);
    }
  });

  it("is given once to a job delivered twice at the same moment", async () => {
    const shop = await partner("Shop of two workers");
    const invoices = await flow(shop, "INVOIC");
    const orders = await flow(shop, "ORDERS");
    const id = await message(shop, invoices);
    const first = await pool.connect();
    try {
      await first.query("BEGIN");
      const read = { type: "ORDERS", version: "D96A", association: "" };
      expect(await store.route(first, id, read)).toBe(orders);
      await first.query(
        "SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, NULL, NULL, '{\"code\": \"X\"}')",
        [id],
      );
      // The second waits for the first, then finds the message past its reception.
      const second = routed(id, "INVOIC");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await first.query("COMMIT");
      expect(await second).toBe(orders);
    } finally {
      first.release();
    }
  });

  it("is not changed for a replay, a file of the ERP, or a message past its reception", async () => {
    const shop = await partner("Shop of replays");
    const orders = await flow(shop, "ORDERS");
    const invoices = await flow(shop, "INVOIC");
    const original = await message(shop, invoices);
    const replay = await message(shop, invoices, { replayOf: original });
    expect(await routed(replay, "ORDERS")).toBe(invoices);
    // Nor once retention removed what it repeats, and its link with it (0041).
    const old = await message(shop, invoices);
    const kept = await message(shop, invoices, { replayOf: old });
    await pool.query("DELETE FROM api.messages WHERE id = $1", [old]);
    expect(await routed(kept, "ORDERS")).toBe(invoices);
    const fromErp = await message(shop, invoices, { direction: "outbound" });
    expect(await routed(fromErp, "ORDERS")).toBe(invoices);
    const done = await message(shop, invoices);
    await pool.query("SELECT api.record_transition($1, 'received', 'parsed', 'worker')", [done]);
    expect(await routed(done, "ORDERS")).toBe(invoices);
    expect(await routed(original, "ORDERS")).toBe(orders);
  });
});
