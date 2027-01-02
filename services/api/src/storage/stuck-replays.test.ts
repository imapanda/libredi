import { TEST_DATABASE_URL } from "@libredi/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestApi, type TestApi } from "./testing.ts";

/*
 * The messages that the docs say to replay, and that nothing could (#680): the api as server.ts
 * wires it, on PostgreSQL. Skipped without LIBREDI_TEST_DATABASE_URL.
 */

const t = "/environments/test";

describe.skipIf(TEST_DATABASE_URL === "")("a replay, on PostgreSQL", () => {
  let api: TestApi;
  let mapping = "";
  let keys = 0;
  const made = async (path: string, body: unknown): Promise<string> => {
    const answer = await api.call("POST", path, body);
    expect(answer.status, `${path}: ${JSON.stringify(answer.body)}`).toBe(201);
    return answer.body.id;
  };
  const partner = (name: string) => made(`${t}/partners`, { name });
  const flow = (partnerId: string, name: string, messageType: string) =>
    made(`${t}/flows`, {
      partnerId,
      name,
      direction: "inbound",
      messageType,
      messageVersion: "D96A",
      mappings: [{ mappingId: mapping, version: 1 }],
    });
  const receive = (partnerId: string, text: string) =>
    made(`/messages?environment=test&partnerId=${partnerId}`, new TextEncoder().encode(text));
  const failed = (id: string, code: string) =>
    api.owner.query(
      "SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, NULL, NULL, $2)",
      [id, { code, message: "fictitious" }],
    );
  const replay = (id: string, body: object = {}) =>
    api.call("POST", `${t}/messages/${id}/replay`, body, { "idempotency-key": `stuck-${++keys}` });
  const row = async (id: string) =>
    (
      await api.owner.query(
        `SELECT flow_id::text AS flow, partner_id::text AS partner, state,
            replay_mapping_version_ids AS versions
          FROM api.messages WHERE id = $1`,
        [id],
      )
    ).rows[0];

  beforeAll(async () => {
    api = await startTestApi();
    mapping = await made("/mappings", { name: "orders" });
    await api.call("POST", `/mappings/${mapping}/versions`, {
      document: {
        formatVersion: 1,
        name: "orders",
        version: 1,
        flow: {
          direction: "inbound",
          message: { syntax: "edifact", type: "ORDERS", version: "D.96A" },
          canonical: { documentType: "order", schemaVersion: 1 },
        },
        fields: { number: { expression: "documentNumber" } },
        fixtures: [{ name: "one", input: {}, expected: {} }],
      },
    });
  });
  afterAll(() => api?.close());

  it("runs the flow that came after the file, or the one that is named among several", async () => {
    const retail = await partner("Retail");
    const early = await receive(retail, "UNB+EARLY'");
    await failed(early, "FLOW_NOT_CONFIGURED");
    expect(await replay(early)).toMatchObject({
      status: 422,
      body: { detail: expect.stringMatching(/^No flow handles this message/) },
    });
    const orders = await flow(retail, "Orders", "ORDERS");
    const first = await replay(early);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(await row(first.body.id)).toMatchObject({ flow: orders, partner: retail });
    expect((await row(first.body.id)).versions).toHaveLength(1);
    expect((await row(early)).flow).toBeNull();

    const second = await receive(retail, "UNB+SECOND'");
    await api.owner.query("UPDATE api.messages SET flow_id = NULL WHERE id = $1", [second]);
    await failed(second, "FLOW_NOT_CONFIGURED");
    const invoices = await flow(retail, "Invoices", "INVOIC");
    expect(await replay(second)).toMatchObject({ status: 422, body: { code: "FLOW_AMBIGUOUS" } });
    // Of another partner, or disabled: not one that could handle it.
    const elsewhere = await flow(await partner("Other"), "Orders", "ORDERS");
    const off = await flow(retail, "Off", "DESADV");
    await api.call("PATCH", `${t}/flows/${off}`, { enabled: false });
    for (const flowId of [elsewhere, off]) {
      expect((await replay(second, { flowId })).status, flowId).toBe(422);
      // The database holds the rule too.
      await expect(
        api.owner.query(
          "SELECT api.replay_message($1, 'token', 'x', NULL, NULL, NULL, $2::bigint)",
          [second, flowId],
        ),
      ).rejects.toThrow(`flow ${flowId} is not one that could handle message ${second}`);
    }
    const named = await replay(second, { flowId: invoices });
    expect(named.status, JSON.stringify(named.body)).toBe(201);
    expect((await row(named.body.id)).flow).toBe(invoices);
  });

  it("of an acknowledgement that could not be read needs no flow, and nothing else goes without", async () => {
    const supplier = await partner("Supplier");
    const contrl = await receive(supplier, "UNB+CONTRL'");
    await failed(contrl, "CONTRL_SENDER_AMBIGUOUS");
    const answer = await replay(contrl);
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    expect(await row(answer.body.id)).toEqual({
      flow: null,
      partner: supplier,
      state: "received",
      versions: null,
    });
    const stopped = await receive(supplier, "UNB+STOPPED'");
    await failed(stopped, "PROCESSING_STOPPED");
    expect((await replay(stopped)).status).toBe(201);
    const order = await receive(supplier, "UNB+ORDER'");
    await failed(order, "FLOW_NOT_CONFIGURED");
    await expect(
      api.owner.query("SELECT api.replay_message($1, 'token', 'x', NULL, NULL)", [order]),
    ).rejects.toThrow(`message ${order} has no flow: name the one that handles it`);
  });

  it("of a duplicate is made for other bytes, when it is asked for, and not for the same", async () => {
    const shop = await partner("Shop");
    const shopFlow = await flow(shop, "Orders", "ORDERS");
    const original = await receive(shop, "UNB+1'");
    const copy = await receive(shop, "UNB+1'");
    // The worker found the reference of its interchange in the first message.
    const reused = await receive(shop, "UNB+1 with new orders'");
    await api.owner.query(
      "SELECT api.record_transition($1, 'received', 'duplicate', 'worker', NULL, NULL, NULL, NULL, $2)",
      [reused, original],
    );
    expect((await row(copy)).state).toBe("duplicate");
    expect(await replay(copy, { newOrders: true })).toMatchObject({
      status: 409,
      body: { detail: expect.stringContaining(`copy of message ${original}`) },
    });
    expect(await replay(reused)).toMatchObject({
      status: 409,
      body: { code: "DUPLICATE_TO_CONFIRM", detail: expect.stringContaining(original) },
    });
    const made = await replay(reused, { newOrders: true });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({ state: "received", duplicateOf: null, replayOf: reused });
    expect((await row(made.body.id)).flow).toBe(shopFlow);
    // The first message, which a mapping fails after that, does not go after its copy either.
    await failed(original, "MAPPING_FAILED");
    expect((await replay(original)).body).toMatchObject({
      code: "WOULD_DELIVER_AGAIN",
      detail: expect.stringContaining(
        `Message ${made.body.id}, whose interchanges have the same references, is received`,
      ),
    });
    // On its way: it is not sent beside its replay without a word either.
    expect((await replay(reused, { newOrders: true })).body.code).toBe("WOULD_DELIVER_AGAIN");
  });
});
