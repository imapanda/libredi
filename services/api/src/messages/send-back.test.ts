import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { ConfigurationService } from "../configuration/service.ts";
import { IntakeService } from "./intake.ts";
import { MemoryProcessingQueue } from "./ports.ts";
import { MemoryMessageRepository, type StoredMessage } from "./repository.ts";

// Sending back a message whose processing stopped (#439): a replay with the versions its flow
// runs now, when the person does not choose them.

// A fictitious mapping: what a replay may name.
const DOCUMENT = {
  formatVersion: 1,
  name: "Order to ERP",
  version: 1,
  flow: {
    direction: "inbound",
    message: { syntax: "edifact", type: "ORDERS", version: "D.96A" },
    canonical: { documentType: "order", schemaVersion: 1 },
  },
  fields: { number: { expression: "documentNumber", confidence: "high" } },
  fixtures: [{ name: "one", input: { documentNumber: "PO-1" }, expected: { number: "PO-1" } }],
};

const message = (fields: Partial<StoredMessage>): StoredMessage => ({
  id: "01900000-0000-7000-8000-000000000001",
  environment: "test",
  direction: "inbound",
  partnerId: "partner-1",
  endpointId: "endpoint-1",
  fileSha256: "a".repeat(64),
  fileName: "orders.edi",
  size: 120,
  state: "failed",
  duplicateOf: null,
  replayOf: null,
  receivedAt: new Date("2030-10-15T08:00:00Z"),
  ...fields,
});

const FAILED = "01900000-0000-7000-8000-000000000001";
const DELIVERED = "01900000-0000-7000-8000-000000000002";
const PRODUCTION = "01900000-0000-7000-8000-000000000003";
const RECEIVED = "01900000-0000-7000-8000-000000000004";
const ACKNOWLEDGED = "01900000-0000-7000-8000-000000000005";

let configuration: ConfigurationService | undefined;
afterEach(async () => configuration?.close());

async function setup() {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const both = ["test", "production"] as const;
  const operator = (await tokens.create({ name: "ops", role: "operator", environments: both }))
    .secret;
  const viewer = (await tokens.create({ name: "reader", role: "viewer", environments: both }))
    .secret;
  const admin = (await tokens.create({ name: "root", role: "admin", environments: both })).secret;
  const testAdmin = (await tokens.create({ name: "test root", role: "admin" })).secret;
  const messages = new MemoryMessageRepository();
  await messages.insert(message({ id: FAILED }));
  await messages.insert(message({ id: DELIVERED, state: "delivered" }));
  await messages.insert(message({ id: PRODUCTION, environment: "production" }));
  await messages.insert(message({ id: RECEIVED, state: "received" }));
  await messages.insert(message({ id: ACKNOWLEDGED, state: "acknowledged" }));
  const queue = new MemoryProcessingQueue();
  configuration = new ConfigurationService();
  const mapping = await configuration.createMapping({ name: "orders" });
  await configuration.createVersion(mapping.id, DOCUMENT);
  const partner = await configuration.createPartner("test", {
    name: "Retailer",
    identifiers: [{ scheme: "gln", qualifier: "14", value: "3012345678901" }],
  });
  const flow = await configuration.createFlow("test", {
    partnerId: partner.id,
    name: "Orders from the retailer",
    direction: "inbound",
    messageType: "ORDERS",
    messageVersion: "D96A",
    mappings: [{ mappingId: mapping.id, version: 1 }],
  });
  // What intake or the worker gave them: FAILED and DELIVERED run the flow, RECEIVED has none.
  messages.setFlow(FAILED, flow.id);
  messages.setFlow(DELIVERED, flow.id);
  const intake = new IntakeService({ messages, queue });
  const audit = new MemoryAuditLog();
  const app = buildApp({ tokens, intake, configuration, audit });
  const bulk = (
    environment: string,
    body: Record<string, unknown>,
    key: string | null = "bulk-1",
    token = operator,
  ) =>
    app.inject({
      method: "POST",
      url: `/environments/${environment}/messages/replays`,
      headers: {
        authorization: `Bearer ${token}`,
        ...(key === null ? {} : { "idempotency-key": key }),
      },
      payload: body,
    });
  const chosen = { mappings: [{ mappingId: mapping.id, version: 1 }] };
  const replay = (id: string, body: Record<string, unknown>, key = "send-back-1") =>
    app.inject({
      method: "POST",
      url: `/environments/test/messages/${id}/replay`,
      headers: { authorization: `Bearer ${operator}`, "idempotency-key": key },
      payload: body,
    });
  return {
    app,
    replay,
    flow,
    bulk,
    chosen,
    queue,
    messages,
    audit,
    viewer,
    admin,
    testAdmin,
    mappingId: mapping.id,
  };
}

