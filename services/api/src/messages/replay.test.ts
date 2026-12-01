import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { ConfigurationService } from "../configuration/service.ts";
import { IntakeService } from "./intake.ts";
import { MemoryProcessingQueue } from "./ports.ts";
import { MemoryMessageRepository, type StoredMessage } from "./repository.ts";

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

let configuration: ConfigurationService | undefined;
afterEach(async () => configuration?.close());

async function setup() {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const operator = (await tokens.create({ name: "ops", role: "operator" })).secret;
  const viewer = (await tokens.create({ name: "reader", role: "viewer" })).secret;
  const messages = new MemoryMessageRepository();
  await messages.insert(message({ id: FAILED }));
  await messages.insert(message({ id: DELIVERED, state: "delivered" }));
  await messages.insert(message({ id: PRODUCTION, environment: "production" }));
  const queue = new MemoryProcessingQueue();
  configuration = new ConfigurationService();
  const mapping = await configuration.createMapping({ name: "orders" });
  await configuration.createVersion(mapping.id, DOCUMENT);
  const intake = new IntakeService({ messages, queue });
  const app = buildApp({ tokens, intake, configuration });
  const replay = (
    environment: string,
    id: string,
    body: Record<string, unknown>,
    token = operator,
    key?: string,
  ) =>
    app.inject({
      method: "POST",
      url: `/environments/${environment}/messages/${id}/replay`,
      headers: {
        authorization: `Bearer ${token}`,
        ...(key === undefined ? {} : { "idempotency-key": key }),
      },
      payload: body,
    });
  const chosen = { mappings: [{ mappingId: mapping.id, version: 1 }] };
  return { app, replay, chosen, queue, messages, viewer, mappingId: mapping.id };
}

describe("replaying a failed message", () => {
  it("records a new message linked to the original, and starts it with the versions chosen", async () => {
    const { replay, chosen, queue, messages, mappingId } = await setup();
    const response = await replay("test", FAILED, { ...chosen, reason: "mapping fixed" });
    expect(response.statusCode).toBe(201);
    const replayed = response.json();
    expect(replayed).toMatchObject({
      environment: "test",
      state: "received",
      replayOf: FAILED,
      duplicateOf: null,
      fileSha256: "a".repeat(64),
      partnerId: "partner-1",
    });
    expect(replayed.id).not.toBe(FAILED);
    // The original keeps its state and its history.
    expect((await messages.findById(FAILED))?.state).toBe("failed");
    expect(queue.sent).toEqual([
      {
        queue: "messages",
        job: expect.objectContaining({
          type: "message.parse",
          messageId: replayed.id,
          payload: {
            fileSha256: "a".repeat(64),
            replayOf: FAILED,
            mappings: [{ mappingId, version: 1 }],
            reason: "mapping fixed",
          },
        }),
      },
    ]);
  });

  it("gives back the same replay for the same Idempotency-Key, and refuses the key elsewhere", async () => {
    const { replay, chosen, queue } = await setup();
    const first = await replay("test", FAILED, chosen, undefined, "replay-1");
    const again = await replay("test", FAILED, chosen, undefined, "replay-1");
    expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
    expect(again.json().id).toBe(first.json().id);
    expect(queue.sent).toHaveLength(1);
    const reused = await replay("test", DELIVERED, chosen, undefined, "replay-1");
    expect(reused.statusCode).toBe(409);
  });

  it("refuses production until #98 is decided, any state but failed, and unknown versions", async () => {
    const { replay, chosen, mappingId, queue } = await setup();
    const production = await replay("production", PRODUCTION, chosen);
    expect(production.statusCode).toBe(409);
    expect(production.json().detail).toMatch(/test environment only.*#98/);
    const delivered = await replay("test", DELIVERED, chosen);
    expect(delivered.statusCode).toBe(409);
    expect(delivered.json().detail).toMatch(/this one is delivered/);
    const unknown = await replay("test", FAILED, { mappings: [{ mappingId, version: 9 }] });
    expect(unknown.statusCode).toBe(422);
    expect(queue.sent).toEqual([]);
  });

  it("answers 404 for a message of another environment, and needs the operator role", async () => {
    const { replay, chosen, viewer } = await setup();
    expect((await replay("test", PRODUCTION, chosen)).statusCode).toBe(404);
    expect((await replay("test", "no-such-message", chosen)).statusCode).toBe(404);
    expect((await replay("test", FAILED, chosen, viewer)).statusCode).toBe(403);
    expect((await replay("test", FAILED, { mappings: [] })).statusCode).toBe(400);
  });
});
