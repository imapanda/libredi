import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { IntakeService } from "./intake.ts";
import { MemoryIntakeArchive } from "./ports.ts";
import { MemoryMessageRepository, type StoredMessage } from "./repository.ts";

// What the console's detail page reads of a message (#122): its history and its own files.

const ORIGINAL = "01900000-0000-7000-8000-000000000001";
const REPLAY = "01900000-0000-7000-8000-000000000002";
const PRODUCTION = "01900000-0000-7000-8000-000000000003";

const message = (fields: Partial<StoredMessage>): StoredMessage => ({
  id: ORIGINAL,
  environment: "test",
  direction: "inbound",
  partnerId: "1",
  endpointId: null,
  fileSha256: "a".repeat(64),
  fileName: "orders.edi",
  size: 120,
  state: "failed",
  duplicateOf: null,
  replayOf: null,
  receivedAt: new Date("2030-10-15T08:00:00Z"),
  ...fields,
});

const bytes = (text: string) => new TextEncoder().encode(text);

async function setup() {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const viewer = (await tokens.create({ name: "reader", role: "viewer" })).secret;
  const both = (
    await tokens.create({ name: "both", role: "viewer", environments: ["test", "production"] })
  ).secret;
  const archive = new MemoryIntakeArchive();
  const tree = await archive.put(bytes('{"message":{"type":"ORDERS"}}'));
  const canonical = await archive.put(bytes('{"documentNumber":"PO-1"}'));
  const csv = await archive.put(bytes("number;PO-1\n"));
  const stranger = await archive.put(bytes("a file of another message"));
  const contrl = await archive.put(bytes("UNB+UNOA:3+A+B+301015:0800+CT1'"));
  const unnamed = await archive.put(bytes("UNB+UNOA:3+B+A+301015:0810+9'"));
  const messages = new MemoryMessageRepository();
  await messages.insert(message({}));
  await messages.insert(
    message({
      id: REPLAY,
      state: "delivered",
      replayOf: ORIGINAL,
      receivedAt: new Date("2030-10-15T09:00:00Z"),
    }),
  );
  await messages.insert(message({ id: PRODUCTION, environment: "production" }));
  messages.recordHistory(ORIGINAL, {
    error: {
      code: "MISSING_SEGMENT",
      message: "Segment BGM is missing (and 1 more)",
      issues: [
        {
          code: "MISSING_SEGMENT",
          severity: "error",
          message: "Segment BGM is missing",
          expected: "BGM",
          found: "DTM",
          tag: "DTM",
          element: null,
          component: null,
          offset: 74,
        },
      ],
      issueCount: 2,
    },
    transitions: [
      {
        from: "received",
        to: "parsed",
        at: new Date("2030-10-15T08:00:01Z"),
        component: "worker",
        flowId: "7",
        mappingVersions: [],
        error: null,
      },
      {
        from: "parsed",
        to: "failed",
        at: new Date("2030-10-15T08:00:02Z"),
        component: "worker",
        flowId: "7",
        mappingVersions: ["orders-in@2"],
        error: { code: "MISSING_SEGMENT", message: "Segment BGM is missing (and 1 more)" },
      },
    ],
    documents: [
      {
        position: 1,
        reference: "1",
        messageType: "ORDERS",
        messageVersion: "D.96A",
        edifact: { sha256: tree.sha256, size: tree.size },
        canonical: { sha256: canonical.sha256, size: canonical.size },
      },
    ],
    outputs: [
      {
        version: 1,
        createdAt: new Date("2030-10-15T08:00:03Z"),
        files: [
          {
            fileName: `orders-${ORIGINAL}.csv`,
            sha256: csv.sha256,
            size: csv.size,
            deliveredAt: null,
            receipt: null,
          },
        ],
      },
    ],
    acknowledgements: {
      requested: null,
      awaitedSince: null,
      count: 2,
      items: [
        {
          direction: "sent",
          position: 1,
          interchange: "IC000101",
          outcome: "rejected",
          at: new Date("2030-10-15T08:00:02Z"),
          file: { fileName: "CT1.contrl.edi", sha256: contrl.sha256, size: contrl.size },
          reference: "CT1",
          deliveredAt: null,
          failedAt: new Date("2030-10-15T08:05:00Z"),
          error: { code: "REFUSED", message: "The server refused the password." },
          messageId: null,
          applied: null,
        },
        {
          direction: "received",
          position: 1,
          interchange: "IC000101",
          outcome: "received",
          at: new Date("2030-10-15T08:10:00Z"),
          file: { fileName: null, sha256: unnamed.sha256, size: unnamed.size },
          reference: null,
          deliveredAt: null,
          failedAt: null,
          error: null,
          messageId: REPLAY,
          applied: true,
        },
      ],
    },
  });
  // A message of production with a document of its own, to show who reaches its files.
  messages.recordHistory(PRODUCTION, {
    documents: [
      {
        position: 1,
        reference: "9",
        messageType: "ORDERS",
        messageVersion: "D.96A",
        edifact: { sha256: stranger.sha256, size: stranger.size },
        canonical: null,
      },
    ],
  });
  const intake = new IntakeService({ messages, archive });
  const audit = new MemoryAuditLog();
  const app = buildApp({ tokens, intake, audit });
  const operator = (
    await tokens.create({
      name: "operator",
      role: "operator",
      environments: ["test", "production"],
    })
  ).secret;
  const resend = (id: string, sha256: string, environment = "test", token = operator) =>
    app.inject({
      method: "POST",
      url: `/environments/${environment}/messages/${id}/acknowledgements/${sha256}/resend`,
      headers: { authorization: `Bearer ${token}` },
    });
  const get = (url: string, token = viewer) =>
    app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
  return {
    app,
    get,
    both,
    viewer,
    resend,
    audit,
    tree,
    canonical,
    csv,
    stranger,
    contrl,
    unnamed,
    messages,
  };
}

