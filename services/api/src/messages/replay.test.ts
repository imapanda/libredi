import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { ConfigurationService } from "../configuration/service.ts";
import { IntakeService, ReplayRefused } from "./intake.ts";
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
  let keys = 0;
  const replay = (
    environment: string,
    id: string,
    body: Record<string, unknown>,
    token = operator,
    // A key of its own by default: each call is a new replay.
    key: string | null = `replay-${++keys}`,
  ) =>
    app.inject({
      method: "POST",
      url: `/environments/${environment}/messages/${id}/replay`,
      headers: {
        authorization: `Bearer ${token}`,
        ...(key === null ? {} : { "idempotency-key": key }),
      },
      payload: body,
    });
  const chosen = { mappings: [{ mappingId: mapping.id, version: 1 }] };
  return {
    app,
    replay,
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

describe("replaying a message", () => {
  it("records a new message linked to the original, and starts it; the job carries no versions", async () => {
    const { replay, chosen, queue, messages, audit, mappingId } = await setup();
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
    // The worker reads the versions of the replay with the message (#318): the job has none.
    expect(queue.sent).toEqual([
      {
        queue: "messages",
        job: expect.objectContaining({
          type: "message.parse",
          messageId: replayed.id,
          payload: { fileSha256: "a".repeat(64) },
        }),
      },
    ]);
    const [entry] = (await audit.list({ limit: 10 })).items;
    expect(entry).toMatchObject({
      action: "message.replay",
      environment: "test",
      targetType: "message",
      targetId: FAILED,
      outcome: "success",
      details: { versions: [`${mappingId}@1`], reason: "mapping fixed", replayId: replayed.id },
    });
  });

  it("gives back the same replay for the same Idempotency-Key, and refuses the key elsewhere", async () => {
    const { replay, chosen, queue, audit } = await setup();
    const first = await replay("test", FAILED, chosen, undefined, "replay-1");
    const again = await replay("test", FAILED, chosen, undefined, "replay-1");
    expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
    expect(again.json().id).toBe(first.json().id);
    expect(queue.sent).toHaveLength(1);
    const reused = await replay("test", DELIVERED, chosen, undefined, "replay-1");
    expect(reused.statusCode).toBe(409);
    expect(reused.json().detail).toMatch(/new key for a new replay/);
    const outcomes = (await audit.list({ limit: 10 })).items.map((entry) => entry.outcome);
    expect(outcomes).toEqual(["refused", "success"]);
  });

  it("replays a failed, delivered or acknowledged message, and refuses one still in progress", async () => {
    const { replay, chosen, mappingId, queue } = await setup();
    const again = { ...chosen, deliverAgain: true };
    expect((await replay("test", DELIVERED, again)).statusCode).toBe(201);
    expect((await replay("test", ACKNOWLEDGED, again)).statusCode).toBe(201);
    const received = await replay("test", RECEIVED, chosen);
    expect(received.statusCode).toBe(409);
    expect(received.json().detail).toMatch(
      /failed, delivered, acknowledged or found a duplicate; this one is received/,
    );
    const unknown = await replay("test", FAILED, { mappings: [{ mappingId, version: 9 }] });
    expect(unknown.statusCode).toBe(422);
    expect(queue.sent).toHaveLength(2);
  });

  it("refuses to deliver a file twice, unless it is asked for (#665, #686)", async () => {
    const { app, replay, chosen, messages, audit, admin } = await setup();
    const PARTLY = "01900000-0000-7000-8000-000000000006";
    await messages.insert(
      message({
        id: PARTLY,
        error: { code: "INTERCHANGE_RECEIVED_ALREADY", message: "Some were." },
      }),
    );
    messages.setFlow(PARTLY, "1");
    const refused = async (id: string, why: RegExp) => {
      const answer = await replay("test", id, chosen);
      expect(answer.statusCode, id).toBe(409);
      expect(answer.json()).toMatchObject({
        code: "WOULD_DELIVER_AGAIN",
        detail: expect.stringMatching(why),
      });
    };
    await refused(DELIVERED, /The message was delivered\./);
    await refused(ACKNOWLEDGED, /The message was acknowledged\./);
    // One of its files reached its endpoint, and the other failed the message.
    const IN_PART = "01900000-0000-7000-8000-000000000007";
    await messages.insert(message({ id: IN_PART }));
    messages.setFlow(IN_PART, "1");
    const file = { fileName: "a.csv", sha256: "b".repeat(64), size: 1 };
    messages.recordHistory(IN_PART, {
      outputs: [
        {
          version: 1,
          createdAt: new Date(),
          files: [
            { ...file, deliveredAt: new Date() },
            { ...file, deliveredAt: null },
          ],
        },
      ],
    });
    await refused(IN_PART, /Some of its files were delivered before it failed\./);
    for (const [code, why] of [
      ["CONTRL_REJECTED", /was delivered, and the partner refused it\./],
      ["UNCONFIRMED", /did not say whether it kept it: it may have arrived\./],
    ] as const) {
      const id = `01900000-0000-7000-8000-${code.length.toString().padStart(12, "0")}`;
      await messages.insert(message({ id, direction: "outbound", error: { code, message: "x" } }));
      messages.setFlow(id, "1");
      await refused(id, why);
    }
    await refused(PARTLY, /received already, in another message or twice/);
    expect((await audit.list({ limit: 1 })).items[0]).toMatchObject({ outcome: "refused" });

    // A failed message is replayed once: while its replay is on its way, or once it went through.
    const first = (await replay("test", FAILED, chosen)).json();
    const shown = async (id: string) =>
      (
        await app.inject({
          url: `/messages/${id}`,
          headers: { authorization: `Bearer ${admin}` },
        })
      ).json().replay;
    expect(await shown(FAILED)).toEqual({ id: first.id, state: "received" });
    await refused(FAILED, new RegExp(`Message ${first.id}, of the same file, is received`));
    // A replay that failed leaves the message to replay, itself or its replay.
    const moved = async (id: string, state: StoredMessage["state"]) => {
      const now = (await messages.findById(id)) as StoredMessage;
      messages.remove(id);
      await messages.insert({ ...now, state });
    };
    await moved(first.id, "failed");
    expect(await shown(FAILED)).toEqual({ id: first.id, state: "failed" });
    const second = (await replay("test", first.id, chosen)).json();
    expect(second.replayOf).toBe(first.id);
    await moved(second.id, "delivered");
    // Delivered by the replay of the replay: nothing is left to do for either.
    expect(await shown(FAILED)).toEqual({ id: second.id, state: "delivered" });
    for (const id of [FAILED, first.id]) {
      await refused(id, new RegExp(`Message ${second.id}, of the same file, is delivered`));
    }
    const wanted = await replay("test", FAILED, { ...chosen, deliverAgain: true });
    expect(wanted.statusCode).toBe(201);
    expect((await audit.list({ limit: 1 })).items[0]).toMatchObject({
      outcome: "success",
      details: { deliverAgain: true },
    });
    // What a message replays is no reason to ask again: somebody wanted this one after it.
    const resent = (await replay("test", DELIVERED, { ...chosen, deliverAgain: true })).json();
    await moved(resent.id, "failed");
    const third = await replay("test", resent.id, chosen);
    expect(third.statusCode).toBe(201);
    // Unless it was delivered since, as by its dead letter sent again.
    await moved(third.json().id, "failed");
    const at = new Date(Date.now() + 1_000);
    const late = { from: "failed", to: "delivered", at, component: "worker" } as const;
    messages.recordHistory(DELIVERED, {
      transitions: [{ ...late, flowId: null, mappingVersions: [], error: null }],
    });
    await refused(
      third.json().id,
      new RegExp(`Message ${DELIVERED}, of the same file, is delivered`),
    );
    const list = await app.inject({
      url: "/messages?environment=test",
      headers: { authorization: `Bearer ${admin}` },
    });
    const replays = new Map(
      list.json().items.map((item: { id: string; replay: unknown }) => [item.id, item.replay]),
    );
    expect(replays.get(FAILED)).toEqual({ id: wanted.json().id, state: "received" });
    // Both of its replays failed, within a millisecond perhaps: one or the other.
    expect([resent.id, third.json().id].map((id) => ({ id, state: "failed" }))).toContainEqual(
      replays.get(DELIVERED),
    );
    expect(replays.get(ACKNOWLEDGED)).toBeNull();
  });

  it("lets only an admin of production replay there, and with promoted versions only", async () => {
    const { replay, chosen, admin, testAdmin, queue } = await setup();
    const operator = await replay("production", PRODUCTION, chosen);
    expect(operator.statusCode).toBe(403);
    expect(operator.json().detail).toMatch(/admin of production/);
    // An admin of test only does not reach production at all (#274).
    expect((await replay("production", PRODUCTION, chosen, testAdmin)).statusCode).toBe(403);
    const draft = await replay("production", PRODUCTION, chosen, admin);
    expect(draft.statusCode).toBe(422);
    expect(draft.json().detail).toMatch(/draft: production replays with promoted versions only/);
    expect(queue.sent).toEqual([]);
  });

  it("answers 404 for a message of another environment, and needs the operator role", async () => {
    const { replay, chosen, viewer } = await setup();
    expect((await replay("test", PRODUCTION, chosen)).statusCode).toBe(404);
    expect((await replay("test", "no-such-message", chosen)).statusCode).toBe(404);
    expect((await replay("test", FAILED, chosen, viewer)).statusCode).toBe(403);
    expect((await replay("test", FAILED, { mappings: [] })).statusCode).toBe(400);
    // Without its key, a retry could replay twice: refused.
    expect((await replay("test", FAILED, chosen, undefined, null)).statusCode).toBe(400);
  });
});

describe("the replay rules of the intake", () => {
  it("replays in production with promoted versions, and record the replay and its job together", async () => {
    const messages = new MemoryMessageRepository();
    await messages.insert(message({ id: PRODUCTION, environment: "production" }));
    messages.setFlow(PRODUCTION, "1");
    const queue = new MemoryProcessingQueue();
    const intake = new IntakeService({ messages, queue });
    const version = { mappingId: "m1", version: 2, status: "promoted" as const };
    const policy = {
      isProduction: () => true,
      version: async () => version,
      flowMappings: async () => undefined,
      flowsFor: async () => [],
    };
    const request = {
      environment: "production",
      messageId: PRODUCTION,
      mappings: [{ mappingId: "m1", version: 2 }],
      deliverAgain: true,
      tokenId: "t1",
    };
    const { message: made } = await intake.replay(request, policy);
    expect(made).toMatchObject({ environment: "production", replayOf: PRODUCTION });
    expect(queue.sent).toHaveLength(1);

    // A queue that fails undoes the record: no replay without its job (ADR 10).
    const failing = new IntakeService({
      messages,
      queue: {
        send: async () => {
          throw new Error("queue down");
        },
      },
    });
    const before = await messages.list({ environment: "production", limit: 10 });
    await expect(failing.replay(request, policy)).rejects.toThrow("queue down");
    expect(await messages.list({ environment: "production", limit: 10 })).toEqual(before);
    await expect(
      intake.replay(request, { ...policy, version: async () => ({ ...version, status: "draft" }) }),
    ).rejects.toBeInstanceOf(ReplayRefused);
  });
});