describe("sending back a message with the versions of its flow", () => {
  it("replays it with the versions its flow runs now, and audits them", async () => {
    const { replay, queue, messages, audit, mappingId } = await setup();
    const response = await replay(FAILED, { reason: "translator back" });
    expect(response.statusCode).toBe(201);
    expect((await messages.findById(response.json().id))?.replayOf).toBe(FAILED);
    expect(queue.sent).toHaveLength(1);
    const [entry] = (await audit.list({ limit: 5 })).items;
    expect(entry).toMatchObject({
      action: "message.replay",
      targetId: FAILED,
      outcome: "success",
      details: { versions: [`${mappingId}@1`], reason: "translator back" },
    });
    // The same key gives back the same replay.
    const again = await replay(FAILED, { reason: "translator back" });
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(response.json().id);
  });

  it("gives a retry the replay it made, even once the flow has changed", async () => {
    const { replay, flow, queue } = await setup();
    const first = await replay(FAILED, {});
    expect(first.statusCode).toBe(201);
    // The flow no longer runs its mapping: resolving its versions now would be refused.
    await configuration?.updateFlow("test", flow.id, { mappings: [] });
    const again = await replay(FAILED, {});
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(first.json().id);
    expect(queue.sent).toHaveLength(1);
  });

  it("finds the flow of a message that had none, as its file would have it today (#680)", async () => {
    const { bulk, replay, audit, queue, messages, flow, mappingId } = await setup();
    const refused = async (id: string, body: object, detail: RegExp, code?: string) => {
      const answer = await replay(id, { ...body }, `${id}-${Math.random()}`);
      expect(answer.statusCode, answer.body).toBe(422);
      expect(answer.json().detail).toMatch(detail);
      expect(answer.json().code).toBe(code);
    };
    const LATE = "01900000-0000-7000-8000-000000000011";
    const error = { code: "FLOW_NOT_CONFIGURED", message: "The message has no flow." };
    const partnerId = flow.partnerId;
    await messages.insert(message({ id: LATE, partnerId, endpointId: null, error }));
    // Of a partner that has no flow.
    await refused(ACKNOWLEDGED, { deliverAgain: true }, /^No flow handles this message/);
    const result = (
      await bulk("test", { messageIds: [ACKNOWLEDGED], deliverAgain: [ACKNOWLEDGED] })
    ).json();
    expect(result.items[0]).toMatchObject({ outcome: "refused", status: 422 });
    const [entry] = (await audit.list({ action: "message.replay", limit: 5 })).items;
    expect(entry).toMatchObject({ outcome: "refused", details: { versions: "flow" } });

    // Its flow is disabled, then there are two, then one takes the files of its endpoint.
    await configuration?.updateFlow("test", flow.id, { enabled: false });
    await refused(LATE, {}, /^No flow handles this message/);
    await configuration?.updateFlow("test", flow.id, { enabled: true });
    const other = await configuration?.createFlow("test", {
      partnerId,
      name: "Invoices",
      direction: "inbound",
      messageType: "INVOIC",
      messageVersion: "D96A",
      mappings: [{ mappingId, version: 1 }],
    });
    await refused(
      LATE,
      {},
      new RegExp(
        `Name one .*: ${flow.id} \\(Orders from the retailer\\), ${other?.id} \\(Invoices\\)`,
      ),
      "FLOW_AMBIGUOUS",
    );
    await refused(LATE, { flowId: "999" }, /Flow 999 cannot handle this message/);
    await refused(FAILED, { flowId: other?.id }, /is of flow \d+, not of flow/);
    expect(queue.sent).toEqual([]);
    const named = await replay(LATE, { flowId: other?.id }, "named");
    expect(named.statusCode, named.body).toBe(201);
    expect(await messages.flowOf(named.json().id)).toBe(other?.id);
    expect((await audit.list({ limit: 1 })).items[0]?.details).toMatchObject({
      flowId: other?.id,
      versions: [`${mappingId}@1`],
    });
    // Sent again with its key, it is given back, though nothing says which flow any more.
    expect((await replay(LATE, {}, "named")).json().id).toBe(named.json().id);

    const endpoint = await configuration?.createEndpoint("test", {
      name: "drop",
      kind: "local-folder",
    });
    const endpointId = endpoint?.id ?? null;
    await configuration?.updateFlow("test", flow.id, { sourceEndpointId: endpointId });
    const DROPPED = "01900000-0000-7000-8000-000000000012";
    await messages.insert(message({ id: DROPPED, partnerId: null, endpointId, error }));
    const routed = await replay(DROPPED, {}, "routed");
    expect(routed.statusCode, routed.body).toBe(201);
    expect(await messages.flowOf(routed.json().id)).toBe(flow.id);
    // The partner sends its invoices there too (#679): the first of the two is no better guess.
    await configuration?.updateFlow("test", other?.id ?? "", { sourceEndpointId: endpointId });
    await configuration?.createFlow("test", {
      partnerId,
      name: "Of no endpoint",
      direction: "inbound",
      messageType: "DESADV",
      messageVersion: "D96A",
      mappings: [],
    });
    const SHARED = "01900000-0000-7000-8000-000000000016";
    await messages.insert(message({ id: SHARED, partnerId, endpointId, error }));
    await refused(
      SHARED,
      {},
      new RegExp(`Name one .*: ${flow.id} \\([^)]*\\), ${other?.id} \\(Invoices\\)\\.$`),
      "FLOW_AMBIGUOUS",
    );
  });

  it("replays an acknowledgement that could not be read, which needs no flow (#680)", async () => {
    const { replay, messages, queue, flow } = await setup();
    const CONTRL = "01900000-0000-7000-8000-000000000013";
    const error = { code: "CONTRL_SENDER_NOT_PARTNER", message: "Not the partner's." };
    // Its partner has one flow, which reads orders: it is not for it.
    const { partnerId } = flow;
    await messages.insert(message({ id: CONTRL, partnerId, endpointId: null, error }));
    const answer = await replay(CONTRL, {});
    expect(answer.statusCode, answer.body).toBe(201);
    expect(await messages.flowOf(answer.json().id)).toBeNull();
    expect(answer.json().error).toBeNull();
    expect(queue.sent).toHaveLength(1);
  });

  it("replays a file that the worker gave up before it read it, which may be one too (#680)", async () => {
    const { replay, messages } = await setup();
    const at = (n: number) => `01900000-0000-7000-8000-00000000002${n}`;
    for (const [index, code] of ["PROCESSING_STOPPED", "TOO_MANY_SENDERS"].entries()) {
      const error = { code, message: "x" };
      await messages.insert(message({ id: at(index), endpointId: null, error }));
      const answer = await replay(at(index), {}, code);
      expect(answer.statusCode, answer.body).toBe(201);
      expect(await messages.flowOf(answer.json().id)).toBeNull();
    }
    // A file of the ERP is never an acknowledgement.
    const error = { code: "PROCESSING_STOPPED", message: "x" };
    await messages.insert(message({ id: at(3), direction: "outbound", endpointId: null, error }));
    expect((await replay(at(3), {}, "erp")).statusCode).toBe(422);
  });

  it("asks before the failed original goes after its corrected copy did (#680)", async () => {
    const { bulk, replay, messages, flow, queue } = await setup();
    // The mapping failed the original. The partner sent its orders again, corrected, under the same
    // reference: a duplicate, which somebody found new, and replayed.
    const CORRECTED = "01900000-0000-7000-8000-000000000017";
    const duplicate = { state: "duplicate" as const, duplicateOf: FAILED };
    await messages.insert(message({ id: CORRECTED, ...duplicate, fileSha256: "d".repeat(64) }));
    messages.setFlow(CORRECTED, flow.id);
    const sent = (await replay(CORRECTED, { newOrders: true }, "corrected")).json();
    // The next morning, every failed message is replayed.
    const all = (await bulk("test", { messageIds: [FAILED] })).json();
    expect(all.items[0]).toMatchObject({
      outcome: "refused",
      code: "WOULD_DELIVER_AGAIN",
      detail: expect.stringMatching(
        new RegExp(`^Message ${sent.id}, whose interchanges have the same references, is received`),
      ),
    });
    expect(queue.sent).toHaveLength(1);
    // A replay found a duplicate in its turn was not processed: nothing went.
    messages.remove(sent.id);
    await messages.insert({ ...sent, receivedAt: new Date(), ...duplicate });
    expect((await replay(FAILED, {}, "after")).statusCode).toBe(201);
  });

  it("replays a duplicate whose bytes are others, once somebody says that its orders are new (#680)", async () => {
    const { bulk, replay, messages, queue, flow, audit } = await setup();
    const COPY = "01900000-0000-7000-8000-000000000014";
    const NEW = "01900000-0000-7000-8000-000000000015";
    const duplicate = { state: "duplicate" as const, duplicateOf: DELIVERED };
    await messages.insert(message({ id: COPY, ...duplicate }));
    await messages.insert(message({ id: NEW, ...duplicate, fileSha256: "c".repeat(64) }));
    for (const id of [COPY, NEW]) messages.setFlow(id, flow.id);
    const copy = await replay(COPY, { newOrders: true });
    expect(copy.statusCode).toBe(409);
    expect(copy.json().detail).toMatch(
      new RegExp(`copy of message ${DELIVERED}, with the same bytes: replay that one`),
    );
    for (const body of [{}, { deliverAgain: true }]) {
      expect((await replay(NEW, body)).json()).toMatchObject({
        status: 409,
        code: "DUPLICATE_TO_CONFIRM",
        detail: expect.stringContaining(`the references of message ${DELIVERED}, received before`),
      });
    }
    // Not from a list, where nobody looks at each of them.
    for (const asked of [{}, { deliverAgain: [COPY, NEW] }]) {
      const all = (await bulk("test", { messageIds: [COPY, NEW], ...asked })).json();
      expect(all).toMatchObject({ replayed: 0, refused: 2 });
      expect(all.items[1].detail).toMatch(/^A duplicate is replayed by itself/);
    }
    expect((await audit.list({ action: "message.replay", limit: 1 })).items[0]).toMatchObject({
      targetId: NEW,
      outcome: "refused",
    });
    expect(queue.sent).toEqual([]);
    const done = await replay(NEW, { newOrders: true }, "looked-at");
    expect(done.statusCode, done.body).toBe(201);
    expect(done.json()).toMatchObject({ state: "received", replayOf: NEW, duplicateOf: null });
    expect((await audit.list({ limit: 1 })).items[0]?.details).toMatchObject({ newOrders: true });
    // A colleague who comes after is told of the one on its way.
    expect((await replay(NEW, { newOrders: true }, "colleague")).json()).toMatchObject({
      code: "WOULD_DELIVER_AGAIN",
      detail: expect.stringMatching(
        new RegExp(`^Message ${done.json().id}, of the same file, is received`),
      ),
    });
  });

  it("sends back several messages at once, each with its own flow's versions", async () => {
    const { bulk, queue, audit } = await setup();
    const messageIds = [FAILED, DELIVERED, PRODUCTION];
    const result = (await bulk("test", { messageIds, deliverAgain: [DELIVERED] })).json();
    expect(result).toMatchObject({ replayed: 2, refused: 1 });
    // A message of another environment is not there for this action.
    expect(result.items[2]).toMatchObject({ messageId: PRODUCTION, status: 404 });
    expect(queue.sent).toHaveLength(2);
    const [action] = (await audit.list({ action: "message.bulk-replay", limit: 5 })).items;
    expect(action?.details).toMatchObject({ versions: "flow", replayed: 2, refused: 1 });
  });
});