describe("the history of a message", () => {
  it("gives every move, the error with its positions, the documents, the outputs and the replays", async () => {
    const { get, tree, canonical, csv, contrl } = await setup();
    const response = await get(`/messages/${ORIGINAL}/history`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      error: {
        code: "MISSING_SEGMENT",
        message: "Segment BGM is missing (and 1 more)",
        issues: [
          {
            code: "MISSING_SEGMENT",
            severity: "error",
            message: "Segment BGM is missing",
            expected: "BGM",
            found: "DTM",
            tag: "DTM",
            element: null,
            component: null,
            offset: 74,
          },
        ],
        issueCount: 2,
      },
      transitions: [
        {
          from: "received",
          to: "parsed",
          at: "2030-10-15T08:00:01.000Z",
          component: "worker",
          flowId: "7",
          mappingVersions: [],
          mappings: [],
          error: null,
        },
        {
          from: "parsed",
          to: "failed",
          at: "2030-10-15T08:00:02.000Z",
          component: "worker",
          flowId: "7",
          mappingVersions: ["orders-in@2"],
          mappings: [],
          error: { code: "MISSING_SEGMENT", message: "Segment BGM is missing (and 1 more)" },
        },
      ],
      transitionsTruncated: false,
      documents: [
        {
          position: 1,
          reference: "1",
          messageType: "ORDERS",
          messageVersion: "D.96A",
          edifact: { sha256: tree.sha256, size: tree.size },
          canonical: { sha256: canonical.sha256, size: canonical.size },
        },
      ],
      outputs: [
        {
          version: 1,
          createdAt: "2030-10-15T08:00:03.000Z",
          mappings: [],
          files: [
            {
              fileName: `orders-${ORIGINAL}.csv`,
              sha256: csv.sha256,
              size: csv.size,
              deliveredAt: null,
              receipt: null,
            },
          ],
        },
      ],
      replays: [{ id: REPLAY, state: "delivered", receivedAt: "2030-10-15T09:00:00.000Z" }],
      // Never mapped, and not a replay.
      processedWith: null,
      replayedWith: null,
      // Our CONTRL did not reach the partner: the message says so, and why.
      acknowledgements: {
        requested: null,
        awaitedSince: null,
        count: 2,
        items: [
          {
            direction: "sent",
            position: 1,
            interchange: "IC000101",
            outcome: "rejected",
            at: "2030-10-15T08:00:02.000Z",
            file: { fileName: "CT1.contrl.edi", sha256: contrl.sha256, size: contrl.size },
            reference: "CT1",
            deliveredAt: null,
            failedAt: "2030-10-15T08:05:00.000Z",
            error: { code: "REFUSED", message: "The server refused the password." },
            messageId: null,
            applied: null,
          },
          expect.objectContaining({ direction: "received", messageId: REPLAY, applied: true }),
        ],
      },
    });
  });

  it("says which deliveries went to the shadow folder, and nothing of the others (#806)", async () => {
    const { get, messages } = await setup();
    const delivered = (from: "mapped" | "failed", shadow: boolean) => ({
      from,
      to: "delivered" as const,
      at: new Date("2030-10-15T09:00:02Z"),
      component: "worker",
      flowId: "7",
      mappingVersions: [],
      error: null,
      shadow,
    });
    messages.recordHistory(REPLAY, {
      transitions: [delivered("mapped", true), delivered("failed", false)],
    });
    const { transitions } = (await get(`/messages/${REPLAY}/history`)).json();
    expect(transitions[0].shadow).toBe(true);
    expect(transitions[1]).not.toHaveProperty("shadow");
  });

  it("names the flow and the mapping versions that mapped a message, and those a replay was given (#452)", async () => {
    const { get, messages } = await setup();
    const v3 = { versionId: "57", mappingId: "12", name: "orders-in", version: 3 };
    messages.recordHistory(REPLAY, {
      transitions: [
        {
          from: "validated",
          to: "mapped",
          at: new Date("2030-10-15T09:00:02Z"),
          component: "worker",
          flowId: "7",
          flowName: "Distributor orders",
          mappingVersions: ["57"],
          mappings: [v3],
          error: null,
        },
      ],
      outputs: [
        { version: 1, createdAt: new Date("2030-10-15T09:00:03Z"), mappings: [v3], files: [] },
      ],
      replayedWith: [v3],
    });
    const history = (await get(`/messages/${REPLAY}/history`)).json();
    expect(history.processedWith).toEqual({
      flow: { id: "7", name: "Distributor orders" },
      mappings: [v3],
      at: "2030-10-15T09:00:02.000Z",
    });
    expect(history.transitions[0].mappings).toEqual([v3]);
    expect(history.outputs[0].mappings).toEqual([v3]);
    expect(history.replayedWith).toEqual([v3]);
  });

  it("is empty for a message the worker has not touched yet", async () => {
    const { get } = await setup();
    const response = await get(`/messages/${REPLAY}/history`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      error: null,
      transitions: [],
      transitionsTruncated: false,
      documents: [],
      outputs: [],
      replays: [],
      processedWith: null,
      replayedWith: [],
      acknowledgements: { requested: null, awaitedSince: null, count: 0, items: [] },
    });
  });

  it("is not found for an unknown message, or one of an environment the token does not have", async () => {
    const { get, both } = await setup();
    expect((await get("/messages/01900000-0000-7000-8000-00000000ffff/history")).statusCode).toBe(
      404,
    );
    expect((await get(`/messages/${PRODUCTION}/history`)).statusCode).toBe(404);
    expect((await get(`/messages/${PRODUCTION}/history`, both)).statusCode).toBe(200);
    // Not a UUID: no message, and no query that the database would refuse.
    expect((await get("/messages/not-a-uuid/history")).statusCode).toBe(404);
    expect((await get(`/messages/not-a-uuid/files/${"a".repeat(64)}`)).statusCode).toBe(404);
  });

  it("needs a token", async () => {
    const { app } = await setup();
    const response = await app.inject({ method: "GET", url: `/messages/${ORIGINAL}/history` });
    expect(response.statusCode).toBe(401);
  });
});

