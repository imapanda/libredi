import { createHash } from "node:crypto";
import { incidentId } from "@libredi/alerts";
import { migrate, PgMessageStore } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { AlertIncidentService } from "../alerts/incidents.ts";
import { AlertSettingsService, defaultSettings } from "../alerts/service.ts";
import { describeTokenRepository } from "../auth/repository.test.ts";
import type { TokenRepository } from "../auth/repository.ts";
import { TokenNotRotatable, TokenService } from "../auth/service.ts";
import { generateToken } from "../auth/tokens.ts";
import { IntakeService } from "../messages/intake.ts";
import {
  DEFAULT_PARTNER_LIMITS,
  PartnerBusy,
  PartnerLimitReached,
} from "../messages/partner-limits.ts";
import { MemoryIntakeArchive } from "../messages/ports.ts";
import {
  ContentTaken,
  IdempotencyKeyTaken,
  type ReplayRecord,
  type StoredMessage,
} from "../messages/repository.ts";
import { uuidv7 } from "../messages/uuid.ts";
import {
  PgAcknowledgementStore,
  PgAlertMessageSource,
  PgAlertOutbox,
  PgAlertSettingsRepository,
} from "./alerts.ts";
import { EnvironmentMissing } from "./configuration.ts";
import {
  PARTNER_USAGE_SQL,
  PgDuplicateCheck,
  PgIntakeUnitOfWork,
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

  /** The id of an endpoint: the intake gives ids since #376, resolving the names of the connectors. */
  const endpointId = async (name: string) =>
    String((await owner.query("SELECT id FROM api.endpoints WHERE name = $1", [name])).rows[0].id);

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
      const fromPartner = message({
        endpointId: await endpointId("partner-drop"),
        partnerId: null,
      });
      await messages.insert(fromPartner);
      expect(await flowOf(fromPartner.id)).toEqual({ name: "orders", direction: "inbound" });

      // The ERP's file is outbound because the intake says so (#326), not because of its flow.
      const fromErp = message({
        endpointId: await endpointId("erp-despatch"),
        partnerId: null,
        direction: "outbound",
      });
      await messages.insert(fromErp);
      expect(await flowOf(fromErp.id)).toEqual({ name: "despatch", direction: "outbound" });
      expect((await messages.findById(fromErp.id))?.partnerId).toBe(partner);

      // A direction the flow of the endpoint does not have: stored as given, without that flow.
      const odd = message({
        endpointId: await endpointId("erp-despatch"),
        partnerId: null,
        direction: "inbound",
      });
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

    it("refuses a message for an environment the database does not have, storing nothing (#419)", async () => {
      const messages = new PgMessageRepository(api);
      const value = message({ environment: "production" });
      const error = await messages.insert(value).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(EnvironmentMissing);
      expect(error).toMatchObject({ statusCode: 503 });
      expect(await messages.findById(value.id)).toBeUndefined();
    });

    it("counts what a partner sent today: its inbound files, and the bytes of the originals (#398)", async () => {
      const messages = new PgMessageRepository(api);
      const other = String(
        (
          await owner.query(
            "INSERT INTO api.partners (environment_id, name) VALUES ((SELECT id FROM api.environments WHERE key = 'test'), 'Usage Retail') RETURNING id",
          )
        ).rows[0].id,
      );
      const now = Date.now();
      const usage = (minutes: number) =>
        messages.partnerUsage("test", other, new Date(), new Date(now - minutes * 60_000));
      const nothing = { files: 0, bytes: 0, recentFiles: 0 };
      expect(await usage(1)).toEqual(nothing);
      const original = message({ partnerId: other, size: 100 });
      await messages.insert(original);
      // The same bytes again: a file, but no new bytes.
      await messages.insert(
        message({
          partnerId: other,
          fileSha256: original.fileSha256,
          size: 100,
          state: "duplicate",
          duplicateOf: original.id,
        }),
      );
      const last = message({ partnerId: other, size: 50 });
      await messages.insert(last);
      // Outbound, or another partner's: not counted.
      await messages.insert(message({ partnerId: other, direction: "outbound", size: 7 }));
      await messages.insert(message({ size: 7 }));
      // The last minute is counted on the messages, by the time the database recorded them
      // (migration 0027), not by the one the caller gave.
      await owner.query(
        "UPDATE api.messages SET recorded_at = $3 WHERE partner_id = $1 AND id <> $2",
        [other, last.id, new Date(now - 5 * 60_000)],
      );
      expect(await usage(1)).toEqual({ files: 3, bytes: 150, recentFiles: 1 });
      expect(await usage(10)).toEqual({ files: 3, bytes: 150, recentFiles: 3 });
      expect(await messages.partnerUsage("production", other, new Date(0), new Date(0))).toEqual(
        nothing,
      );
      // An id no bigint holds is no partner's.
      expect(
        await messages.partnerUsage("test", "9999999999999999999", new Date(0), new Date(0)),
      ).toEqual(nothing);
      // After midnight, nothing yet: by the database's day, whatever the api believes. But the
      // minute goes on.
      await owner.query("UPDATE api.partner_days SET day = day - 1 WHERE partner_id = $1", [other]);
      for (const day of [new Date(0), new Date(now), new Date(now + 86_400_000)]) {
        expect(await messages.partnerUsage("test", other, day, new Date(now - 60_000))).toEqual({
          files: 0,
          bytes: 0,
          recentFiles: 1,
        });
      }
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
        deliverAgain: true,
        flowId: null,
        newOrders: false,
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
      // A key already used gives back its replay before anything else is checked; without one,
      // versions the configuration does not have are refused, and so is the key on another message.
      await expect(
        messages.replay(
          record({
            versions: [{ mappingId: mapping, version: 9, status: "draft" }],
            idempotencyKey: null,
          }),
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
      // Two requests with the same key at once (#583): one replay, which the other gives back, so
      // one job and one audit entry, never two. The key's lock is held meanwhile, so that both are
      // past their first lookup, and in their transactions, before either goes on.
      const holder = await owner.connect();
      let pending: Promise<{ message: StoredMessage; replayed: boolean }[]>;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          "libredi.replay.test.replay-together",
        ]);
        pending = Promise.all([
          messages.replay(record({ idempotencyKey: "replay-together" })),
          messages.replay(record({ idempotencyKey: "replay-together" })),
        ]);
        for (let tries = 0; tries < 250; tries++) {
          const waiting = await owner.query(
            "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
          );
          if (waiting.rows[0].n === 2) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await holder.query("COMMIT");
      } finally {
        holder.release();
      }
      const together = await pending;
      expect(together.map((result) => result.replayed).sort()).toEqual([false, true]);
      expect(together[0]?.message.id).toBe(together[1]?.message.id);
      expect(
        (
          await owner.query(
            "SELECT count(*)::int AS n FROM api.audit_log WHERE action = 'message.replay'",
          )
        ).rows[0].n,
      ).toBe(2);
      // A new copy of the same file is a duplicate of the original, never of its replay, which has
      // the same content and is no duplicate either: the replay is not a candidate at all.
      expect(
        await new PgDuplicateCheck(api).check({
          environment: "test",
          direction: "inbound",
          partnerId: partner,
          contentSha256: original.fileSha256,
          messageId: original.id,
          interchanges: [],
        }),
      ).toEqual({ duplicate: false });
    });

    it("counts the messages per partner and state, and gives the error of a failed one", async () => {
      const messages = new PgMessageRepository(api);
      // A year of its own: the other tests of the file record messages in 2030.
      const since = new Date("2031-01-01T00:00:00Z");
      const at = new Date("2031-01-02T00:00:00Z");
      const failed = message({ receivedAt: at });
      await messages.insert(failed);
      await messages.insert(message({ receivedAt: at }));
      await messages.insert(message({ receivedAt: new Date("2030-12-31T00:00:00Z") }));
      await owner.query(
        `SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, NULL, NULL, '{"code": "PROCESSING_STOPPED", "message": "Stopped."}')`,
        [failed.id],
      );
      expect(
        (await messages.counts("test", since)).sort((a, b) => a.state.localeCompare(b.state)),
      ).toEqual([
        { partnerId: partner, state: "failed", count: 1 },
        { partnerId: partner, state: "received", count: 1 },
      ]);
      expect(await messages.counts("production", since)).toEqual([]);
      expect((await messages.findById(failed.id))?.error).toEqual({
        code: "PROCESSING_STOPPED",
        message: "Stopped.",
      });
    });

    it("names the flow of a message, for a replay with its versions (#439)", async () => {
      const messages = new PgMessageRepository(api);
      const withFlow = message({ endpointId: await endpointId("partner-drop") });
      await messages.insert(withFlow);
      const flow = (await owner.query("SELECT id::text AS id FROM api.flows WHERE name = 'orders'"))
        .rows[0].id;
      expect(await messages.flowOf(withFlow.id)).toBe(flow);
      // From the ERP's endpoint, outbound, without a partner: no flow to find.
      const without = message({ partnerId: null, direction: "outbound" });
      await messages.insert(without);
      expect(await messages.flowOf(without.id)).toBeNull();
      expect(await messages.flowOf(uuidv7(Date.now()))).toBeUndefined();
    });

    it("reads the history the worker records: moves, errors and their positions, documents, outputs, replays (#122)", async () => {
      const messages = new PgMessageRepository(api);
      const value = message({ endpointId: await endpointId("partner-drop") });
      await messages.insert(value);
      const flow = String(
        (await owner.query("SELECT flow_id FROM api.messages WHERE id = $1", [value.id])).rows[0]
          .flow_id,
      );
      // Written as the worker writes it: its store, its role.
      const worker = new pg.Pool({
        connectionString: database.url,
        max: 1,
        options: "-c role=libredi_worker",
      });
      const at = (second: number) => new Date(`2026-11-30T10:00:0${second}.000Z`);
      const issue = {
        code: "UNKNOWN_CODE",
        severity: "error" as const,
        message: "Code 999 is not in the list.",
        expected: null,
        found: "999",
        tag: "BGM",
        element: 1,
        component: null,
        offset: 74,
      };
      try {
        const store = new PgMessageStore();
        await store.record(worker, value.id, {
          from: "received",
          to: "parsed",
          at: at(1),
          component: "worker",
        });
        await store.setDocuments(worker, value.id, "edifact", [
          {
            sha256: hex("tree"),
            size: 10,
            reference: "1",
            messageType: "ORDERS",
            messageVersion: "D.96A",
          },
        ]);
        await store.record(worker, value.id, {
          from: "parsed",
          to: "validated",
          at: at(2),
          component: "worker",
        });
        await store.setDocuments(worker, value.id, "canonical", [
          { sha256: hex("canonical"), size: 20 },
        ]);
        await store.record(worker, value.id, {
          from: "validated",
          to: "mapped",
          at: at(3),
          component: "worker",
          configuration: { flowId: flow, mappingVersionIds: ["orders-in@2"] },
        });
        await store.setOutputs(worker, value.id, [
          { name: "orders.csv", sha256: hex("csv"), size: 5 },
        ]);
        await store.markDelivered(worker, value.id, hex("csv"), at(4));
        await store.record(worker, value.id, {
          from: "mapped",
          to: "failed",
          at: at(5),
          component: "worker",
          error: {
            code: "UNKNOWN_CODE",
            message: "Code 999 is not in the list.",
            issues: [issue],
            issueCount: 3,
          },
        });
      } finally {
        await worker.end();
      }
      const replay = uuidv7(Date.now());
      await owner.query(
        `INSERT INTO api.messages (id, environment_id, direction, partner_id, file_sha256, state, replay_of, received_at)
          SELECT $1, environment_id, direction, partner_id, file_sha256, 'received', id, '2026-11-30T11:00:00Z'
          FROM api.messages WHERE id = $2`,
        [replay, value.id],
      );

      const history = await messages.history(value.id);
      expect(history?.transitions.map((t) => [t.from, t.to, t.component, t.flowId])).toEqual([
        ["received", "parsed", "worker", flow],
        ["parsed", "validated", "worker", flow],
        ["validated", "mapped", "worker", flow],
        ["mapped", "failed", "worker", flow],
      ]);
      expect(history?.transitions[2]?.mappingVersions).toEqual(["orders-in@2"]);
      expect(history?.transitions[3]?.error).toEqual({
        code: "UNKNOWN_CODE",
        message: "Code 999 is not in the list.",
      });
      expect(history?.transitionsTruncated).toBe(false);
      expect(history?.error).toEqual({
        code: "UNKNOWN_CODE",
        message: "Code 999 is not in the list.",
        issues: [issue],
        issueCount: 3,
      });
      expect(history?.documents).toEqual([
        {
          position: 1,
          reference: "1",
          messageType: "ORDERS",
          messageVersion: "D.96A",
          edifact: { sha256: hex("tree"), size: 10 },
          canonical: { sha256: hex("canonical"), size: 20 },
        },
      ]);
      expect(history?.outputs).toEqual([
        {
          version: 1,
          createdAt: expect.any(Date),
          mappings: [],
          files: [
            {
              fileName: "orders.csv",
              sha256: hex("csv"),
              size: 5,
              deliveredAt: at(4),
              receipt: null,
            },
          ],
        },
      ]);
      expect(history?.replays).toEqual([
        { id: replay, state: "received", receivedAt: new Date("2026-11-30T11:00:00Z") },
      ]);
      expect(history?.acknowledgements).toEqual({
        requested: null,
        awaitedSince: null,
        count: 0,
        items: [],
      });
      expect(await messages.history(uuidv7(Date.now()))).toBeUndefined();
    });

    it("reads the acknowledgements of a message, both ways, and what became of ours (#684)", async () => {
      const messages = new PgMessageRepository(api);
      const order = message();
      const answer = message();
      const despatch = message({ direction: "outbound" });
      for (const value of [order, answer, despatch]) await messages.insert(value);
      const worker = new pg.Pool({
        connectionString: database.url,
        max: 1,
        options: "-c role=libredi_worker",
      });
      const store = new PgMessageStore();
      const at = new Date("2030-10-15T08:00:00Z");
      const ours = { sha256: hex("our contrl"), at };
      try {
        await store.recordAcknowledgementsSent(worker, order.id, [
          {
            sha256: ours.sha256,
            size: 210,
            name: "12.contrl.edi",
            position: 1,
            interchange: "IC000112",
            outcome: "accepted",
            reference: "12",
          },
        ]);
        const sent = {
          direction: "sent",
          position: 1,
          interchange: "IC000112",
          outcome: "accepted",
          at: expect.any(Date),
          file: { fileName: "12.contrl.edi", sha256: ours.sha256, size: 210 },
          reference: "12",
          deliveredAt: null,
          failedAt: null,
          error: null,
          messageId: null,
          applied: null,
        };
        const read = async (id: string) => (await messages.history(id))?.acknowledgements;
        expect(await read(order.id)).toEqual({
          requested: null,
          awaitedSince: null,
          count: 1,
          items: [sent],
        });
        const error = { code: "REFUSED", message: "The server refused the password." };
        await store.acknowledgementResult(worker, order.id, { ...ours, error });
        expect((await read(order.id))?.items).toEqual([{ ...sent, failedAt: at, error }]);
        await store.acknowledgementResult(worker, order.id, ours);
        expect((await read(order.id))?.items).toEqual([{ ...sent, deliveredAt: at }]);

        const parties = { sender: "9520000000035", recipient: "9520000000011" };
        await store.setSent(worker, despatch.id, { reference: "IC000684", ...parties }, true);
        for (const [from, to] of [
          ["received", "parsed"],
          ["parsed", "validated"],
          ["validated", "mapped"],
          ["mapped", "delivered"],
        ] as const) {
          await store.record(worker, despatch.id, { from, to, at, component: "worker" });
        }
        expect(await read(despatch.id)).toEqual({
          requested: true,
          awaitedSince: expect.any(Date),
          count: 0,
          items: [],
        });
        await store.record(worker, despatch.id, {
          from: "delivered",
          to: "acknowledged",
          at,
          component: "worker",
        });
        await store.recordAcknowledgementsReceived(worker, answer.id, [
          { messageId: despatch.id, outcome: "accepted", applied: true },
        ]);
        expect(await read(despatch.id)).toEqual({
          requested: true,
          awaitedSince: null,
          count: 1,
          items: [
            {
              ...sent,
              direction: "received",
              interchange: "IC000684",
              file: { fileName: answer.fileName, sha256: answer.fileSha256, size: answer.size },
              reference: null,
              messageId: answer.id,
              applied: true,
            },
          ],
        });
        // One CONTRL may answer several messages: each shows its own answer, with the same file.
        const other = message({ direction: "outbound" });
        await messages.insert(other);
        await store.setSent(worker, other.id, { reference: "IC000685", ...parties }, true);
        const second = message();
        await messages.insert(second);
        await store.recordAcknowledgementsReceived(worker, second.id, [
          { messageId: despatch.id, outcome: "rejected", applied: false },
          { messageId: other.id, outcome: "received", applied: true },
        ]);
        const both = await read(despatch.id);
        expect(both?.count).toBe(2);
        expect(both?.items.map((item) => [item.interchange, item.outcome, item.applied])).toEqual([
          ["IC000684", "accepted", true],
          ["IC000684", "rejected", false],
        ]);
        expect((await read(other.id))?.items).toMatchObject([
          { interchange: "IC000685", outcome: "received", messageId: second.id },
        ]);
      } finally {
        await worker.end();
      }
    });

    it("sends again a CONTRL whose delivery was given up: the same job, once (#684)", async () => {
      const messages = new PgMessageRepository(api);
      const order = message();
      await messages.insert(order);
      const worker = new pg.Pool({
        connectionString: database.url,
        max: 1,
        options: "-c role=libredi_worker",
      });
      const store = new PgMessageStore();
      const sha256 = hex("a contrl to send again");
      const job = {
        type: "transport.deliver",
        version: 1,
        messageId: order.id,
        environment: "test",
        enqueuedAt: "2030-10-15T08:00:00.000Z",
        payload: { endpoint: "partner-in", fileName: "13.contrl.edi", archiveSha256: sha256 },
      };
      const resend = (environment = "test") =>
        messages.resendAcknowledgement(environment, order.id, sha256);
      /** The jobs and the dead letters of the message, as the connectors see them. */
      const queued = async (queue: string, path: string) =>
        (
          await owner.query(
            `SELECT message FROM pgmq.q_${queue} WHERE message #>> $1 = $2 ORDER BY msg_id`,
            [path, order.id],
          )
        ).rows.map((row) => row.message);
      const jobs = () => queued("connectors_deliver", "{messageId}");
      const letters = () => queued("connectors_deliver_dlq", "{message,messageId}");
      const given = { sha256, at: new Date("2030-10-15T08:05:00Z") };
      const error = { code: "REFUSED", message: "The server refused the password." };
      try {
        expect(await resend()).toBe("unknown");
        await store.recordAcknowledgementsSent(worker, order.id, [
          {
            sha256,
            size: 210,
            name: "13.contrl.edi",
            position: 1,
            interchange: "IC000113",
            outcome: "accepted",
            reference: "13",
          },
        ]);
        expect(await resend()).toBe("not-failed");
        await store.acknowledgementResult(worker, order.id, { ...given, error });
        // Its letter was sent again by hand, or removed.
        expect(await resend()).toBe("no-job");
        // The letter of the CONTRL, and that of another file of the message, which stays.
        const other = { ...job, payload: { ...job.payload, archiveSha256: hex("orders.csv") } };
        for (const message of [other, job]) {
          await owner.query("SELECT pgmq.send('connectors_deliver_dlq', $1::jsonb)", [
            JSON.stringify({ id: "7", message, reason: "REFUSED", attempts: 5 }),
          ]);
        }
        expect(await resend("production")).toBe("unknown");
        // An operator is moving the letter in SQL (docs/operations.md), not committed yet: the call
        // waits, and finds nothing left to send.
        const hand = await owner.connect();
        try {
          await hand.query("BEGIN");
          await hand.query(
            "DELETE FROM pgmq.q_connectors_deliver_dlq WHERE message #>> '{message,payload,archiveSha256}' = $1",
            [sha256],
          );
          const meanwhile = resend();
          await new Promise((resolve) => setTimeout(resolve, 200));
          await hand.query("COMMIT");
          expect(await meanwhile).toBe("no-job");
        } finally {
          hand.release();
        }
        expect(await jobs()).toEqual([]);
        await owner.query(
          "SELECT pgmq.send('connectors_deliver_dlq', $1::jsonb, '{\"x-group\": \"partner-in\"}'::jsonb)",
          [JSON.stringify({ id: "7", message: job, reason: "REFUSED", attempts: 5 })],
        );
        // Two people at the same moment: it leaves once.
        expect((await Promise.all([resend(), resend()])).sort()).toEqual(["not-failed", "sent"]);
        const { rows: headers } = await owner.query(
          "SELECT headers FROM pgmq.q_connectors_deliver WHERE message ->> 'messageId' = $1",
          [order.id],
        );
        expect(headers).toEqual([{ headers: { "x-group": "partner-in" } }]);
        expect(await jobs()).toEqual([job]);
        expect((await letters()).map((letter) => letter.message)).toEqual([other]);
        const read = async () => (await messages.history(order.id))?.acknowledgements.items[0];
        expect(await read()).toMatchObject({ failedAt: null, error: null, deliveredAt: null });
        // It fails again: the same way once more, or arrives.
        await store.acknowledgementResult(worker, order.id, { ...given, error });
        expect(await read()).toMatchObject({ failedAt: given.at, error });
        await store.acknowledgementResult(worker, order.id, given);
        expect(await resend()).toBe("not-failed");
      } finally {
        await worker.end();
      }
      // The worker has no right to it: sending again is a person's decision, audited by the api.
      await expect(
        owner.query(
          "SET LOCAL ROLE libredi_worker; SELECT api.resend_acknowledgement('test', gen_random_uuid(), '')",
        ),
      ).rejects.toThrow(/permission denied/);
    });

    it("names the flow and the mapping versions that mapped a message, made its output, and a replay was given (#452)", async () => {
      const messages = new PgMessageRepository(api);
      const value = message({ endpointId: await endpointId("partner-drop") });
      await messages.insert(value);
      const { flow_id: flow, name: flowName } = (
        await owner.query(
          "SELECT f.id::text AS flow_id, f.name FROM api.messages m JOIN api.flows f ON f.id = m.flow_id WHERE m.id = $1",
          [value.id],
        )
      ).rows[0];
      const mapping = String(
        (
          await owner.query(
            "INSERT INTO api.mappings (name) VALUES ('orders-in, named') RETURNING id",
          )
        ).rows[0].id,
      );
      const version = async (number: number) =>
        String(
          (
            await owner.query(
              `INSERT INTO api.mapping_versions (mapping_id, version, document, sha256)
                VALUES ($1, $2, '{}', sha256(convert_to($3, 'UTF8'))) RETURNING id`,
              [mapping, number, `version ${number}`],
            )
          ).rows[0].id,
        );
      const [v1, v2] = [await version(1), await version(2)];
      const worker = new pg.Pool({
        connectionString: database.url,
        max: 1,
        options: "-c role=libredi_worker",
      });
      try {
        const store = new PgMessageStore();
        for (const [from, to] of [
          ["received", "parsed"],
          ["parsed", "validated"],
        ] as const) {
          await store.record(worker, value.id, { from, to, at: new Date(), component: "worker" });
        }
        await store.record(worker, value.id, {
          from: "validated",
          to: "mapped",
          at: new Date("2026-11-30T10:00:03.000Z"),
          component: "worker",
          configuration: { flowId: flow, mappingVersionIds: [v2] },
        });
        // The output, with the versions that made it, as the worker records it.
        await worker.query("SELECT api.worker_record_output($1, $2::bigint[], $3::jsonb)", [
          value.id,
          [v2],
          JSON.stringify([{ sha256: hex("named csv"), size: 5, fileName: "orders.csv" }]),
        ]);
      } finally {
        await worker.end();
      }
      const replay = uuidv7(Date.now());
      await owner.query(
        `INSERT INTO api.messages (id, environment_id, direction, partner_id, flow_id, file_sha256, state, replay_of, replay_mapping_version_ids)
          SELECT $1, environment_id, direction, partner_id, flow_id, file_sha256, 'received', id, $3::bigint[]
          FROM api.messages WHERE id = $2`,
        [replay, value.id, [v1]],
      );

      const named = (id: string, number: number) => ({
        versionId: id,
        mappingId: mapping,
        name: "orders-in, named",
        version: number,
      });
      const history = await messages.history(value.id);
      expect(history?.transitions.find((t) => t.to === "mapped")).toMatchObject({
        flowId: flow,
        flowName,
        mappingVersions: [v2],
        mappings: [named(v2, 2)],
      });
      expect(history?.transitions[0]?.mappings).toEqual([]);
      expect(history?.outputs[0]?.mappings).toEqual([named(v2, 2)]);
      expect(history?.replayedWith).toBeNull();
      const replayed = await messages.history(replay);
      expect(replayed?.replayedWith).toEqual([named(v1, 1)]);
      expect(replayed?.transitions).toEqual([]);

      // A history cut at its first 500 moves still names what mapped the message last.
      await owner.query(
        `INSERT INTO api.transitions (message_id, from_state, to_state, component, flow_id)
          SELECT $1, 'received', 'parsed', 'worker', $2::bigint FROM generate_series(1, 500)`,
        [replay, flow],
      );
      await owner.query(
        `INSERT INTO api.transitions (message_id, from_state, to_state, component, flow_id, mapping_version_ids, at)
          VALUES ($1, 'validated', 'mapped', 'worker', $2::bigint, $3::bigint[], '2026-11-30T12:00:00Z')`,
        [replay, flow, [v1]],
      );
      const long = await messages.history(replay);
      expect(long?.transitionsTruncated).toBe(true);
      expect(long?.transitions.some((t) => t.to === "mapped")).toBe(false);
      expect(long?.processedWith).toEqual({
        flow: { id: flow, name: flowName },
        mappings: [named(v1, 1)],
        at: new Date("2026-11-30T12:00:00Z"),
      });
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
      // The start of an id, from its first group; a part of its end is not looked for.
      const id = marked[1]?.id as string;
      expect(
        ids(await messages.list({ environment: "test", text: id.toUpperCase(), limit: 10 })),
      ).toEqual([id]);
      expect(
        ids(await messages.list({ environment: "test", text: id.slice(0, 13), limit: 10 })),
      ).toContain(id);
      expect(
        ids(await messages.list({ environment: "test", text: id.slice(20), limit: 10 })),
      ).toEqual([]);
    });

    it("pages in the order of reception, whatever the order the files were recorded in", async () => {
      const messages = new PgMessageRepository(api);
      const at = (minute: number) => new Date(Date.parse("2031-01-01T00:00:00Z") + minute * 60_000);
      // Recorded in this order, each later than all it gives: a connector had kept some back. Two
      // came at the same moment.
      const recorded = [5, 1, 4, 4, 2].map((minute, n) =>
        message({
          id: uuidv7(Date.parse("2031-06-01T00:00:00Z") + n),
          fileName: `late-${minute}-${n}.edi`,
          receivedAt: at(minute),
        }),
      );
      for (const value of recorded) await messages.insert(value);
      const names: (string | null)[] = [];
      let before: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const [found] = await messages.list({
          environment: "test",
          text: "late-",
          limit: 1,
          before,
        });
        if (found === undefined) break;
        names.push(found.fileName);
        before = found.id;
      }
      expect(names).toEqual([
        "late-5-0.edi",
        "late-4-3.edi",
        "late-4-2.edi",
        "late-2-4.edi",
        "late-1-1.edi",
      ]);
      // The message the page before stopped at is gone (retention): the time in its id stands for
      // it, and nothing received before is skipped.
      const gone = uuidv7(at(4.5).getTime());
      const rest = await messages.list({
        environment: "test",
        text: "late-",
        before: gone,
        limit: 10,
      });
      expect(rest.map((value) => value.fileName)).toEqual(names.slice(1));
      // An id without a time, which no message ever had: from the newest, rather than nothing.
      const other = await messages.list({
        environment: "test",
        text: "late-",
        before: "11111111-1111-4111-8111-111111111111",
        limit: 10,
      });
      expect(other.map((value) => value.fileName)).toEqual(names);
    });
  });

  describe("the count of a partner's files (#479)", () => {
    // An environment of its own: the files below, thousands of them and some old, would be
    // failed or stuck messages for the tests of the alerts of "test".
    let count: string;
    beforeAll(async () => {
      count = String(
        (
          await owner.query(
            "INSERT INTO api.environments (key, name) VALUES ('count', 'Count') RETURNING id",
          )
        ).rows[0].id,
      );
    });

    it("reads the time the database recorded a file, not the one its caller gave", async () => {
      const messages = new PgMessageRepository(api);
      const later = String(
        (
          await owner.query(
            "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Later Retail') RETURNING id",
            [count],
          )
        ).rows[0].id,
      );
      const now = Date.now();
      // Said to be received in 2099, and before the day: recorded now, both are counted now.
      for (const receivedAt of [new Date("2099-01-01Z"), new Date("2001-01-01Z")]) {
        await messages.insert(message({ environment: "count", partnerId: later, receivedAt }));
      }
      const usage = await messages.partnerUsage(
        "count",
        later,
        new Date(now - 3_600_000),
        new Date(now - 60_000),
      );
      expect(usage).toMatchObject({ files: 2, recentFiles: 2 });
    });

    it("counts for each file those before it, when they come together through several replicas", async () => {
      const crowd = String(
        (
          await owner.query(
            "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Crowd Retail') RETURNING id",
            [count],
          )
        ).rows[0].id,
      );
      // Each unit of work on a connection of its own, as the api's: it counts, then records.
      const seen = await Promise.all(
        Array.from({ length: 24 }, () =>
          new PgIntakeUnitOfWork(api).run(async ({ messages }) => {
            await messages.lockPartner?.("count", crowd);
            const before = await messages.partnerUsage("count", crowd, new Date(), new Date());
            await messages.insert(message({ environment: "count", partnerId: crowd, size: 10 }));
            return before;
          }),
        ),
      );
      const files = seen.map((usage) => usage.files).sort((a, b) => a - b);
      expect(files).toEqual(Array.from({ length: 24 }, (_, i) => i));
      for (const usage of seen) expect(usage.bytes).toBe(usage.files * 10);
    });

    it("reads as few rows for the thousandth file of a day as for the first (#853)", async () => {
      const bulk = String(
        (
          await owner.query(
            "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Bulk Retail') RETURNING id",
            [count],
          )
        ).rows[0].id,
      );
      let sent = 0;
      /** Files of the partner, each in its transaction, and nine times as many of others. */
      const send = async (files: number) => {
        const [first, last] = [sent + 1, sent + files];
        await owner.query(
          `INSERT INTO api.archive_objects (sha256, size)
            SELECT sha256(('bulk ' || n)::bytea), 10 FROM generate_series($1::int, $2::int) n`,
          [first, last],
        );
        await owner.query(
          `WITH others AS (
            INSERT INTO api.partners (environment_id, name)
            SELECT $1, 'Bulk ' || $2 || ' ' || o FROM generate_series(1, 9) o RETURNING id)
          INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256)
            SELECT $1, 'inbound', others.id, sha256(('bulk ' || n)::bytea)
            FROM generate_series($2::int, $3::int) n CROSS JOIN others`,
          [count, first, last],
        );
        await owner.query(
          `DO $$ BEGIN
            FOR n IN ${first}..${last} LOOP
              INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256)
                VALUES (${count}, 'inbound', ${bulk}, sha256(('bulk ' || n)::bytea));
              COMMIT;
            END LOOP;
          END $$`,
        );
        sent = last;
        await owner.query("ANALYZE api.messages, api.partner_days");
      };
      /** The rows that each step of a plan went through, those it left out included. */
      type Step = Record<string, number | undefined> & { Plans?: Step[] };
      const rowsOf = (step: Step): number =>
        ((step["Actual Rows"] ?? 0) + (step["Rows Removed by Filter"] ?? 0)) *
          (step["Actual Loops"] ?? 1) +
        (step.Plans ?? []).reduce((sum, inner) => sum + rowsOf(inner), 0);
      /** As if none was of the last minute: those, as many as its limit, are read one by one. */
      const soon = () => new Date(Date.now() + 60_000);
      const read = async () => {
        const client = await owner.connect();
        try {
          await client.query("BEGIN");
          // Which index the count can use is the question, not whether this table is small.
          await client.query("SET LOCAL enable_seqscan = off");
          const { rows } = await client.query(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${PARTNER_USAGE_SQL}`,
            ["count", bulk, soon()],
          );
          return rowsOf(rows[0]["QUERY PLAN"][0].Plan);
        } finally {
          await client.query("ROLLBACK").catch(() => {});
          client.release();
        }
      };
      // A few, whatever the day, where reading the day gives a row for each file. Not the same few
      // each time: while another transaction is open (autovacuum's ANALYZE is enough), the versions
      // of the partner's row are not cleaned up, and its key has an entry for each page of them.
      await send(100);
      expect(await read()).toBeLessThan(100);
      await send(900);
      expect(await read()).toBeLessThan(100);
      expect(
        await new PgMessageRepository(api).partnerUsage("count", bulk, new Date(), soon()),
      ).toEqual({ files: 1000, bytes: 10_000, recentFiles: 0 });
    });
  });

  describe("the alerts of the console", () => {
    it("finds the failed and the stuck messages and keeps the acknowledgements, once", async () => {
      const messages = new PgMessageRepository(api);
      const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
      const failed = message({ receivedAt: hoursAgo(3), fileName: "failed-alert.edi" });
      const stuck = message({ receivedAt: hoursAgo(2), fileName: "stuck-alert.edi" });
      const fresh = message({ receivedAt: new Date(), fileName: "fresh-alert.edi" });
      for (const value of [failed, stuck, fresh]) await messages.insert(value);
      const worker = new pg.Pool({
        connectionString: database.url,
        max: 1,
        options: "-c role=libredi_worker",
      });
      try {
        await new PgMessageStore().record(worker, failed.id, {
          from: "received",
          to: "failed",
          at: hoursAgo(2.5),
          component: "worker",
          error: { code: "EDI-STRUCTURE-001", message: "The interchange is not closed." },
        });
      } finally {
        await worker.end();
      }

      const settings = new AlertSettingsService();
      const store = new PgAcknowledgementStore(api);
      const incidents = new AlertIncidentService(settings, new PgAlertMessageSource(api), store);
      const listed = await incidents.list("test", 500);
      expect(listed.truncated).toBe(false);
      const mine = listed.items
        .filter((item) => [failed.id, stuck.id, fresh.id].includes(item.messageId))
        .sort((a, b) => a.kind.localeCompare(b.kind));
      expect(mine.map((item) => [item.messageId, item.kind, item.fileName, item.partner])).toEqual([
        [failed.id, "failed", "failed-alert.edi", "Sample Retail"],
        [stuck.id, "stuck", "stuck-alert.edi", "Sample Retail"],
      ]);
      expect(mine[0]?.error).toEqual({
        code: "EDI-STRUCTURE-001",
        message: "The interchange is not closed.",
      });
      expect(mine[0]?.incident).toBe(
        incidentId("failed", {
          id: failed.id,
          environment: "test",
          state: "failed",
          since: mine[0]?.since as Date,
        }),
      );
      expect((await incidents.list("production", 500)).items).toEqual([]);

      const first = await incidents.acknowledge("test", mine[0]?.incident as string, {
        tokenId: "token-1",
        note: "On it",
      });
      expect(first?.created).toBe(true);
      const second = await incidents.acknowledge("test", mine[0]?.incident as string, {
        tokenId: "token-2",
        note: null,
      });
      expect(second?.created).toBe(false);
      expect(second?.item.acknowledged).toEqual(first?.item.acknowledged);
      const after = (await incidents.list("test", 500)).items.find(
        (item) => item.messageId === failed.id,
      );
      expect(after?.acknowledged).toEqual({
        at: expect.any(Date),
        tokenId: "token-1",
        note: "On it",
      });
      expect(
        await incidents.acknowledge("test", "0".repeat(64), { tokenId: "t", note: null }),
      ).toBe(undefined);
      // The worker never reads them.
      await expect(
        (async () => {
          const reader = new pg.Pool({
            connectionString: database.url,
            max: 1,
            options: "-c role=libredi_worker",
          });
          try {
            await reader.query("SELECT 1 FROM api.alert_acknowledgements");
          } finally {
            await reader.end();
          }
        })(),
      ).rejects.toThrow(/permission denied/);
    });

    it("waits for the acknowledgements asked of partners only, and lists those of ours that did not arrive (#653)", async () => {
      const messages = new PgMessageRepository(api);
      const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
      const worker = new pg.Pool({
        connectionString: database.url,
        max: 1,
        options: "-c role=libredi_worker",
      });
      const store = new PgMessageStore();
      const delivered = async (
        direction: "inbound" | "outbound",
        asks?: boolean,
      ): Promise<string> => {
        const value = message({ receivedAt: daysAgo(2), direction });
        await messages.insert(value);
        if (direction === "outbound") {
          const sent = {
            reference: `IC${value.id.slice(-6)}`,
            sender: "9520000000035",
            recipient: "9520000000011",
          };
          await store.setSent(worker, value.id, sent, asks);
        }
        for (const [from, to] of [
          ["received", "parsed"],
          ["parsed", "validated"],
          ["validated", "mapped"],
          ["mapped", "delivered"],
        ] as const) {
          await store.record(worker, value.id, { from, to, at: new Date(), component: "worker" });
        }
        await owner.query("UPDATE api.transitions SET at = $2 WHERE message_id = $1", [
          value.id,
          daysAgo(1),
        ]);
        await owner.query(
          "UPDATE api.interchanges SET acknowledgement_awaited_since = $2 WHERE message_id = $1 AND acknowledgement_awaited_since IS NOT NULL",
          [value.id, daysAgo(1)],
        );
        return value.id;
      };
      try {
        const [toErp, asked, silent, unknown] = [
          await delivered("inbound"),
          await delivered("outbound", true),
          await delivered("outbound", false),
          // Sent before the migration, or by a worker of the version before.
          await delivered("outbound"),
        ];
        const answered = { sha256: "c0".repeat(32), at: daysAgo(1) };
        await store.recordAcknowledgementsSent(worker, toErp as string, [
          {
            sha256: answered.sha256,
            size: 200,
            name: "12.contrl.edi",
            position: 1,
            interchange: "IC000112",
            outcome: "accepted",
            reference: "12",
          },
        ]);
        const settings = new AlertSettingsService();
        await settings.save("test", {
          failed: true,
          stuckAfterMinutes: null,
          acknowledgementWithinMinutes: 60,
          consoleUrl: "https://libredi.example.com",
          channels: [],
        });
        const incidents = new AlertIncidentService(
          settings,
          new PgAlertMessageSource(api),
          new PgAcknowledgementStore(api),
        );
        const listed = async () =>
          (await incidents.list("test", 500)).items
            .filter((item) => [toErp, asked, silent, unknown].includes(item.messageId))
            .map((item) => [item.messageId, item.kind, item.error?.code ?? null]);
        const waiting = [
          [asked, "missing-acknowledgement", null],
          [unknown, "missing-acknowledgement", null],
        ];
        expect((await listed()).sort()).toEqual(waiting.sort());
        const error = { code: "REFUSED", message: "The server refused the password." };
        await store.acknowledgementResult(worker, toErp as string, { ...answered, error });
        expect((await listed()).sort()).toEqual(
          [...waiting, [toErp, "acknowledgement-not-delivered", "REFUSED"]].sort(),
        );
        await store.acknowledgementResult(worker, toErp as string, answered);
        expect((await listed()).sort()).toEqual(waiting.sort());
      } finally {
        await worker.end();
      }
    });

    it("keeps the alert settings of each environment, which the worker reads (#548)", async () => {
      const settings = new AlertSettingsService(
        new PgAlertSettingsRepository(api),
        new PgAlertOutbox(api),
      );
      expect(await settings.view("test")).toEqual({
        settings: expect.objectContaining({ environment: "test", channels: [] }),
        savedAt: null,
      });
      const input = {
        failed: true,
        stuckAfterMinutes: 45,
        acknowledgementWithinMinutes: 1440,
        consoleUrl: "https://edi.example.org",
        channels: [
          { type: "email" as const, to: ["edi-team@example.org"], endpoint: "alerts-mail" },
          {
            type: "webhook" as const,
            url: "https://hooks.example.org/edi",
            endpoint: "alerts-hook",
          },
        ],
      };
      const first = await settings.save("test", input);
      const read = await settings.view("test");
      expect(read.savedAt).toEqual(first.savedAt);
      expect(read.settings).toEqual({
        ...input,
        environment: "test",
        channels: [input.channels[0], { ...input.channels[1], secret: "" }],
      });
      // Saved again: replaced, and the other environment untouched.
      await settings.save("test", { ...input, stuckAfterMinutes: null, channels: [] });
      expect((await settings.get("test")).stuckAfterMinutes).toBeNull();
      expect((await settings.view("production")).savedAt).toBeNull();
      // The incidents of the console use the saved thresholds, as the worker's sweeps do.
      expect((await settings.get("test")).acknowledgementWithinMinutes).toBe(1440);

      // The row is an entry of the worker's file, without the environment and without a secret.
      const reader = new pg.Pool({
        connectionString: database.url,
        max: 1,
        options: "-c role=libredi_worker",
      });
      try {
        await settings.save("test", input);
        const { rows } = await reader.query("SELECT api.worker_alert_settings('test') AS s");
        expect(rows[0].s).toEqual({
          failed: true,
          stuckAfterMinutes: 45,
          acknowledgementWithinMinutes: 1440,
          consoleUrl: "https://edi.example.org",
          channels: input.channels,
        });
        await expect(reader.query("SELECT 1 FROM api.alert_settings")).rejects.toThrow(
          /permission denied/,
        );

        // A test alert is a request the worker's next sweep takes, once.
        const asked = await settings.sendTest("test");
        expect(asked).toEqual({ id: expect.stringMatching(/^[0-9a-f]{64}$/), channels: 2 });
        // One request at most waits per environment.
        await expect(settings.sendTest("test")).rejects.toThrow(/already waits/);
        const taken = await reader.query("SELECT id FROM api.worker_take_alert_tests('test')");
        expect(taken.rows).toEqual([{ id: asked.id }]);
        expect(
          (await reader.query("SELECT id FROM api.worker_take_alert_tests('test')")).rows,
        ).toEqual([]);
        // Taken: another may be asked.
        const waiting = await settings.sendTest("test");
        expect(waiting.id).not.toBe(asked.id);

        // A request no sweep takes (the file is used, or the channels went) does not block the
        // tests for good: after 10 minutes a new one replaces it, and the worker drops it unsent.
        await expect(settings.sendTest("test")).rejects.toThrow(/already waits/);
        await owner.query(
          "UPDATE api.alert_tests SET requested_at = now() - interval '11 minutes' WHERE id = $1",
          [waiting.id],
        );
        const replacing = await settings.sendTest("test");
        expect(
          (await owner.query("SELECT id FROM api.alert_tests WHERE taken_at IS NULL")).rows,
        ).toEqual([{ id: replacing.id }]);
        await owner.query(
          "UPDATE api.alert_tests SET requested_at = now() - interval '11 minutes' WHERE id = $1",
          [replacing.id],
        );
        expect(
          (await reader.query("SELECT id FROM api.worker_take_alert_tests('test')")).rows,
        ).toEqual([]);
        expect(
          (await owner.query("SELECT id FROM api.alert_tests WHERE id = $1", [replacing.id])).rows,
        ).toEqual([]);
      } finally {
        await reader.end();
      }
    });

    it("answers the defaults for a stored row it cannot read, which can be saved over", async () => {
      const settings = new AlertSettingsService(
        new PgAlertSettingsRepository(api),
        new PgAlertOutbox(api),
      );
      const environment = (await owner.query("SELECT id FROM api.environments WHERE key = 'test'"))
        .rows[0].id;
      for (const broken of [
        { channels: [null] },
        { failed: true, channels: [{ type: "sms" }] },
        {
          failed: "yes",
          stuckAfterMinutes: null,
          acknowledgementWithinMinutes: null,
          consoleUrl: "https://edi.example.org",
          channels: [],
        },
      ]) {
        await owner.query(
          `INSERT INTO api.alert_settings (environment_id, settings) VALUES ($1, $2::jsonb)
            ON CONFLICT (environment_id) DO UPDATE SET settings = EXCLUDED.settings`,
          [environment, JSON.stringify(broken)],
        );
        // Edited by hand: the worker logs it and alerts from its file; the api shows the defaults,
        // and when it was saved, which who saves over it may name.
        expect(await settings.view("test")).toEqual({
          settings: defaultSettings("test"),
          savedAt: expect.any(Date),
        });
      }
      await settings.save("test", {
        failed: true,
        stuckAfterMinutes: 60,
        acknowledgementWithinMinutes: null,
        consoleUrl: "https://edi.example.org",
        channels: [{ type: "email", to: ["edi-team@example.org"], endpoint: "alerts-mail" }],
      });
      expect((await settings.view("test")).savedAt).not.toBeNull();
      await owner.query("DELETE FROM api.alert_settings WHERE environment_id = $1", [environment]);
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

    it("finds the original of an ERP file, recorded with its flow's partner (#427)", async () => {
      const messages = new PgMessageRepository(api);
      const duplicates = new PgDuplicateCheck(api);
      const erp = await endpointId("erp-despatch");
      // A file of the ERP has no partner at intake; it is recorded with the despatch flow's.
      const original = message({ direction: "outbound", partnerId: null, endpointId: erp });
      await messages.insert(original);
      const intake = {
        environment: "test",
        direction: "outbound" as const,
        partnerId: null,
        endpointId: erp,
        contentSha256: original.fileSha256,
        messageId: uuidv7(Date.now()),
        interchanges: [],
      };
      expect(await duplicates.check(intake)).toEqual({
        duplicate: true,
        duplicateOf: original.id,
      });
      // The same copy recorded at the same moment by another request: its original is named,
      // never a raw unique violation (a 500).
      const error = await messages
        .insert({ ...original, id: uuidv7(Date.now()) })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ContentTaken);
      expect((error as ContentTaken).existingId).toBe(original.id);
    });
  });

  describe("a replay that would deliver a file twice (#665, #686)", () => {
    const setup = async () => {
      const messages = new PgMessageRepository(api);
      const mapping = String(
        (
          await owner.query("INSERT INTO api.mappings (name) VALUES ($1) RETURNING id", [
            `twice ${made++}`,
          ])
        ).rows[0].id,
      );
      const version = (
        await owner.query(
          "INSERT INTO api.mapping_versions (mapping_id, version, document, sha256) VALUES ($1, 1, '{}', $2) RETURNING id",
          [mapping, Buffer.alloc(32)],
        )
      ).rows[0].id;
      const original = message({ endpointId: await endpointId("partner-drop") });
      await messages.insert(original);
      const flow = (
        await owner.query("SELECT flow_id AS id FROM api.messages WHERE id = $1", [original.id])
      ).rows[0].id;
      await owner.query("DELETE FROM api.flow_mappings WHERE flow_id = $1", [flow]);
      await owner.query(
        "INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id) VALUES ($1, 1, $2)",
        [flow, version],
      );
      const moved = (id: string, to: string, error: object | null = null) =>
        owner.query("UPDATE api.messages SET state = $2, error = $3::jsonb WHERE id = $1", [
          id,
          to,
          error === null ? null : JSON.stringify(error),
        ]);
      const replay = (
        originalId: string,
        deliverAgain = false,
        idempotencyKey = `twice-${made++}`,
      ) =>
        messages.replay({
          id: uuidv7(Date.now()),
          originalId,
          environment: "test",
          production: false,
          versions: [{ mappingId: mapping, version: 1, status: "draft" }],
          actor: { kind: "token", id: "0123456789abcdef" },
          reason: null,
          idempotencyKey,
          deliverAgain,
          flowId: null,
          newOrders: false,
          at: new Date(),
        });
      await owner.query("ALTER TABLE api.messages DISABLE TRIGGER USER");
      // The one that says what a replay is (0041): a constraint asks for it.
      await owner.query("ALTER TABLE api.messages ENABLE TRIGGER mark_replay");
      onTestFinished(async () => {
        await owner.query("ALTER TABLE api.messages ENABLE TRIGGER USER");
      });
      return { messages, original, moved, replay };
    };
    const refused = { statusCode: 409, problemCode: "WOULD_DELIVER_AGAIN" };

    it("is refused for every message of the file, until it is asked for", async () => {
      const { messages, original, moved, replay } = await setup();
      const failure = { code: "INVALID", message: "x" };
      await moved(original.id, "failed", failure);
      expect(await messages.takenOver([original.id])).toEqual(new Map());
      const first = (await replay(original.id)).message;
      await expect(replay(original.id)).rejects.toMatchObject(refused);
      await moved(first.id, "failed", failure);
      const second = (await replay(first.id)).message;
      await moved(second.id, "delivered");
      for (const id of [original.id, first.id, second.id]) {
        await expect(replay(id), id).rejects.toMatchObject(refused);
      }
      const other = message();
      await messages.insert(other);
      expect(await messages.takenOver([original.id, first.id, second.id, other.id])).toEqual(
        new Map([
          [original.id, { id: second.id, state: "delivered" }],
          [first.id, { id: second.id, state: "delivered" }],
        ]),
      );
      const wanted = (await replay(original.id, true)).message;
      expect(wanted.replayOf).toBe(original.id);
      // Another replay of the same file does not go beside it, in whatever state it is.
      for (const state of ["received", "parsed", "validated", "mapped", "acknowledged"]) {
        await moved(wanted.id, state);
        await expect(replay(first.id), state).rejects.toMatchObject({
          ...refused,
          message: expect.stringContaining(`Message ${wanted.id}, of the same file, is ${state}`),
        });
      }
    });

    it("is not asked about again when a second delivery that was wanted fails", async () => {
      const { original, moved, replay } = await setup();
      await moved(original.id, "delivered");
      const wanted = (await replay(original.id, true)).message;
      await moved(wanted.id, "failed", { code: "PROCESSING_STOPPED", message: "x" });
      expect((await replay(wanted.id)).message.replayOf).toBe(wanted.id);
      // On its way now: the one that failed is not sent beside it.
      await expect(replay(wanted.id)).rejects.toMatchObject(refused);
    });

    it("is refused once what the message replays was delivered after it", async () => {
      const { original, moved, replay } = await setup();
      const failure = { code: "DELIVERY_FAILED", message: "x" };
      await moved(original.id, "failed", failure);
      const second = (await replay(original.id)).message;
      await moved(second.id, "failed", failure);
      // An operator sends the dead letter of the first again: it arrives.
      await owner.query(
        "INSERT INTO api.transitions (message_id, from_state, to_state, component, at) VALUES ($1, 'failed', 'delivered', 'worker', now() + interval '1 second')",
        [original.id],
      );
      await moved(original.id, "delivered");
      await expect(replay(second.id)).rejects.toMatchObject({
        ...refused,
        message: expect.stringContaining(`Message ${original.id}, of the same file, is delivered`),
      });
    });

    it("gives back the replay made with the same key, without asking", async () => {
      const { original, moved, replay } = await setup();
      await moved(original.id, "failed", { code: "INVALID", message: "x" });
      const first = await replay(original.id, false, "the-same-key");
      expect(await replay(original.id, false, "the-same-key")).toEqual({
        message: first.message,
        replayed: true,
      });
    });

    it("is refused for a message that failed once some of its files were delivered", async () => {
      const { original, moved, replay } = await setup();
      const delivered = (id: string) =>
        owner.query(
          `WITH file AS (
              INSERT INTO api.archive_objects VALUES (sha256($1::text::bytea), 1) RETURNING sha256
            ), output AS (
              INSERT INTO api.outputs (message_id, version, mapping_version_ids)
                VALUES ($1::uuid, 1, '{}') RETURNING id
            )
            INSERT INTO api.output_files (output_id, sha256, file_name, delivered_at)
              SELECT output.id, file.sha256, 'a.csv', now() FROM output, file`,
          [id],
        );
      await moved(original.id, "failed", { code: "DELIVERY_FAILED", message: "x" });
      const first = (await replay(original.id)).message;
      await moved(first.id, "failed", { code: "DELIVERY_FAILED", message: "x" });
      await delivered(first.id);
      await expect(replay(first.id)).rejects.toMatchObject({
        ...refused,
        message: expect.stringContaining("Some of its files were delivered before it failed."),
      });
      await expect(replay(original.id)).rejects.toMatchObject({
        ...refused,
        message: expect.stringContaining(`Some files of message ${first.id}`),
      });
      expect((await replay(first.id, true)).replayed).toBe(false);
    });

    it("is refused for a file whose interchanges were received in part", async () => {
      const { original, moved, replay } = await setup();
      await moved(original.id, "failed", { code: "INTERCHANGE_RECEIVED_ALREADY", message: "x" });
      await expect(replay(original.id)).rejects.toMatchObject(refused);
      expect((await replay(original.id, true)).replayed).toBe(false);
    });

    it("is made once by several people at the same moment", async () => {
      const { original, moved, replay } = await setup();
      await moved(original.id, "failed", { code: "INVALID", message: "x" });
      const results = await Promise.allSettled([1, 2, 3, 4].map(() => replay(original.id)));
      expect(results.map((result) => result.status).sort()).toEqual([
        "fulfilled",
        "rejected",
        "rejected",
        "rejected",
      ]);
      for (const result of results) {
        if (result.status === "rejected") expect(result.reason).toMatchObject(refused);
      }
    });
  });

  describe("PgIntakeUnitOfWork", () => {
    const job = (messageId: string) =>
      ({
        type: "message.parse",
        version: 1,
        messageId,
        environment: "test",
        enqueuedAt: new Date().toISOString(),
        payload: { fileSha256: "a".repeat(64) },
      }) as never;
    const jobs = async (messageId: string) =>
      Number(
        (
          await owner.query(
            "SELECT count(*)::int AS n FROM pgmq.q_messages WHERE message->>'messageId' = $1",
            [messageId],
          )
        ).rows[0].n,
      );

    it("writes the message and its job together, in one transaction", async () => {
      const value = message();
      await new PgIntakeUnitOfWork(api).run(async (ports) => {
        await ports.messages.insert(value);
        await ports.queue.send("messages", job(value.id));
      });
      expect((await new PgMessageRepository(api).findById(value.id))?.id).toBe(value.id);
      expect(await jobs(value.id)).toBe(1);
    });

    it("writes neither when the work fails after the message (#369)", async () => {
      const value = message();
      await expect(
        new PgIntakeUnitOfWork(api).run(async (ports) => {
          await ports.messages.insert(value);
          await ports.queue.send("messages", job(value.id));
          throw new Error("the api crashed here");
        }),
      ).rejects.toThrow("the api crashed here");
      expect(await new PgMessageRepository(api).findById(value.id)).toBeUndefined();
      expect(await jobs(value.id)).toBe(0);
    });

    it("says ContentTaken inside the unit of work, which can go on and record the duplicate", async () => {
      const original = message();
      await new PgMessageRepository(api).insert(original);
      const copy = { ...original, id: uuidv7(Date.now()) };
      await new PgIntakeUnitOfWork(api).run(async (ports) => {
        const error = await ports.messages.insert(copy).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ContentTaken);
        // The savepoint undid the refused insert only: the transaction goes on.
        await ports.messages.insert({ ...copy, state: "duplicate", duplicateOf: original.id });
      });
      expect((await new PgMessageRepository(api).findById(copy.id))?.duplicateOf).toBe(original.id);
    });

    it("lets one file in when files of one partner take its last place at once (#480)", async () => {
      // A pool of its own: each intake holds a connection in its unit of work while it waits.
      const pool = new pg.Pool({
        connectionString: database.url,
        max: 8,
        options: "-c role=libredi_api",
      });
      try {
        const busy = String(
          (
            await owner.query(
              "INSERT INTO api.partners (environment_id, name) SELECT id, 'Busy Retail' FROM api.environments WHERE key = 'test' RETURNING id",
            )
          ).rows[0].id,
        );
        const intake = new IntakeService({
          archive: new MemoryIntakeArchive(),
          messages: new PgMessageRepository(pool),
          duplicates: new PgDuplicateCheck(pool),
          queue: new PgProcessingQueue(pool),
          unitOfWork: new PgIntakeUnitOfWork(pool),
          partnerLimits: { ...DEFAULT_PARTNER_LIMITS, filesPerMinute: 1 },
        });
        // All of them pass the early check, which reads no file yet; the lock lets one record.
        const outcomes = await Promise.allSettled(
          Array.from({ length: 4 }, (_, n) =>
            intake.receive({
              environment: "test",
              partnerId: busy,
              bytes: new TextEncoder().encode(`UNB+BUSY${n}'`),
            }),
          ),
        );
        expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
        for (const outcome of outcomes) {
          if (outcome.status === "rejected") {
            expect(outcome.reason).toBeInstanceOf(PartnerLimitReached);
          }
        }
        const recorded = await owner.query("SELECT FROM api.messages WHERE partner_id = $1", [
          busy,
        ]);
        expect(recorded.rowCount).toBe(1);
      } finally {
        await pool.end();
      }
    });

    it("records another partner's file while many of one partner wait for their turn (#776)", async () => {
      const pool = new pg.Pool({
        connectionString: database.url,
        max: 4,
        options: "-c role=libredi_api",
      });
      const elsewhere = await owner.connect();
      try {
        const newPartner = async (name: string) =>
          String(
            (
              await owner.query(
                "INSERT INTO api.partners (environment_id, name) SELECT id, $1 FROM api.environments WHERE key = 'test' RETURNING id",
                [name],
              )
            ).rows[0].id,
          );
        const flooding = await newPartner("Flooding Retail");
        const quiet = await newPartner("Quiet Retail");
        const intake = new IntakeService({
          archive: new MemoryIntakeArchive(),
          messages: new PgMessageRepository(pool),
          duplicates: new PgDuplicateCheck(pool),
          queue: new PgProcessingQueue(pool),
          unitOfWork: new PgIntakeUnitOfWork(pool),
        });
        const receive = (partnerId: string, n: number) =>
          intake.receive({
            environment: "test",
            partnerId,
            bytes: new TextEncoder().encode(`UNB+${partnerId}+${n}'`),
          });
        // Another replica records a file of the partner: its others wait for that one.
        await elsewhere.query("BEGIN");
        await elsewhere.query("SELECT pg_advisory_xact_lock(7230480, hashtext('test:' || $1))", [
          flooding,
        ]);
        let recorded = 0;
        const flood = Array.from({ length: 12 }, (_, n) =>
          receive(flooding, n).then(() => void recorded++),
        );
        // One of them waits for the other replica, with a connection; the others for that one.
        // They are more than the pool has connections, and the other partner's go through.
        await vi.waitFor(async () => {
          const { rows } = await owner.query(
            `SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          );
          expect(rows[0]?.waiting).toBe(1);
        }, 3_000);
        for (let n = 0; n < 3; n++) await receive(quiet, n);
        expect(recorded).toBe(0);
        await elsewhere.query("COMMIT");
        await Promise.all(flood);
        expect(recorded).toBe(12);
        await owner.query(
          "DELETE FROM pgmq.q_messages WHERE (message ->> 'messageId')::uuid IN (SELECT id FROM api.messages WHERE partner_id = ANY ($1))",
          [[flooding, quiet]],
        );
      } finally {
        await elsewhere.query("ROLLBACK");
        elsewhere.release();
        await pool.end();
      }
    }, 20_000);

    it("answers PartnerBusy to a file that waited too long for its partner's lock (#480)", async () => {
      const holder = await owner.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(7230480, hashtext('test:4242'))");
        const started = Date.now();
        const error = await new PgIntakeUnitOfWork(api)
          .run((ports) => ports.messages.lockPartner?.("test", "4242") ?? Promise.resolve())
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(PartnerBusy);
        expect(Date.now() - started).toBeGreaterThanOrEqual(4_000);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
    }, 15_000);
  });

  describe("revoking the last admin token", () => {
    it("lets only one of two revocations at the same moment pass the check, on two connections", async () => {
      await owner.query("DELETE FROM api.tokens");
      const admin = (id: string) => ({
        id,
        name: id,
        role: "admin" as const,
        environments: ["test" as const],
        secretHash: "2".repeat(64),
        createdAt: new Date("2026-01-01T00:00:00Z"),
        expiresAt: null,
        revokedAt: null,
        assistant: false,
        bootstrap: false,
      });
      const first = new PgTokens(api);
      const secondPool = new pg.Pool({
        connectionString: database.url,
        max: 2,
        options: "-c role=libredi_api",
      });
      const second = new PgTokens(secondPool);
      await first.insert(admin("admin-a"));
      await first.insert(admin("admin-b"));
      // The check of TokenService: an active admin must remain. It waits a little, so that both
      // revocations are inside it at the same time if nothing locks.
      const keepOne = (
        target: { id: string },
        admins: readonly { id: string; revokedAt: Date | null }[],
      ) => {
        const left = admins.filter((a) => a.id !== target.id && a.revokedAt === null);
        if (left.length === 0) throw new Error("the last admin token cannot be revoked");
      };
      const slowly = (check: typeof keepOne) => (target: never, admins: never) => {
        const started = Date.now();
        while (Date.now() - started < 200) {
          // A busy wait: check is synchronous in the port.
        }
        check(target, admins);
      };
      const at = new Date("2026-02-01T00:00:00Z");
      const results = await Promise.allSettled([
        first.revoke("admin-a", at, slowly(keepOne) as never),
        second.revoke("admin-b", at, slowly(keepOne) as never),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      const active = (await first.list()).filter((token) => token.revokedAt === null);
      expect(active).toHaveLength(1);
      await secondPool.end();
    });

    it("does not take an assistant's token for one: nobody could manage the tokens", async () => {
      await owner.query("DELETE FROM api.tokens");
      const service = new TokenService(new PgTokens(api));
      const admin = { role: "admin", environments: ["test", "production"] } as const;
      const person = (await service.create({ name: "person", ...admin })).token;
      const robot = (await service.create({ name: "robot", ...admin, assistant: true })).token;
      expect(await service.list()).toContainEqual(expect.objectContaining({ assistant: true }));
      await expect(service.revoke(person.id)).rejects.toMatchObject({ statusCode: 409 });
      expect((await service.revoke(robot.id))?.token.revokedAt).not.toBeNull();
      await expect(service.revoke(person.id)).rejects.toMatchObject({ statusCode: 409 });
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
      const other = { ...job, version: 2 };
      await new PgProcessingQueue(api).send("messages", job as never, "test/p1");
      await new PgProcessingQueue(api).send("messages", other as never);
      const { rows } = await owner.query<{ message: unknown; headers: unknown }>(
        "SELECT message, headers FROM pgmq.read('messages', 30, 10)",
      );
      // With the group of the job, by which the worker takes turns between partners (#811).
      expect(rows).toContainEqual({ message: job, headers: { "x-pgmq-group": "test/p1" } });
      expect(rows).toContainEqual({ message: other, headers: null });
    });
  });

  describe("the token service on PostgreSQL: revocations dated back, never before a creation", () => {
    it("lets the bootstrap token of an installation create the first admin, then revokes it", async () => {
      await owner.query("DELETE FROM api.tokens");
      const service = new TokenService(new PgTokens(api));
      const bootstrapValue = generateToken().value;
      expect(await service.registerBootstrap(bootstrapValue)).toBe("registered");
      const bootstrap = await service.verify(bootstrapValue);
      if (!bootstrap.ok) throw new Error(bootstrap.reason);
      // Seconds after the start, as scripts/install.sh does: the bootstrap is under 5 minutes old.
      const admin = await service.create(
        { name: "first admin", role: "admin", environments: ["test", "production"] },
        bootstrap.token,
      );
      expect(await service.verify(admin.secret)).toMatchObject({ ok: true });
      expect(await service.verify(bootstrapValue)).toMatchObject({ ok: false, reason: "revoked" });
      const stored = (await service.list()).find((token) => token.bootstrap);
      expect(stored?.revokedAt).toEqual(stored?.createdAt);
    });

    it("revokes a token at once, however young", async () => {
      await owner.query("DELETE FROM api.tokens");
      const service = new TokenService(new PgTokens(api));
      const admin = await service.create({ name: "admin", role: "admin" });
      const young = await service.create({ name: "erp", role: "operator" }, admin.token);
      const revoked = await service.revoke(young.token.id, admin.token);
      expect(revoked?.token.revokedAt).toEqual(young.token.createdAt);
      expect(await service.verify(young.secret)).toMatchObject({ ok: false, reason: "revoked" });
    });

    it("rotates a young token, and of two rotations at once revokes the loser's new token", async () => {
      await owner.query("DELETE FROM api.tokens");
      const tokens = new PgTokens(api);
      const admin = await new TokenService(tokens).create({ name: "admin", role: "admin" });
      const old = await new TokenService(tokens).create({ name: "erp", role: "operator" });
      // Both rotations read the old token before either retires it: each creates a token, one
      // only retires the old one, and the other's new token, seconds old, is revoked dated 5
      // minutes back. No error of the database.
      let arrived = 0;
      let release: () => void = () => {};
      const bothRead = new Promise<void>((resolve) => {
        release = resolve;
      });
      const racing: TokenRepository = {
        insert: (token) => tokens.insert(token),
        list: () => tokens.list(),
        revoke: (id, at, check) => tokens.revoke(id, at, check),
        findById: async (id) => {
          const found = await tokens.findById(id);
          if (id === old.token.id) {
            arrived += 1;
            if (arrived === 2) release();
            await bothRead;
          }
          return found;
        },
      };
      const service = new TokenService(racing);
      const results = await Promise.allSettled([
        service.rotate(old.token.id, admin.token, { graceHours: 0 }),
        service.rotate(old.token.id, admin.token, { graceHours: 0 }),
      ]);
      const won = results.filter((result) => result.status === "fulfilled");
      const lost = results.filter((result) => result.status === "rejected");
      expect(won).toHaveLength(1);
      expect(lost.map((result) => (result as PromiseRejectedResult).reason)).toEqual([
        expect.any(TokenNotRotatable),
      ]);
      const winner = (won[0] as PromiseFulfilledResult<{ token: { id: string } }>).value;
      expect(await service.verify(old.secret)).toMatchObject({ ok: false, reason: "revoked" });
      const all = await tokens.list();
      // Four tokens: the admin, the old one, the winner's and the loser's, which is revoked.
      expect(all).toHaveLength(4);
      const valid = all.filter((token) => token.revokedAt === null);
      expect(valid.map((token) => token.id).sort()).toEqual(
        [admin.token.id, winner.token.id].sort(),
      );
    });
  });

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
      assistant: false,
      bootstrap: false,
    };
    await tokens.insert({ ...base, environments: ["test", "production"] } as never);
    expect(await tokens.findById("envs")).toMatchObject({ environments: ["test", "production"] });
  });
});
