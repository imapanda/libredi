import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { ConfigurationService } from "../configuration/service.ts";
import { IntakeService } from "./intake.ts";
import { MemoryProcessingQueue } from "./ports.ts";
import { MemoryMessageRepository, type StoredMessage } from "./repository.ts";

// Bulk replay (#124): several messages replayed at once, each as a new message linked to it.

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
  // The flow that intake or the worker gave each.
  for (const id of [FAILED, DELIVERED, PRODUCTION, RECEIVED, ACKNOWLEDGED]) {
    messages.setFlow(id, "1");
  }
  const queue = new MemoryProcessingQueue();
  configuration = new ConfigurationService();
  const mapping = await configuration.createMapping({ name: "orders" });
  await configuration.createVersion(mapping.id, DOCUMENT);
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
  return {
    app,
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

describe("replaying several messages at once", () => {
  it("replays each message named, reports those the rules refuse, and audits each and the action", async () => {
    const { bulk, chosen, queue, messages, audit, mappingId } = await setup();
    const response = await bulk("test", {
      ...chosen,
      messageIds: [FAILED, RECEIVED, DELIVERED, PRODUCTION, ACKNOWLEDGED],
      reason: "mapping fixed",
      deliverAgain: [DELIVERED, ACKNOWLEDGED],
    });
    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result).toMatchObject({ replayed: 3, alreadyReplayed: 0, refused: 2 });
    expect(
      result.items.map((item: { messageId: string; outcome: string }) => [
        item.messageId,
        item.outcome,
      ]),
    ).toEqual([
      [FAILED, "replayed"],
      [RECEIVED, "refused"],
      [DELIVERED, "replayed"],
      [PRODUCTION, "refused"],
      [ACKNOWLEDGED, "replayed"],
    ]);
    expect(result.items[1]).toMatchObject({ status: 409, replayId: null });
    expect(result.items[1].detail).toMatch(/this one is received/);
    // A message of another environment is not there for this action.
    expect(result.items[3]).toMatchObject({ status: 404 });
    // Each replay is a new message linked to its original, with its job.
    for (const item of result.items.filter((i: { outcome: string }) => i.outcome === "replayed")) {
      expect((await messages.findById(item.replayId))?.replayOf).toBe(item.messageId);
    }
    expect(queue.sent).toHaveLength(3);
    const entries = (await audit.list({ limit: 20 })).items;
    expect(entries.filter((e) => e.action === "message.replay")).toHaveLength(5);
    const [action] = entries.filter((e) => e.action === "message.bulk-replay");
    expect(action).toMatchObject({
      environment: "test",
      targetType: "messages",
      targetId: "bulk-1",
      outcome: "success",
      details: {
        versions: [`${mappingId}@1`],
        reason: "mapping fixed",
        deliverAgain: [DELIVERED, ACKNOWLEDGED],
        messageIds: [FAILED, RECEIVED, DELIVERED, PRODUCTION, ACKNOWLEDGED],
        replayed: 3,
        alreadyReplayed: 0,
        refused: 2,
        replayIds: result.items
          .filter((i: { outcome: string }) => i.outcome === "replayed")
          .map((i: { replayId: string }) => i.replayId),
      },
    });
  });

  it("gives back the replays it made when the same action is sent again, and makes only the missing ones", async () => {
    const { bulk, chosen, queue } = await setup();
    const first = (await bulk("test", { ...chosen, messageIds: [FAILED] })).json();
    const both = { ...chosen, messageIds: [FAILED, DELIVERED] };
    const again = (await bulk("test", { ...both, deliverAgain: [DELIVERED] })).json();
    expect(again).toMatchObject({ replayed: 1, alreadyReplayed: 1, refused: 0 });
    expect(again.items[0]).toMatchObject({
      messageId: FAILED,
      outcome: "already-replayed",
      replayId: first.items[0].replayId,
    });
    expect(queue.sent).toHaveLength(2);
    // Another action, another key, such as the next day's "select all": what was replayed already
    // is left out (#686), unless the person asks for a second delivery.
    const other = async (asked: object) =>
      (await bulk("test", { ...chosen, messageIds: [FAILED], ...asked }, "bulk-2")).json();
    expect(await other({})).toMatchObject({
      refused: 1,
      items: [{ messageId: FAILED, status: 409, code: "WOULD_DELIVER_AGAIN" }],
    });
    expect(queue.sent).toHaveLength(2);
    const wanted = await other({ deliverAgain: [FAILED] });
    expect(wanted.items[0].outcome).toBe("replayed");
    expect(wanted.items[0].replayId).not.toBe(first.items[0].replayId);
  });

  it("takes a yes for the messages it names, not for one replayed between the review and the order", async () => {
    const { bulk, chosen, queue } = await setup();
    // Somebody ticked the box for the delivered one. Meanwhile a colleague replays the failed one.
    await bulk("test", { ...chosen, messageIds: [FAILED] }, "colleague");
    const order = { ...chosen, messageIds: [DELIVERED, FAILED], deliverAgain: [DELIVERED] };
    expect((await bulk("test", order, "mine")).json()).toMatchObject({
      replayed: 1,
      refused: 1,
      items: [
        { messageId: DELIVERED, outcome: "replayed" },
        { messageId: FAILED, outcome: "refused", code: "WOULD_DELIVER_AGAIN" },
      ],
    });
    expect(queue.sent).toHaveLength(2);
  });

  it("replays a message named twice once", async () => {
    const { bulk, chosen, queue } = await setup();
    const result = (await bulk("test", { ...chosen, messageIds: [FAILED, FAILED] })).json();
    expect(result.items).toHaveLength(1);
    expect(queue.sent).toHaveLength(1);
  });

  it("needs its Idempotency-Key, and names 100 messages at most", async () => {
    const { bulk, chosen, queue } = await setup();
    expect((await bulk("test", { ...chosen, messageIds: [FAILED] }, null)).statusCode).toBe(400);
    expect(
      (await bulk("test", { ...chosen, messageIds: [FAILED] }, "x".repeat(201))).statusCode,
    ).toBe(400);
    const many = Array.from(
      { length: 101 },
      (_, i) => `01900000-0000-7000-8000-${String(i + 100).padStart(12, "0")}`,
    );
    expect((await bulk("test", { ...chosen, messageIds: many })).statusCode).toBe(400);
    expect((await bulk("test", { ...chosen, messageIds: [] })).statusCode).toBe(400);
    expect((await bulk("test", { ...chosen, messageIds: ["not-an-id"] })).statusCode).toBe(400);
    expect(queue.sent).toEqual([]);
  });

  it("takes 30 actions a minute from one token, far fewer than other requests", async () => {
    const { bulk, chosen } = await setup();
    for (let i = 0; i < 30; i++) {
      expect(
        (await bulk("test", { ...chosen, messageIds: [FAILED] }, `bulk-${i}`)).statusCode,
      ).toBe(200);
    }
    expect((await bulk("test", { ...chosen, messageIds: [FAILED] }, "bulk-30")).statusCode).toBe(
      429,
    );
  });

  it("lets only an admin of production act there, and an operator elsewhere", async () => {
    const { bulk, chosen, admin, viewer, queue, audit } = await setup();
    const operator = await bulk("production", { ...chosen, messageIds: [PRODUCTION] });
    expect(operator.statusCode).toBe(403);
    expect(operator.json().detail).toMatch(/admin of production/);
    const [refusal] = (await audit.list({ limit: 5 })).items;
    expect(refusal).toMatchObject({
      action: "message.bulk-replay",
      outcome: "refused",
      details: { refusal: "role" },
    });
    // An admin of production gets the rules of production: a draft is refused, message by message.
    const draft = (
      await bulk("production", { ...chosen, messageIds: [PRODUCTION] }, "bulk-3", admin)
    ).json();
    expect(draft.items[0]).toMatchObject({ outcome: "refused", status: 422 });
    expect(
      (await bulk("test", { ...chosen, messageIds: [FAILED] }, "bulk-4", viewer)).statusCode,
    ).toBe(403);
    expect(queue.sent).toEqual([]);
  });
});