describe("sending an acknowledgement again (#684)", () => {
  it("puts the delivery that was given up on its way again, and says so in the audit log", async () => {
    const { resend, contrl, audit } = await setup();
    const response = await resend(ORIGINAL, contrl.sha256);
    expect(response.statusCode).toBe(200);
    expect(response.json().items[0]).toMatchObject({
      reference: "CT1",
      failedAt: null,
      error: null,
      deliveredAt: null,
    });
    // It is under way: a second request would send it twice.
    const again = await resend(ORIGINAL, contrl.sha256);
    expect(again.statusCode).toBe(409);
    expect(again.json().detail).toContain("it is under way, or the partner has it");
    const { items: entries } = await audit.list({ limit: 10 });
    const recorded = { action: "message.resend-acknowledgement", targetId: ORIGINAL };
    expect(entries).toMatchObject([
      { ...recorded, outcome: "refused", details: { refusal: "not-failed" } },
      { ...recorded, outcome: "success", details: { sha256: contrl.sha256 } },
    ]);
  });

  it("sends nothing but an acknowledgement of ours, of a message of the environment", async () => {
    const { resend, contrl, unnamed, tree } = await setup();
    // A document of the message, the partner's own CONTRL, another message, another environment.
    for (const response of [
      await resend(ORIGINAL, tree.sha256),
      await resend(ORIGINAL, unnamed.sha256),
      await resend(REPLAY, contrl.sha256),
      await resend("nope", contrl.sha256),
    ]) {
      expect(response.statusCode).toBe(404);
    }
    expect((await resend(ORIGINAL, "x")).statusCode).toBe(400);
  });

  it("asks for an operator in test, and for an admin in production", async () => {
    const { resend, contrl, viewer, audit } = await setup();
    expect((await resend(ORIGINAL, contrl.sha256, "test", viewer)).statusCode).toBe(403);
    const refused = await resend(PRODUCTION, contrl.sha256, "production");
    expect(refused.statusCode).toBe(403);
    expect(refused.json().detail).toBe(
      "An acknowledgement of production is sent again by an admin of production; the token has the operator role.",
    );
    const { items: entries } = await audit.list({ limit: 10 });
    expect(entries.map((entry) => entry.outcome)).toEqual(["refused"]);
  });
});

