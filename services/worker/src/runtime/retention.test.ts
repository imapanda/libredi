import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RETENTION,
  loadRetentionPolicy,
  MemoryArchive,
  RetentionPolicyError,
} from "@libredi/archive";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import type { Job } from "@libredi/queue";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createRetentionSweep,
  loadRetentionFile,
  retentionParameters,
  retentionWarnings,
} from "./retention.ts";

/*
 * Retention (#456): the policy file, what it gives the database, and the sweep of an environment on
 * PostgreSQL as the worker's login role, in a dry run and applied. Fictitious data only.
 */

describe("the retention policy of the worker", () => {
  it("gives each environment its default and the message types of its documents", () => {
    expect(retentionParameters(DEFAULT_RETENTION, "production")).toEqual({
      default: "P6Y",
      types: ["INVOIC", "810"],
      retentions: ["P10Y", "P10Y"],
    });
    expect(retentionParameters(DEFAULT_RETENTION, "test")).toEqual({
      default: "P90D",
      types: [],
      retentions: [],
    });
    expect(retentionParameters(DEFAULT_RETENTION, "staging")).toBeUndefined();
    const policy = loadRetentionPolicy({
      schemaVersion: 1,
      environments: { test: { documents: { order: "P30D", contract: "P1Y" } } },
    });
    expect(retentionParameters(policy, "test")).toEqual({
      default: "P90D",
      types: ["ORDERS", "850"],
      retentions: ["P30D", "P30D"],
    });
  });

  it("warns of a document type no message type stands for, and of a retention below the defaults", () => {
    const policy = loadRetentionPolicy({
      schemaVersion: 1,
      environments: { production: { default: "P1Y", documents: { contract: "P2Y" } } },
    });
    const warnings = retentionWarnings(policy).join("\n");
    expect(warnings).toContain("documents.contract names no message type Libredi knows");
    expect(warnings).toContain("less than the default P6Y");
    expect(retentionWarnings(DEFAULT_RETENTION)).toEqual([]);
  });

  it("reads the file of the configuration folder: optional, refused when it is not a policy", async () => {
    const folder = await mkdtemp(join(tmpdir(), "libredi-retention-"));
    const file = join(folder, "retention.json");
    try {
      expect(await loadRetentionFile(file)).toBeUndefined();
      await writeFile(file, "{ not json");
      await expect(loadRetentionFile(file)).rejects.toThrow(/not JSON/);
      await writeFile(file, JSON.stringify({ schemaVersion: 1, environments: { test: 3 } }));
      await expect(loadRetentionFile(file)).rejects.toThrow(RetentionPolicyError);
      const example = await loadRetentionFile(
        new URL("../../../../contracts/retention/examples/retention.json", import.meta.url)
          .pathname,
      );
      expect(Object.keys(example?.environments ?? {})).toContain("production");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("the retention sweep on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let worker: pg.Pool;
  let environment: number;
  let partner: number;
  let otherPartner: number;
  let orders: number;
  let invoices: number;
  const logs: Record<string, unknown>[] = [];
  const archive = new MemoryArchive();
  // The sweep counts on the database's clock: messages are dated from now.
  const T0 = new Date();
  const daysAgo = (days: number) => new Date(T0.getTime() - days * 86_400_000);
  // Test: 90 days by default, a year for invoices.
  const policy = loadRetentionPolicy({
    schemaVersion: 1,
    environments: { test: { default: "P90D", documents: { invoice: "P1Y" } } },
  });

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    await owner.query(
      "CREATE ROLE libredi_test_retention LOGIN PASSWORD 'test-only-password' IN ROLE libredi_worker",
    );
    const url = new URL(database.url);
    url.username = "libredi_test_retention";
    url.password = "test-only-password";
    worker = new pg.Pool({ connectionString: url.toString(), max: 3 });
    environment = (
      await owner.query(
        "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id",
      )
    ).rows[0].id;
    [partner, otherPartner] = (
      await owner.query(
        "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail'), ($1, 'Other Retail') RETURNING id",
        [environment],
      )
    ).rows.map((row) => row.id);
    [orders, invoices] = (
      await owner.query(
        `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version)
         VALUES ($1, $2, 'Orders', 'inbound', 'ORDERS', 'D.96A'),
                ($1, $2, 'Invoices', 'outbound', 'INVOIC', 'D.96A') RETURNING id`,
        [environment, partner],
      )
    ).rows.map((row) => row.id);
  }, 30_000);
  afterAll(async () => {
    await worker?.end();
    await owner?.end();
    await database?.drop();
  });

  /** A file in the archive, and its row. */
  const file = async (text: string): Promise<string> => {
    const { sha256 } = await archive.put(new TextEncoder().encode(text));
    await owner.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), $2) ON CONFLICT DO NOTHING",
      [sha256, text.length],
    );
    return sha256;
  };
  /** A message received `days` days ago. */
  const message = async (
    days: number,
    options: {
      flow?: number;
      sha256?: string;
      partner?: number;
      duplicateOf?: string;
      replayOf?: string;
      held?: boolean;
    } = {},
  ): Promise<string> =>
    (
      await owner.query(
        `INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256,
           received_at, duplicate_of, replay_of, state, legal_hold)
         VALUES ($1, $2, $3, $4, decode($5, 'hex'), $6, $7, $8, $9, $10) RETURNING id`,
        [
          environment,
          options.flow === invoices ? "outbound" : "inbound",
          options.partner ?? partner,
          options.flow ?? orders,
          options.sha256 ?? null,
          daysAgo(days),
          options.duplicateOf ?? null,
          options.replayOf ?? null,
          options.duplicateOf === undefined ? "received" : "duplicate",
          options.held ?? false,
        ],
      )
    ).rows[0].id as string;
  /** An interchange of a message, a resend of `duplicateOf` when given. */
  const interchange = async (messageId: string, duplicateOf?: string): Promise<string> =>
    (
      await owner.query(
        `INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id,
           recipient_id, control_reference, duplicate_of)
         VALUES ($1, 1, $2, 'inbound', '9520000000011', '9520000000035', 'IC000501', $3) RETURNING id`,
        [messageId, environment, duplicateOf ?? null],
      )
    ).rows[0].id as string;
  /** One sweep job, as a replica takes it: in a transaction, as the worker's login role. */
  const sweep = async (apply: boolean, environmentKey: Job["environment"] = "test") => {
    const handler = createRetentionSweep({
      policy,
      apply,
      archive,
      log: (entry) => logs.push(entry),
    });
    const client = await worker.connect();
    try {
      await client.query("BEGIN");
      const job: Job = {
        type: "retention.sweep",
        version: 1,
        environment: environmentKey,
        enqueuedAt: new Date().toISOString(),
        payload: {},
      };
      await handler(job, client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };
  /** As if `hours` hours had passed for the files planned for removal. */
  const later = (hours: number) =>
    owner.query(
      "UPDATE worker.archive_removals SET planned_at = planned_at - $1 * interval '1 hour'",
      [hours],
    );
  const messages = async () =>
    new Set(
      (await owner.query<{ id: string }>("SELECT id FROM api.messages")).rows.map((row) => row.id),
    );
  const objects = async () =>
    new Set(
      (
        await owner.query<{ sha256: string }>(
          "SELECT encode(sha256, 'hex') AS sha256 FROM api.archive_objects",
        )
      ).rows.map((row) => row.sha256),
    );
  const inArchive = async (sha256: string) =>
    archive.get(sha256).then(
      () => true,
      () => false,
    );

  it("reports, removes what is past its retention with its files, and keeps the rest", async () => {
    // Past 90 days: an order, with a transition and the CSV rendered for it.
    const oldOrderFile = await file("UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+1'");
    const oldOrder = await message(100, { sha256: oldOrderFile });
    await owner.query(
      "SELECT api.try_transition($1, 'received', 'parsed', 'worker', NULL, NULL, NULL, NULL)",
      [oldOrder],
    );
    const rendered = await file("order;line;quantity\n1000;1;12\n");
    await owner.query(
      "INSERT INTO api.message_files (message_id, role, sha256) VALUES ($1, 'rendered', decode($2, 'hex'))",
      [oldOrder, rendered],
    );
    // A recent replay of it keeps its file, and loses only its link to the original.
    const replay = await message(1, { sha256: oldOrderFile, replayOf: oldOrder });
    // Within 90 days: kept.
    const recent = await message(10, { sha256: await file("a recent order") });
    // An invoice is kept a year, and so is an order whose file holds an invoice.
    const invoice = await message(100, { flow: invoices, sha256: await file("an invoice") });
    const mixed = await message(100, { sha256: await file("an order and an invoice") });
    await owner.query(
      "INSERT INTO api.documents (message_id, position, message_type) VALUES ($1, 1, 'ORDERS'), ($1, 2, 'INVOIC')",
      [mixed],
    );
    // On legal hold: kept whatever its age.
    const held = await message(400, { sha256: await file("an order on hold"), held: true });
    // Past its retention, but its file is also the file of a recent message of another partner:
    // the message goes, the file stays.
    const shared = await file("the same bytes, sent twice");
    const oldShared = await message(200, { sha256: shared });
    const recentShared = await message(5, { sha256: shared, partner: otherPartner });
    // An original past its retention with a recent duplicate, and one whose interchange a recent
    // resend repeats: both stay as long as their duplicates.
    const original = await message(150, { sha256: await file("an original") });
    const duplicate = await message(3, { duplicateOf: original });
    const resent = await message(150, { sha256: await file("an interchange resent") });
    const resend = await message(2, { sha256: await file("the resend") });
    await interchange(resend, await interchange(resent));

    // A dry run says what is past its retention, and removes nothing.
    logs.length = 0;
    const before = await messages();
    await sweep(false);
    expect(await messages()).toEqual(before);
    expect(logs).toContainEqual(
      expect.objectContaining({
        msg: expect.stringContaining("dry run"),
        pastRetention: 4,
        onLegalHold: 1,
        oldest: daysAgo(200).toISOString(),
      }),
    );

    // Applied: the order and the old message of the shared file go.
    logs.length = 0;
    await sweep(true);
    const kept = await messages();
    expect(kept.has(oldOrder) || kept.has(oldShared)).toBe(false);
    expect(kept).toEqual(
      new Set([
        replay,
        recent,
        invoice,
        mixed,
        held,
        recentShared,
        original,
        duplicate,
        resent,
        resend,
      ]),
    );
    const { rows: transitions } = await owner.query(
      "SELECT 1 FROM api.transitions WHERE message_id = $1",
      [oldOrder],
    );
    expect(transitions).toEqual([]);
    const { rows: replayed } = await owner.query(
      "SELECT replay_of FROM api.messages WHERE id = $1",
      [replay],
    );
    expect(replayed).toEqual([{ replay_of: null }]);
    const rows = await objects();
    expect(rows.has(oldOrderFile)).toBe(true); // the replay's
    expect(rows.has(rendered)).toBe(false);
    expect(rows.has(shared)).toBe(true);
    expect(logs).toContainEqual(
      expect.objectContaining({
        msg: "retention applied",
        messagesRemoved: 2,
        filesPlanned: 1,
        keptForDuplicates: 2,
      }),
    );
    const { rows: audit } = await owner.query(
      "SELECT actor, details FROM api.audit_log WHERE action = 'retention.apply'",
    );
    expect(audit).toEqual([
      expect.objectContaining({
        actor: "worker",
        details: expect.objectContaining({ messages: 2, files: 1 }),
      }),
    ]);

    // The files stay in the archive for an hour after they left the database.
    await sweep(true);
    expect(await inArchive(rendered)).toBe(true);
    await later(0.5);
    await sweep(true);
    expect(await inArchive(rendered)).toBe(true);
    await later(1);
    await sweep(true);
    expect(await inArchive(rendered)).toBe(false);
    expect(await inArchive(oldOrderFile)).toBe(true);
    expect(await inArchive(shared)).toBe(true);
    const { rows: pending } = await owner.query("SELECT sha256 FROM worker.archive_removals");
    expect(pending).toEqual([]);

    // A hundred days later, the originals go with their duplicates, and a file stored again in
    // the hour after it left the database stays in the archive.
    await owner.query("UPDATE api.messages SET received_at = received_at - interval '100 days'");
    await sweep(true);
    const left = await messages();
    for (const id of [original, duplicate, resent, resend, recent, recentShared, replay]) {
      expect(left.has(id)).toBe(false);
    }
    expect(left).toEqual(new Set([invoice, mixed, held]));
    await owner.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1)",
      [shared],
    );
    await later(2);
    await sweep(true);
    expect(await inArchive(shared)).toBe(true);
    expect(await inArchive(oldOrderFile)).toBe(false);
    const { rows: none } = await owner.query("SELECT sha256 FROM worker.archive_removals");
    expect(none).toEqual([]);
  });

  it("refuses a retention under a day, whatever the worker passes", async () => {
    for (const retention of ["P0D", "-1 year", "PT1H"]) {
      await expect(
        worker.query("SELECT * FROM api.worker_retention_apply('test', $1, '{}', '{}', 10)", [
          retention,
        ]),
      ).rejects.toThrow(/a day at least/);
      await expect(
        worker.query(
          "SELECT * FROM api.worker_retention_apply('test', 'P1Y', '{INVOIC}', ARRAY[$1], 10)",
          [retention],
        ),
      ).rejects.toThrow(/a day at least/);
    }
    // Nor can the worker add a file to remove: only the database plans them.
    await expect(
      worker.query(
        "INSERT INTO worker.archive_removals VALUES (repeat('a', 64), 'test', now() - interval '1 day')",
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("leaves alone an environment of the schedules that the database does not have", async () => {
    // The policy always has production (Libredi's defaults); this database has only test.
    const before = await messages();
    const { rows: audit } = await owner.query("SELECT count(*)::int AS n FROM api.audit_log");
    logs.length = 0;
    await sweep(true, "production");
    await sweep(false, "production");
    expect(await messages()).toEqual(before);
    expect(logs).toEqual([]);
    expect((await owner.query("SELECT count(*)::int AS n FROM api.audit_log")).rows[0].n).toBe(
      audit[0].n,
    );
  });
});
