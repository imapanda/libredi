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

  it("refuses a message without a flow, and says to choose the versions", async () => {
    const { bulk, audit, queue } = await setup();
    const result = (await bulk("test", { messageIds: [ACKNOWLEDGED] })).json();
    expect(result.items[0]).toMatchObject({ outcome: "refused", status: 422 });
    expect(result.items[0].detail).toMatch(/has no flow: choose the mapping versions/);
    const [entry] = (await audit.list({ action: "message.replay", limit: 5 })).items;
    expect(entry).toMatchObject({ outcome: "refused", details: { versions: "flow" } });
    expect(queue.sent).toEqual([]);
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