describe("a file of a message", () => {
  it("serves each form of a document, each output file and each CONTRL, under its name", async () => {
    const { get, tree, canonical, csv, contrl, unnamed } = await setup();
    const edifact = await get(`/messages/${ORIGINAL}/files/${tree.sha256}`);
    expect(edifact.statusCode).toBe(200);
    expect(edifact.body).toBe('{"message":{"type":"ORDERS"}}');
    expect(edifact.headers["content-type"]).toBe("application/octet-stream");
    expect(edifact.headers["cache-control"]).toBe("private, no-store");
    expect(edifact.headers["content-disposition"]).toBe(
      `attachment; filename="${ORIGINAL}-1.edifact.json"; filename*=UTF-8''${ORIGINAL}-1.edifact.json`,
    );
    const document = await get(`/messages/${ORIGINAL}/files/${canonical.sha256}`);
    expect(document.headers["content-disposition"]).toBe(
      `attachment; filename="${ORIGINAL}-1.canonical.json"; filename*=UTF-8''${ORIGINAL}-1.canonical.json`,
    );
    const output = await get(`/messages/${ORIGINAL}/files/${csv.sha256}`);
    expect(output.body).toBe("number;PO-1\n");
    expect(output.headers["content-disposition"]).toBe(
      `attachment; filename="orders-${ORIGINAL}.csv"; filename*=UTF-8''orders-${ORIGINAL}.csv`,
    );
    const answer = await get(`/messages/${ORIGINAL}/files/${contrl.sha256}`);
    expect(answer.body).toBe("UNB+UNOA:3+A+B+301015:0800+CT1'");
    expect(answer.headers["content-disposition"]).toContain('filename="CT1.contrl.edi"');
    // One that came without a name.
    const received = await get(`/messages/${ORIGINAL}/files/${unnamed.sha256}`);
    expect(received.headers["content-disposition"]).toContain(
      `filename="${ORIGINAL}-1.received.contrl.edi"`,
    );
  });

  it("never serves a file of the archive the message does not name", async () => {
    const { get, stranger, tree, contrl } = await setup();
    // In the archive, but not a file of this message.
    const response = await get(`/messages/${ORIGINAL}/files/${stranger.sha256}`);
    expect(response.statusCode).toBe(404);
    expect(response.json().detail).toBe(
      "This message has no document, output file or acknowledgement with this SHA-256.",
    );
    // A file of another message.
    expect((await get(`/messages/${REPLAY}/files/${tree.sha256}`)).statusCode).toBe(404);
    expect((await get(`/messages/${REPLAY}/files/${contrl.sha256}`)).statusCode).toBe(404);
    // Not a SHA-256.
    expect((await get(`/messages/${ORIGINAL}/files/..%2F..%2Fetc`)).statusCode).toBe(400);
  });

  it("is not found in an environment the token does not have", async () => {
    const { get, both, tree, stranger } = await setup();
    // A file of the production message: served to a token that has production, and to no other
    // (#149: without the check of the environment, the first would be a 200).
    expect((await get(`/messages/${PRODUCTION}/files/${stranger.sha256}`)).statusCode).toBe(404);
    expect((await get(`/messages/${PRODUCTION}/files/${stranger.sha256}`, both)).statusCode).toBe(
      200,
    );
    // A file the production message does not name: not found for anyone.
    expect((await get(`/messages/${PRODUCTION}/files/${tree.sha256}`, both)).statusCode).toBe(404);
  });
});
