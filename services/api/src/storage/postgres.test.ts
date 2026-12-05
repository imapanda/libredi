import { createHash } from "node:crypto";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeTokenRepository } from "../auth/repository.test.ts";
import {
  IdempotencyKeyTaken,
  type ReplayRecord,
  type StoredMessage,
} from "../messages/repository.ts";
import { uuidv7 } from "../messages/uuid.ts";
import {
  ContentTaken,
  PgDuplicateCheck,
  PgEndpointDirectory,
  PgMessageRepository,
  PgProcessingQueue,
  PgTokens,
} from "./postgres.ts";

/*
 * The api's adapters on the schema of packages/db, connected as libredi_api (the role of the api
 * service), so that a missing grant fails here and not in the compose stack. Skipped without
 * LIBREDI_TEST_DATABASE_URL (scripts/test-database.sh sets it).
 */

const hex = (text: string) => createHash("sha256").update(text).digest("hex");

describe.skipIf(TEST_DATABASE_URL === "")("the api's PostgreSQL adapters", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let api: pg.Pool;
  let partner: string;
  let keyed = false;
  let made = 0;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    api = new pg.Pool({ connectionString: database.url, max: 4, options: "-c role=libredi_api" });
    // The idempotency key needs the schema of #237; its test runs once the column is there.
    keyed =
      (
        await owner.query(
          "SELECT FROM information_schema.columns WHERE table_schema = 'api' AND table_name = 'messages' AND column_name = 'idempotency_key'",
        )
      ).rowCount === 1;
    const one = async (sql: string, values: unknown[] = []) =>
      String((await owner.query(sql, values)).rows[0].id);
    const environment = await one(
      "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id",
    );
    partner = await one(
      "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
      [environment],
    );
    const drop = await one(
      "INSERT INTO api.endpoints (environment_id, partner_id, name, kind) VALUES ($1, $2, 'partner-drop', 'local-folder') RETURNING id",
      [environment, partner],
    );
    const erp = await one(
      "INSERT INTO api.endpoints (environment_id, name, kind) VALUES ($1, 'erp-despatch', 'local-folder') RETURNING id",
      [environment],
    );
    await owner.query(
      `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version, source_endpoint_id)
        VALUES ($1, $2, 'orders', 'inbound', 'ORDERS', 'D.96A', $3),
              ($1, $2, 'despatch', 'outbound', 'DESADV', 'D.96A', $4)`,
      [environment, partner, drop, erp],
    );
  });
  afterAll(async () => {
    await api?.end();
    await owner?.end();
    await database?.drop();
  });

  const message = (extra: Partial<StoredMessage> = {}): StoredMessage => ({
    id: uuidv7(Date.now()),
    environment: "test",
    direction: "inbound",
    partnerId: partner,
    endpointId: null,
    fileSha256: hex(`content ${made++}`),
    fileName: `order-${made}.edi`,
    size: 42,
    state: "received",
    duplicateOf: null,
    replayOf: null,
    receivedAt: new Date("2026-11-30T10:00:00.000Z"),
    ...extra,
  });

  const flowOf = async (id: string) =>
    (
      await owner.query(
        "SELECT f.name, m.direction FROM api.messages m LEFT JOIN api.flows f ON f.id = m.flow_id WHERE m.id = $1",
        [id],
      )
    ).rows[0] as { name: string | null; direction: string };

  describe("PgMessageRepository", () => {
    it("records a message and reads it back as it was given", async () => {
      const messages = new PgMessageRepository(api);
      const value = message();
      await messages.insert(value);
      expect(await messages.findById(value.id)).toEqual(value);
      expect(await messages.findById(uuidv7(Date.now()))).toBeUndefined();
    });

    it("stores the direction the intake gives, with the flow of the endpoint in that direction", async () => {
      const messages = new PgMessageRepository(api);
      const fromPartner = message({ endpointId: "partner-drop", partnerId: null });
      await messages.insert(fromPartner);
      expect(await flowOf(fromPartner.id)).toEqual({ name: "orders", direction: "inbound" });

      // The ERP's file is outbound because the intake says so (#326), not because of its flow.
      const fromErp = message({
        endpointId: "erp-despatch",
        partnerId: null,
        direction: "outbound",
      });
      await messages.insert(fromErp);
      expect(await flowOf(fromErp.id)).toEqual({ name: "despatch", direction: "outbound" });
      expect((await messages.findById(fromErp.id))?.partnerId).toBe(partner);

      // A direction the flow of the endpoint does not have: stored as given, without that flow.
      const odd = message({ endpointId: "erp-despatch", partnerId: null, direction: "inbound" });
      await messages.insert(odd);
      expect((await flowOf(odd.id)).direction).toBe("inbound");
      expect((await flowOf(odd.id)).name).not.toBe("despatch");
    });

    it("names the original when the same content is recorded at the same moment (ContentTaken)", async () => {
      const messages = new PgMessageRepository(api);
      const first = message();
      await messages.insert(first);
      const error = await messages
        .insert({ ...first, id: uuidv7(Date.now()) })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ContentTaken);
      expect((error as ContentTaken).existingId).toBe(first.id);
    });

    it("falls back to the only flow of the partner in the direction given, without an endpoint", async () => {
      const messages = new PgMessageRepository(api);
      const value = message({ direction: "outbound" });
      await messages.insert(value);
      expect(await flowOf(value.id)).toEqual({ name: "despatch", direction: "outbound" });
    });

    it("refuses a second message with the same idempotency key, naming the first", async (context) => {
      if (!keyed) context.skip();
      const messages = new PgMessageRepository(api);
      const first = message();
      await messages.insert(first, "order-4711");
      expect((await messages.findByIdempotencyKey("test", "order-4711"))?.id).toBe(first.id);
      const error = await messages.insert(message(), "order-4711").catch((caught) => caught);
      expect(error).toBeInstanceOf(IdempotencyKeyTaken);
      expect((error as IdempotencyKeyTaken).existingId).toBe(first.id);
      expect(await messages.findByIdempotencyKey("test", "unknown")).toBeUndefined();
    });

    it("replays through api.replay_message: a new message, the same one for the same key", async () => {
      const messages = new PgMessageRepository(api);
      const original = message({ endpointId: "partner-drop" });
      await messages.insert(original);
      const mapping = String(
        (await owner.query("INSERT INTO api.mappings (name) VALUES ('orders in') RETURNING id"))
          .rows[0].id,
      );
      const version = (
        await owner.query(
          "INSERT INTO api.mapping_versions (mapping_id, version, document, sha256) VALUES ($1, 1, '{}', $2) RETURNING id",
          [mapping, Buffer.alloc(32)],
        )
      ).rows[0].id;
      const flow = (
        await owner.query("SELECT flow_id AS id FROM api.messages WHERE id = $1", [original.id])
      ).rows[0].id;
      await owner.query(
        "INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id) VALUES ($1, 1, $2)",
        [flow, version],
      );
      const record = (extra: Partial<ReplayRecord> = {}): ReplayRecord => ({
        id: uuidv7(Date.now()),
        originalId: original.id,
        environment: "test",
        production: false,
        versions: [{ mappingId: mapping, version: 1, status: "draft" }],
        actor: { kind: "token", id: "0123456789abcdef" },
        reason: "mapping fixed",
        idempotencyKey: "replay-1",
        at: new Date(),
        ...extra,
      });
      // Received: still in progress, not replayed.
      await expect(messages.replay(record())).rejects.toMatchObject({ statusCode: 409 });
      await owner.query(
        `SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, $2, NULL, '{"code": "X"}')`,
        [original.id, flow],
      );
      const first = await messages.replay(record());
      expect(first.replayed).toBe(false);
      expect(first.message).toMatchObject({ replayOf: original.id, state: "received" });
      const again = await messages.replay(record());
      expect(again).toEqual({ message: first.message, replayed: true });
      // Versions the configuration does not have, or another message with the same key.
      await expect(
        messages.replay(
          record({ versions: [{ mappingId: mapping, version: 9, status: "draft" }] }),
        ),
      ).rejects.toMatchObject({ statusCode: 422 });
      await expect(messages.replay(record({ originalId: first.message.id }))).rejects.toMatchObject(
        { statusCode: 409 },
      );
      await expect(messages.replay(record({ environment: "production" }))).rejects.toMatchObject({
        statusCode: 404,
      });
      const audit = await owner.query(
        "SELECT action, entity_id FROM api.audit_log WHERE action = 'message.replay'",
      );
      expect(audit.rows).toEqual([{ action: "message.replay", entity_id: original.id }]);
    });

    it("lists newest first, filtered by state, partner, dates and text, a page at a time", async () => {
      const messages = new PgMessageRepository(api);
      const marked = [0, 1, 2].map((n) =>
        message({
          id: uuidv7(Date.parse("2030-01-01T00:00:00Z") + n),
          fileName: `list_50%_${n}.edi`,
          receivedAt: new Date(Date.parse("2030-01-01T00:00:00Z") + n * 60_000),
        }),
      );
      for (const value of marked) await messages.insert(value);
      const ids = (list: StoredMessage[]) => list.map((value) => value.id);

      const all = await messages.list({ environment: "test", text: "50%_", limit: 10 });
      expect(ids(all)).toEqual(ids([...marked].reverse()));
      // _ and % are literal: "50x" matches nothing.
      expect(await messages.list({ environment: "test", text: "50x", limit: 10 })).toEqual([]);
      const page = await messages.list({ environment: "test", text: "50%_", limit: 2 });
      expect(ids(page)).toEqual([marked[2]?.id, marked[1]?.id]);
      const next = await messages.list({
        environment: "test",
        text: "50%_",
        before: page[1]?.id,
        limit: 2,
      });
      expect(ids(next)).toEqual([marked[0]?.id]);
      const window = await messages.list({
        environment: "test",
        partnerId: partner,
        state: "received",
        receivedFrom: new Date("2030-01-01T00:01:00Z"),
        receivedTo: new Date("2030-01-01T00:02:00Z"),
        limit: 10,
      });
      expect(ids(window)).toEqual([marked[1]?.id]);
      expect(await messages.list({ environment: "other", limit: 10 })).toEqual([]);
    });
  });

  describe("PgDuplicateCheck", () => {
    it("names the original of the same content, partner and direction, and nothing else", async () => {
      const messages = new PgMessageRepository(api);
      const duplicates = new PgDuplicateCheck(api);
      const original = message();
      await messages.insert(original);
      const intake = {
        environment: "test",
        direction: "inbound" as const,
        partnerId: partner,
        contentSha256: original.fileSha256,
        messageId: uuidv7(Date.now()),
        interchanges: [],
      };
      expect(await duplicates.check(intake)).toEqual({
        duplicate: true,
        duplicateOf: original.id,
      });
      expect(await duplicates.check({ ...intake, direction: "outbound" })).toEqual({
        duplicate: false,
      });
      expect(await duplicates.check({ ...intake, contentSha256: hex("other") })).toEqual({
        duplicate: false,
      });
      // The original itself is not its own duplicate.
      expect(await duplicates.check({ ...intake, messageId: original.id })).toEqual({
        duplicate: false,
      });
      await duplicates.release(intake.messageId);
    });
  });

  describe("PgEndpointDirectory", () => {
    it("gives the partner of an endpoint by name or id, null for the ERP's, and nothing for an unknown or disabled one", async () => {
      const endpoints = new PgEndpointDirectory(api);
      const idOf = async (name: string) =>
        String(
          (await owner.query("SELECT id FROM api.endpoints WHERE name = $1", [name])).rows[0].id,
        );
      const id = await idOf("partner-drop");
      expect(await endpoints.endpoint("test", "partner-drop")).toEqual({ id, partnerId: partner });
      expect(await endpoints.endpoint("test", "erp-despatch")).toEqual({
        id: await idOf("erp-despatch"),
        partnerId: null,
      });
      expect(await endpoints.endpoint("test", id)).toEqual({ id, partnerId: partner });
      expect(await endpoints.endpoint("test", "nowhere")).toBeUndefined();
      expect(await endpoints.endpoint("other", "partner-drop")).toBeUndefined();
      await owner.query("UPDATE api.endpoints SET enabled = false WHERE name = 'erp-despatch'");
      try {
        expect(await endpoints.endpoint("test", "erp-despatch")).toBeUndefined();
      } finally {
        await owner.query("UPDATE api.endpoints SET enabled = true WHERE name = 'erp-despatch'");
      }
    });
  });

  describe("PgProcessingQueue", () => {
    it("sends the job on the messages queue", async () => {
      const job = {
        type: "message.process",
        version: 1,
        id: uuidv7(Date.now()),
        payload: { messageId: uuidv7(Date.now()) },
      };
      await new PgProcessingQueue(api).send("messages", job as never);
      const { rows } = await owner.query<{ message: unknown }>(
        "SELECT message FROM pgmq.read('messages', 30, 10)",
      );
      expect(rows.map((row) => row.message)).toContainEqual(job);
    });
  });

  // Until #361 is merged here, StoredToken has no environments: the shared behaviour is compared
  // without them, and the column is checked on its own below. Remove the wrapper with #361.
  describeTokenRepository("PostgreSQL", async () => {
    await owner.query("DELETE FROM api.tokens");
    return new PgTokens(api);
  });

  it("keeps the environments of a token, as the api of #361 gives them", async () => {
    const tokens = new PgTokens(api);
    const base = {
      id: "envs",
      name: "envs",
      role: "operator" as const,
      secretHash: "1".repeat(64),
      createdAt: new Date("2026-01-01T00:00:00Z"),
      expiresAt: null,
      revokedAt: null,
      bootstrap: false,
    };
    await tokens.insert({ ...base, environments: ["test", "production"] } as never);
    expect(await tokens.findById("envs")).toMatchObject({ environments: ["test", "production"] });
  });
});
