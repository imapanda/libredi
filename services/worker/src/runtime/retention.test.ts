import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArchiveError,
  DEFAULT_RETENTION,
  type ListOptions,
  loadRetentionPolicy,
  MemoryArchive,
  type RemovableArchive,
  RetentionPolicyError,
  sha256Of,
} from "@libredi/archive";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import type { Job } from "@libredi/queue";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { claimArchive, findOrphans, nextTurn, type Turn } from "./orphans.ts";
import {
  createRetentionSweep,
  loadRetentionFile,
  MESSAGE_TYPES,
  retentionParameters,
  retentionWarnings,
} from "./retention.ts";
import { PostgresPipeline } from "./testing.ts";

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

  it("knows the messages of every canonical document type a mapping can name", async () => {
    const schema = JSON.parse(
      await readFile(
        new URL("../../../../contracts/mapping/mapping.schema.json", import.meta.url),
        "utf8",
      ),
    );
    const { documentType } = schema.properties.flow.properties.canonical.properties;
    expect(Object.keys(MESSAGE_TYPES).sort()).toEqual([...documentType.enum].sort());
    // And the page that lists them for whoever writes a policy.
    const page = await readFile(
      new URL("../../../../contracts/retention/README.md", import.meta.url),
      "utf8",
    );
    for (const [document, [edifact, x12]] of Object.entries(MESSAGE_TYPES)) {
      expect(page).toContain(`| \`${document}\` | \`${edifact}\` | \`${x12}\` |`);
    }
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
  /** The moves from `received` to a state, as the services make them. */
  const PATHS: Record<string, string[]> = {
    received: [],
    mapped: ["parsed", "validated", "mapped"],
    delivered: ["parsed", "validated", "mapped", "delivered"],
    acknowledged: ["parsed", "validated", "mapped", "delivered", "acknowledged"],
    failed: ["failed"],
  };
  /** A message received `days` days ago, done with (acknowledged) unless a state is given. */
  const message = async (
    days: number,
    options: {
      flow?: number;
      sha256?: string;
      partner?: number;
      environmentId?: number;
      duplicateOf?: string;
      replayOf?: string;
      held?: boolean;
      state?: keyof typeof PATHS;
    } = {},
  ): Promise<string> => {
    const id = (
      await owner.query(
        `INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256,
            received_at, duplicate_of, replay_of, state, legal_hold)
          VALUES ($1, $2, $3, $4, decode($5, 'hex'), $6, $7, $8, $9, $10) RETURNING id`,
        [
          options.environmentId ?? environment,
          options.flow === invoices ? "outbound" : "inbound",
          options.partner ?? partner,
          options.environmentId === undefined ? (options.flow ?? orders) : null,
          options.sha256 ?? null,
          daysAgo(days),
          options.duplicateOf ?? null,
          options.replayOf ?? null,
          options.duplicateOf === undefined ? "received" : "duplicate",
          options.held ?? false,
        ],
      )
    ).rows[0].id as string;
    if (options.duplicateOf !== undefined) return id;
    let from = "received";
    for (const to of PATHS[options.state ?? "acknowledged"] ?? []) {
      await owner.query("SELECT api.try_transition($1, $2, $3, 'worker', NULL, NULL, NULL, NULL)", [
        id,
        from,
        to,
      ]);
      from = to;
    }
    return id;
  };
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
    // resend repeats: both stay as long as their duplicates, and are not even counted.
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
        pastRetention: 2,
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
        keptForDuplicates: 0,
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
      ).rejects.toThrow(/at least the floor/);
      await expect(
        worker.query(
          "SELECT * FROM api.worker_retention_apply('test', 'P1Y', '{INVOIC}', ARRAY[$1], 10)",
          [retention],
        ),
      ).rejects.toThrow(/at least the floor/);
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
  it("removes a message only once done with: in progress never, failed or delivered 30 days later", async () => {
    const at = async (days: number, state: keyof typeof PATHS) =>
      message(days, { state, sha256: await file(`a message ${state} ${days} days ago`) });
    const kept = [
      await at(100, "received"),
      await at(300, "mapped"),
      await at(100, "failed"),
      await at(110, "delivered"),
    ];
    const gone = [
      await at(130, "failed"),
      await at(130, "delivered"),
      await at(95, "acknowledged"),
    ];
    await sweep(true);
    const left = await messages();
    for (const id of kept) expect(left.has(id)).toBe(true);
    for (const id of gone) expect(left.has(id)).toBe(false);
  });

  it("keeps a file that a message of another environment still refers to", async () => {
    const other = (
      await owner.query(
        "INSERT INTO api.environments (key, name) VALUES ('staging', 'Staging') RETURNING id",
      )
    ).rows[0].id as number;
    const otherPartner = (
      await owner.query(
        "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
        [other],
      )
    ).rows[0].id as number;
    const shared = await file("the same bytes in two environments");
    const old = await message(200, { sha256: shared });
    const elsewhere = await message(200, {
      sha256: shared,
      environmentId: other,
      partner: otherPartner,
    });
    await sweep(true);
    const left = await messages();
    expect(left.has(old)).toBe(false);
    expect(left.has(elsewhere)).toBe(true);
    expect((await objects()).has(shared)).toBe(true);
    const { rows } = await owner.query("SELECT 1 FROM worker.archive_removals WHERE sha256 = $1", [
      shared,
    ]);
    expect(rows).toEqual([]);
  });

  it("cancels a removal when the same bytes are recorded again, and refuses them while it runs", async () => {
    const again = await file("bytes that come back");
    const racing = await file("bytes that come back while they go");
    await message(200, { sha256: again });
    await message(200, { sha256: racing });
    await sweep(true);
    const planned = async (sha256: string) =>
      (await owner.query("SELECT 1 FROM worker.archive_removals WHERE sha256 = $1", [sha256]))
        .rowCount;
    expect(await planned(again)).toBe(1);
    expect(await planned(racing)).toBe(1);
    const record = (sha256: string) =>
      owner.query("INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1)", [
        sha256,
      ]);
    // A service records the bytes again: its row cancels the removal, in its transaction.
    await record(again);
    expect(await planned(again)).toBe(0);
    // While the worker holds a removal (it is removing the file), the row is refused at once, and
    // the service's retry stores the bytes again; once the removal is over, the row goes in.
    await later(2);
    const removing = await worker.connect();
    try {
      await removing.query("BEGIN");
      const { rows } = await removing.query(
        "SELECT file FROM api.worker_archive_removals_due('test', '', 100)",
      );
      expect(rows.map((row) => row.file)).toContain(racing);
      await expect(record(racing)).rejects.toThrow(/could not obtain lock/);
      await removing.query("DELETE FROM worker.archive_removals WHERE sha256 = $1", [racing]);
      await removing.query("COMMIT");
    } finally {
      removing.release();
    }
    await record(racing);
    expect((await objects()).has(racing)).toBe(true);
  });

  it("leaves to a service the removal it is cancelling, and puts off a file it cannot remove", async () => {
    const cancelling = await file("bytes a service records while the worker looks");
    const stuck = await file("bytes the archive will not let go");
    await message(200, { sha256: cancelling });
    await message(200, { sha256: stuck });
    await sweep(true);
    await later(2);
    // A service records the same bytes: its uncommitted row holds the removal, which the worker
    // skips rather than waits for.
    const service = await owner.connect();
    try {
      await service.query("BEGIN");
      await service.query(
        "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1)",
        [cancelling],
      );
      const { rows } = await worker.query(
        "SELECT file FROM api.worker_archive_removals_due('test', '', 1000)",
      );
      expect(rows.map((row) => row.file)).not.toContain(cancelling);
      await service.query("COMMIT");
    } finally {
      service.release();
    }
    // A file that cannot be removed is tried again an hour later, behind the others.
    const refusing: RemovableArchive = {
      put: (content, options) => archive.put(content, options),
      get: (sha256) => archive.get(sha256),
      read: (sha256) => archive.read(sha256),
      stat: (sha256) => archive.stat(sha256),
      has: (sha256) => archive.has(sha256),
      remove: async (sha256) => {
        if (sha256 === stuck) throw new Error("EACCES: permission denied");
        return archive.remove(sha256);
      },
    };
    logs.length = 0;
    const handler = createRetentionSweep({
      policy,
      apply: true,
      archive: refusing,
      log: (e) => logs.push(e),
    });
    const client = await worker.connect();
    try {
      await client.query("BEGIN");
      await handler(
        {
          type: "retention.sweep",
          version: 1,
          environment: "test",
          enqueuedAt: new Date().toISOString(),
          payload: {},
        },
        client,
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await inArchive(stuck)).toBe(true);
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        filesFailed: [expect.objectContaining({ sha256: stuck })],
      }),
    );
    const { rows: due } = await worker.query(
      "SELECT file FROM api.worker_archive_removals_due('test', '', 1000)",
    );
    expect(due.map((row) => row.file)).not.toContain(stuck);
  });

  describe("files that nothing ever referred to (#826)", () => {
    /** The archive, whose files were all stored `days` ago but for the `recent` ones. */
    const aged = (days: number, recent: ReadonlySet<string> = new Set()) =>
      Object.assign(Object.create(archive) as MemoryArchive, {
        async *list(given?: ListOptions) {
          for await (const object of archive.list(given)) {
            yield recent.has(object.sha256) ? object : { ...object, storedAt: daysAgo(days) };
          }
        },
        storedAt: async () => daysAgo(days),
        claim: (id: string) => archive.claim(id),
      });
    const run = async (
      from: MemoryArchive,
      apply: boolean,
      payload = {},
      parts = 1,
      budgetMs = 60_000,
      pool = worker,
    ) => {
      logs.length = 0;
      const handler = createRetentionSweep({
        policy,
        apply,
        archive,
        orphans: { archive: from, parts, budgetMs },
        log: (entry) => logs.push(entry),
      });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await handler(
          {
            type: "retention.sweep",
            version: 1,
            environment: "test",
            enqueuedAt: new Date().toISOString(),
            payload,
          },
          client,
        );
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    };
    const planned = async (sha256: string) =>
      (await owner.query("SELECT 1 FROM worker.archive_removals WHERE sha256 = $1", [sha256]))
        .rowCount === 1;
    const stored = async (text: string) =>
      (await archive.put(new TextEncoder().encode(text))).sha256;

    /** As if the sweeps had been on time for a year: the database answers for all of it. */
    beforeEach(async () => {
      await owner.query("SELECT * FROM api.worker_archive_watch(1)");
      await owner.query("DELETE FROM worker.archive_blind_times");
      await owner.query("DELETE FROM worker.archive_removals");
    });

    it("are reported by a dry run, then go like the others, an hour later", async () => {
      const refused = await stored("a file that the intake refused");
      const young = await stored("a file whose row is on its way");
      const known = await file("a file that a row refers to");
      const from = aged(40, new Set([young]));
      await run(from, false);
      expect(await planned(refused)).toBe(false);
      expect(logs).toContainEqual(
        expect.objectContaining({
          msg: expect.stringContaining("files that nothing refers to are kept"),
          files: expect.any(Number),
          storedOverDaysAgo: 30,
        }),
      );

      await run(from, true);
      expect(await planned(refused)).toBe(true);
      expect(await planned(young)).toBe(false);
      expect(await planned(known)).toBe(false);
      expect(await archive.has(refused)).toBe(true); // an hour, as for any file
      // Found once: the next sweep does not plan it again, nor put it off.
      logs.length = 0;
      await run(from, true);
      expect(logs.filter(({ files }) => files !== undefined)).toEqual([]);

      await owner.query(
        "UPDATE worker.archive_removals SET planned_at = now() - interval '2 hours'",
      );
      await run(from, true);
      expect(await archive.has(refused)).toBe(false);
      expect(await archive.has(young)).toBe(true);
      expect(await archive.has(known)).toBe(true);
    });

    it("stay when something refers to them before they go", async () => {
      const resent = await stored("a file refused once, then accepted");
      await run(aged(40), true);
      expect(await planned(resent)).toBe(true);
      await file("a file refused once, then accepted"); // its row cancels the removal
      expect(await planned(resent)).toBe(false);
      await owner.query(
        "UPDATE worker.archive_removals SET planned_at = now() - interval '2 hours'",
      );
      await run(aged(40), true);
      expect(await archive.has(resent)).toBe(true);
    });

    it("are looked for in the scheduled sweep only, and not before a month", async () => {
      const early = await stored("a file of three weeks ago");
      await run(aged(21), true);
      await run(aged(40), true, { continuation: 1 });
      expect(await planned(early)).toBe(false);
    });

    it("stay when the database may have forgotten them: a new one, or one that was restored", async () => {
      const received = await stored("an order received after the backup");
      const before = await stored("a file refused before the backup");
      // The backup is of 50 days ago, the restore of 40; the order came between the two.
      const from = Object.assign(Object.create(archive) as MemoryArchive, {
        async *list(given?: ListOptions) {
          for await (const object of archive.list(given)) {
            if (object.sha256 === received) yield { ...object, storedAt: daysAgo(45) };
            if (object.sha256 === before) yield { ...object, storedAt: daysAgo(55) };
          }
        },
        claim: (id: string) => archive.claim(id),
      });
      await owner.query("UPDATE worker.archive_watch SET last_sweep = now() - interval '50 days'");
      await run(from, true); // the first sweep since: it notes a time it cannot answer for
      expect(await planned(received)).toBe(false);
      await owner.query(
        "UPDATE worker.archive_blind_times SET to_time = now() - interval '40 days'",
      );
      await run(from, true);
      expect(await planned(received)).toBe(false);
      expect(await planned(before)).toBe(true);

      // A dump restored within the hour, or a recovery to a minute ago: the time says nothing, the
      // place of the database does.
      await owner.query("DELETE FROM worker.archive_blind_times");
      await owner.query("UPDATE worker.archive_watch SET place = '00000001/1'");
      await run(from, true);
      const { rowCount } = await owner.query(
        "SELECT 1 FROM worker.archive_blind_times WHERE to_time > now() - interval '5 minutes'",
      );
      expect(rowCount).toBe(1);

      // And a database that never swept answers for nothing that was there before it.
      await owner.query(
        "UPDATE worker.archive_watch SET last_sweep = NULL, place = NULL, next_part = 0, resume_after = NULL",
      );
      await owner.query("DELETE FROM worker.archive_blind_times");
      const older = await stored("a file of before the upgrade");
      await run(aged(40), true);
      expect(await planned(older)).toBe(false);
      const { rows } = await owner.query(
        "SELECT from_time::text AS from_time FROM worker.archive_blind_times ORDER BY from_time LIMIT 1",
      );
      expect(rows[0].from_time).toBe("-infinity");
    });

    it("stay when they were stored again since their removal was planned", async () => {
      // A restored database has the plan of its backup, and not the message that came after it.
      const again = await stored("an order refused once, then received again");
      await run(aged(40), true);
      expect(await planned(again)).toBe(true);
      await owner.query(
        "UPDATE worker.archive_removals SET planned_at = now() - interval '2 hours'",
      );
      await stored("an order refused once, then received again");
      await run(archive, true);
      expect(await archive.has(again)).toBe(true);
      expect(await planned(again)).toBe(false);
      expect(logs).toContainEqual(
        expect.objectContaining({
          msg: "retention applied",
          filesStoredAgain: expect.any(Number),
        }),
      );
    });

    it("stay when the archive cannot say when they were last stored", async () => {
      const unsure = await stored("a file whose date cannot be read");
      await run(aged(40), true);
      await owner.query(
        "UPDATE worker.archive_removals SET planned_at = now() - interval '2 hours'",
      );
      const from = aged(40);
      from.storedAt = async () => {
        throw new ArchiveError("UNAVAILABLE", "EIO: i/o error");
      };
      await run(from, true);
      expect(await archive.has(unsure)).toBe(true);
      expect(await planned(unsure)).toBe(true); // and is asked about again, in an hour
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: "warn",
          filesFailed: expect.arrayContaining([{ sha256: unsure, error: "EIO: i/o error" }]),
        }),
      );
      await owner.query(
        "UPDATE worker.archive_removals SET planned_at = now() - interval '2 hours'",
      );
      await run(aged(40), true);
      expect(await archive.has(unsure)).toBe(false);
    });

    it("stay, and every file, while two databases use the archive, whichever sweeps", async () => {
      const ids = new Set<string>();
      const shared = () =>
        Object.assign(aged(40), {
          claim: async (id: string) => [...ids.add(id)].sort(),
        });
      // Planned while this database was alone: a file without a row, and one whose message went.
      const lost = await stored("a file that nothing refers to, before the other came");
      await run(shared(), true);
      expect(await planned(lost)).toBe(true);
      const expired = await stored("a file whose message went");
      await owner.query(
        "INSERT INTO worker.archive_removals (sha256, environment, planned_at) VALUES ($1, 'test', now())",
        [expired],
      );
      await owner.query(
        "UPDATE worker.archive_removals SET planned_at = now() - interval '2 hours'",
      );

      // Another installation starts on the same archive, with a file of its own.
      const other = await freshDatabase();
      await migrate({ connection: other.url });
      const theirs = new pg.Pool({ connectionString: other.url, max: 2 });
      try {
        await theirs.query("INSERT INTO api.environments (key, name) VALUES ('test', 'Test')");
        await theirs.query("SELECT * FROM api.worker_archive_watch(1)");
        await theirs.query("DELETE FROM worker.archive_blind_times");
        const order = await stored("an order of the other installation");
        for (const pool of [theirs, worker, theirs]) {
          await run(shared(), true, {}, 1, 60_000, pool);
          expect(logs).toContainEqual(
            expect.objectContaining({
              level: "error",
              msg: expect.stringContaining(
                "no file is removed from the archive, which 2 databases use",
              ),
            }),
          );
        }
        expect(ids.size).toBe(2);
        expect(await planned(order)).toBe(false);
        const { rows } = await theirs.query("SELECT 1 FROM worker.archive_removals");
        expect(rows).toEqual([]);
        // Not in the jobs that follow a sweep either.
        await run(shared(), true, { continuation: 1 });
        for (const file of [lost, expired, order]) expect(await archive.has(file)).toBe(true);

        // It went to an archive of its own, and its id from this one.
        const { rows: id } = await theirs.query("SELECT api.worker_installation() AS theirs");
        ids.delete(id[0].theirs);
        await run(shared(), true);
        expect(await planned(order)).toBe(true);
        for (const file of [lost, expired]) expect(await archive.has(file)).toBe(false);
      } finally {
        await theirs.end();
        await other.drop();
      }
    });

    it("stay when the archive cannot say whose it is", async () => {
      const unsure = await stored("a file of an archive that does not say whose it is");
      const new_ = await stored("a file of that archive without a plan");
      await run(aged(40, new Set([new_])), true);
      await owner.query(
        "UPDATE worker.archive_removals SET planned_at = now() - interval '2 hours'",
      );
      const silent = Object.assign(aged(40), {
        claim: async () => {
          throw new ArchiveError("UNAVAILABLE", "EACCES: permission denied");
        },
      });
      const past = await message(400);
      await run(silent, true);
      expect(await archive.has(unsure)).toBe(true);
      expect(await planned(new_)).toBe(false);
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: "error",
          msg: expect.stringContaining("the archive does not say whose it is: no file is removed"),
          error: expect.stringContaining("EACCES"),
        }),
      );
      // The messages go all the same.
      const { rowCount } = await owner.query("SELECT 1 FROM api.messages WHERE id = $1", [past]);
      expect(rowCount).toBe(0);
      await run(aged(40), true);
      expect(await archive.has(unsure)).toBe(false);
    });

    it("leave one id in the archive, whatever becomes of the sweep that left it", async () => {
      const own = new MemoryArchive();
      const client = await worker.connect();
      try {
        for (const end of ["ROLLBACK", "COMMIT"]) {
          await client.query("BEGIN");
          await claimArchive(client, own); // throws when there are two
          await client.query(end);
        }
      } finally {
        client.release();
      }
    });

    it("are looked for over several sweeps when one has not the time", async () => {
      const files: string[] = [];
      for (let i = 0; i < 12; i++) files.push(await stored(`a file of a slow disk ${i}`));
      const from = aged(40);
      const count = async () => (await Promise.all(files.map(planned))).filter(Boolean).length;
      await run(from, true, {}, 1, 0); // no time: one object, and the address to go on from
      const first = await count();
      expect(first).toBeLessThan(12);
      for (let sweep = 0; sweep < 200 && (await count()) < 12; sweep++) {
        await run(from, true, {}, 1, 0);
      }
      expect(await count()).toBe(12);
    });

    it("are left to the sweep that is at it, when two start together", async () => {
      const refused = await stored("a file two sweeps find");
      const other = await worker.connect();
      try {
        await other.query("BEGIN");
        await other.query("SELECT * FROM api.worker_archive_watch(1)");
        await run(aged(40), true);
        expect(await planned(refused)).toBe(false);
        await other.query("COMMIT");
      } finally {
        other.release();
      }
      await run(aged(40), true);
      expect(await planned(refused)).toBe(true);
    });

    it("are found in every part of the archive, one after the other", async () => {
      const files: string[] = [];
      for (let i = 0; i < 40; i++) files.push(await stored(`a file of some part ${i}`));
      const from = aged(40);
      await run(from, true, {}, 8);
      const first = await Promise.all(files.map(planned));
      expect(first).toContain(false);
      for (let sweep = 1; sweep < 8; sweep++) await run(from, true, {}, 8);
      expect(await Promise.all(files.map(planned))).not.toContain(false);
      const { rows } = await owner.query(
        "SELECT sum((details ->> 'files')::int)::int AS files FROM api.audit_log WHERE action = 'retention.orphans'",
      );
      expect(rows[0].files).toBeGreaterThanOrEqual(40);
    });

    it("are looked for in the next part when one cannot be read", async () => {
      const files: string[] = [];
      for (let i = 0; i < 40; i++) files.push(await stored(`a file beside a bad folder ${i}`));
      const from = aged(40);
      const { list } = from;
      let lists = 0;
      from.list = async function* (given?: ListOptions) {
        if (lists++ === 2) throw new ArchiveError("UNAVAILABLE", "EIO: i/o error");
        yield* list.call(from, given);
      };
      for (let sweep = 0; sweep < 8; sweep++) await run(from, true, {}, 8);
      const found = (await Promise.all(files.map(planned))).filter(Boolean).length;
      expect(found).toBeGreaterThan(20);
      expect(found).toBeLessThan(40);
    });

    it("stay while a delivery names them, one given up included", async () => {
      const waiting = await stored("the text of an alert on its way");
      const dead = await stored("the text of an alert given up");
      const again = await stored("the text of an alert sent a second time");
      const job = (sha256: string) => ({ payload: { archiveSha256: sha256 } });
      const sent: string[] = [];
      const send = async (queue: string, body: unknown) => {
        const { rows } = await owner.query("SELECT pgmq.send($1, $2::jsonb) AS id", [
          queue,
          JSON.stringify(body),
        ]);
        sent.push(rows[0].id);
      };
      await send("connectors_deliver", job(waiting));
      await send("connectors_deliver_dlq", { message: job(dead) });
      await run(aged(40), true);
      expect([await planned(waiting), await planned(dead), await planned(again)]).toEqual([
        false,
        false,
        true,
      ]);
      // Its removal is planned, then the same text is sent again.
      await send("connectors_deliver", job(again));
      await owner.query(
        "UPDATE worker.archive_removals SET planned_at = now() - interval '2 hours'",
      );
      await run(aged(40), true);
      expect(await archive.has(again)).toBe(true);
      await owner.query("SELECT pgmq.purge_queue(q) FROM unnest($1::text[]) q", [
        ["connectors_deliver", "connectors_deliver_dlq"],
      ]);
    });

    it("wait when the archive does not answer, and keep no message waiting", async () => {
      const silent = Object.assign(Object.create(archive) as MemoryArchive, {
        // biome-ignore lint/correctness/useYield: it fails before it gives an object
        async *list() {
          throw new ArchiveError("UNAVAILABLE", "the volume is not there");
        },
        claim: (id: string) => archive.claim(id),
      });
      const past = await message(400);
      await run(silent, true);
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: "error",
          msg: expect.stringContaining("could not look for files that nothing refers to"),
        }),
      );
      const { rowCount } = await owner.query("SELECT 1 FROM api.messages WHERE id = $1", [past]);
      expect(rowCount).toBe(0);
    });
  });

  it("never takes the CONTRL that Libredi sent for a file that nothing refers to", async () => {
    const pipeline = await PostgresPipeline.open();
    const client = await pipeline.worker.connect();
    try {
      const id = await pipeline.receive(pipeline.orders, await pipeline.order());
      await pipeline.run();
      await pipeline.result(id, "delivered");
      const [contrl] = await pipeline.contrls(id);
      const sent = await pipeline.deliveries(id);
      expect(sent).toHaveLength(2); // the order for the ERP, and its CONTRL
      // The connectors have delivered both: nothing names them in a queue any more.
      await pipeline.owner.query("SELECT pgmq.purge_queue('connectors_deliver')");

      // A month later, whatever the job stored is old.
      const archive = new MemoryArchive();
      for (const { archiveSha256 } of sent) {
        await archive.put(await pipeline.archive.get(archiveSha256));
      }
      const lost = await archive.put(new TextEncoder().encode("a file that nothing refers to"));
      const later = Object.assign(Object.create(archive) as MemoryArchive, {
        async *list(given?: ListOptions) {
          for await (const object of archive.list(given))
            yield { ...object, storedAt: daysAgo(31) };
        },
        claim: (id: string) => archive.claim(id),
      });
      await client.query("SELECT * FROM api.worker_archive_watch(1)");
      await pipeline.owner.query("DELETE FROM worker.archive_blind_times");
      const turn = await nextTurn(client, 1);
      const found = await findOrphans(client, later, turn as Turn, {
        environment: "test",
        apply: true,
      });
      expect(found).toMatchObject({ whole: true, asked: 3, files: 1 });
      const { rows } = await pipeline.owner.query("SELECT sha256 FROM worker.archive_removals");
      expect(rows).toEqual([{ sha256: lost.sha256 }]);
      expect(await archive.has(sha256Of(contrl as Uint8Array))).toBe(true);
    } finally {
      client.release();
      await pipeline.close();
    }
  }, 30_000);

  it("writes every legal hold, set or lifted, in the audit log", async () => {
    const held = await message(10);
    await owner.query("UPDATE api.messages SET legal_hold = true WHERE id = $1", [held]);
    await owner.query("UPDATE api.messages SET legal_hold = false WHERE id = $1", [held]);
    const { rows } = await owner.query(
      "SELECT action, actor_kind FROM api.audit_log WHERE entity_type = 'message' AND entity_id = $1 ORDER BY id",
      [held],
    );
    expect(rows).toEqual([
      { action: "message.legal-hold", actor_kind: "user" },
      { action: "message.legal-hold-lifted", actor_kind: "user" },
    ]);
  });

  it("sends a follow-up while more is due than a job removes, in a transaction of its own", async () => {
    await owner.query("DELETE FROM pgmq.q_worker_retention");
    for (let n = 0; n < 3; n++) await message(150, { sha256: await file(`follow-up ${n}`) });
    const before = (await messages()).size;
    const handler = createRetentionSweep({
      policy,
      apply: true,
      archive,
      log: () => undefined,
      perJob: 2,
    });
    const client = await worker.connect();
    try {
      await client.query("BEGIN");
      await handler(
        {
          type: "retention.sweep",
          version: 1,
          environment: "test",
          enqueuedAt: new Date().toISOString(),
          payload: {},
        },
        client,
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect((await messages()).size).toBe(before - 2);
    const { rows } = await owner.query<{ message: Job }>(
      "SELECT message FROM pgmq.q_worker_retention",
    );
    expect(rows.map((row) => row.message)).toEqual([
      expect.objectContaining({
        type: "retention.sweep",
        environment: "test",
        payload: { continuation: 1 },
      }),
    ]);
    // Once nothing more is due, no follow-up.
    await owner.query("DELETE FROM pgmq.q_worker_retention");
    await sweep(true);
    await sweep(true);
    expect((await owner.query("SELECT 1 FROM pgmq.q_worker_retention")).rowCount).toBe(0);
  });

  it("keeps to the floor of the environment, which only the database owner sets", async () => {
    await owner.query(
      "INSERT INTO api.environments (key, name, is_production) VALUES ('production', 'Production', true)",
    );
    const apply = (retention: string) =>
      worker.query("SELECT * FROM api.worker_retention_apply('production', $1, '{}', '{}', 10)", [
        retention,
      ]);
    // Production without a floor of the owner: 6 years, the default of the policy.
    for (const retention of ["P90D", "P1Y", "P5Y"]) {
      await expect(apply(retention), retention).rejects.toThrow(/at least the floor/);
    }
    await apply("P6Y");
    // The owner lowers it to a year, on the calendar: 360 days stay under it.
    await owner.query(
      "INSERT INTO api.retention_floors (environment_id, floor) SELECT id, interval '1 year' FROM api.environments WHERE key = 'production'",
    );
    await apply("P1Y");
    await expect(apply("P360D")).rejects.toThrow(/at least the floor/);
    // Neither the worker nor the api may change it.
    await expect(
      worker.query("UPDATE api.retention_floors SET floor = interval '1 day'"),
    ).rejects.toThrow(/permission denied/);
    // A policy with no default, and no type it names, has nothing to compare.
    await worker.query(
      "SELECT * FROM api.worker_retention_apply('production', NULL, '{}', '{}', 10)",
    );

    // A policy under the floor: the worker says so at each sweep and removes no message; the files
    // already out of the database, planned for removal, still go.
    await owner.query("DELETE FROM api.retention_floors");
    const productionId = (
      await owner.query("SELECT id FROM api.environments WHERE key = 'production'")
    ).rows[0].id as number;
    const productionPartner = (
      await owner.query(
        "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
        [productionId],
      )
    ).rows[0].id as number;
    const expired = await message(3 * 365, {
      environmentId: productionId,
      partner: productionPartner,
    });
    const { sha256: planned } = await archive.put(
      new TextEncoder().encode("a file already out of the database"),
    );
    await owner.query(
      "INSERT INTO worker.archive_removals (sha256, environment, planned_at) VALUES ($1, 'production', now() - interval '2 hours')",
      [planned],
    );
    const short = loadRetentionPolicy({
      schemaVersion: 1,
      environments: { production: { default: "P2Y" } },
    });
    const underFloor = async (apply: boolean) => {
      const said: Record<string, unknown>[] = [];
      const handler = createRetentionSweep({
        policy: short,
        apply,
        archive,
        log: (entry) => said.push(entry),
      });
      const client = await worker.connect();
      try {
        await client.query("BEGIN");
        await handler(
          {
            type: "retention.sweep",
            version: 1,
            environment: "production",
            enqueuedAt: new Date().toISOString(),
            payload: {},
          },
          client,
        );
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      return said;
    };
    const refused = expect.objectContaining({
      level: "error",
      msg: expect.stringContaining("floor"),
      floor: "6 years",
    });
    // A dry run says it, and reports nothing under a policy the database refuses.
    expect(await underFloor(false)).toEqual([refused]);
    expect(await underFloor(true)).toEqual([
      refused,
      expect.objectContaining({ msg: "retention applied", messagesRemoved: 0, filesRemoved: 1 }),
    ]);
    expect(await messages()).toContain(expired);
    expect(await inArchive(planned)).toBe(false);
    const { rows: applied } = await owner.query(
      "SELECT 1 FROM api.audit_log WHERE action = 'retention.apply' AND entity_id = 'production'",
    );
    expect(applied).toEqual([]);
  });

  it("takes only the durations of a policy, each kept to the floor from any day of reception", async () => {
    await owner.query("INSERT INTO api.environments (key, name) VALUES ('floors', 'Floors')");
    const apply = (
      defaultRetention: string | null,
      types: string[] | null = [],
      retentions: (string | null)[] | null = [],
    ) =>
      worker.query("SELECT * FROM api.worker_retention_apply('floors', $1, $2, $3, 10)", [
        defaultRetention,
        types,
        retentions,
      ]);
    // Not the form of contracts/retention: one whole number of years, months or days.
    for (const retention of [
      "1 mon -29 days",
      "-1 day",
      "P1Y2M",
      "PT48H",
      "infinity",
      "P0D",
      "P1W",
    ]) {
      await expect(apply(retention), retention).rejects.toThrow(/at least the floor/);
    }
    // A type without its duration, or durations without their types.
    await expect(apply("P1D", ["INVOIC"], [null])).rejects.toThrow(/at least the floor/);
    await expect(apply("P1D", ["INVOIC"], [])).rejects.toThrow(/at least the floor/);
    await expect(apply("P1D", [], null)).rejects.toThrow(/at least the floor/);
    await apply("P1D", ["INVOIC"], ["P30D"]);
    // A month from the 31st of January is 28 or 29 days: under a floor of 31 days, whatever today is.
    await owner.query(
      "INSERT INTO api.retention_floors (environment_id, floor) SELECT id, interval '31 days' FROM api.environments WHERE key = 'floors'",
    );
    await expect(apply("P1M")).rejects.toThrow(/at least the floor/);
    await apply("P31D");
    await apply("P2M");
    // The worker's check answers as the removal does; nothing for an environment that is not there.
    const check = (
      environment: string,
      defaultRetention: string | null,
      types: string[],
      retentions: (string | null)[],
    ) =>
      worker
        .query("SELECT floor, allowed FROM api.worker_retention_floor_check($1, $2, $3, $4)", [
          environment,
          defaultRetention,
          types,
          retentions,
        ])
        .then((result) => result.rows);
    expect(await check("floors", "P1M", [], [])).toEqual([{ floor: "31 days", allowed: false }]);
    expect(await check("floors", "P2M", ["INVOIC"], ["P31D"])).toEqual([
      { floor: "31 days", allowed: true },
    ]);
    expect(await check("floors", null, ["INVOIC"], [null])).toEqual([
      { floor: "31 days", allowed: false },
    ]);
    expect(await check("nowhere", "P2M", [], [])).toEqual([]);
    // At most 200 message types, whatever durations they have.
    const types = Array.from({ length: 201 }, (_, i) => `TYPE${i}`);
    await expect(
      apply(
        "P2M",
        types,
        types.map(() => "P2M"),
      ),
    ).rejects.toThrow(/at least the floor/);
    await apply(
      "P2M",
      types.slice(0, 200),
      types.slice(0, 200).map(() => "P2M"),
    );
    // A floor of months and days, from every day of reception: a month and a day from the 1st of
    // March is 32 days.
    await owner.query(
      "UPDATE api.retention_floors SET floor = interval '1 mon 1 day' WHERE environment_id = (SELECT id FROM api.environments WHERE key = 'floors')",
    );
    await expect(apply("P31D")).rejects.toThrow(/at least the floor/);
    await apply("P32D");
    // Every change of the floor is in the audit log, with the floor before and after.
    await owner.query(
      "DELETE FROM api.retention_floors WHERE environment_id = (SELECT id FROM api.environments WHERE key = 'floors')",
    );
    const { rows: changes } = await owner.query(
      "SELECT action, actor_kind, details FROM api.audit_log WHERE entity_type = 'environment' AND entity_id = 'floors' ORDER BY id",
    );
    expect(changes).toEqual([
      {
        action: "retention.floor-set",
        actor_kind: "user",
        details: { before: null, after: "31 days" },
      },
      {
        action: "retention.floor-set",
        actor_kind: "user",
        details: { before: "31 days", after: "1 mon 1 day" },
      },
      {
        action: "retention.floor-removed",
        actor_kind: "user",
        details: { before: "1 mon 1 day", after: null },
      },
    ]);
    // The helpers are the owner's: the worker reaches them through its two functions only.
    await expect(
      worker.query("SELECT api.retention_keeps_to('P1D', interval '1 day')"),
    ).rejects.toThrow(/permission denied/);
  });

  it("sets a legal hold for the api, in the name of the person who asks", async () => {
    await owner.query(
      "CREATE ROLE libredi_test_retention_api LOGIN PASSWORD 'test-only-password' IN ROLE libredi_api",
    );
    const url = new URL(database.url);
    url.username = "libredi_test_retention_api";
    url.password = "test-only-password";
    const api = new pg.Pool({ connectionString: url.toString(), max: 1 });
    try {
      const held = await message(10);
      const set = async (hold: boolean, id = held) =>
        (
          await api.query(
            "SELECT api.set_legal_hold('test', $1, $2, 'token', 'compliance-officer') AS done",
            [id, hold],
          )
        ).rows[0].done as boolean | null;
      expect(await set(true)).toBe(true);
      expect(await set(true)).toBe(false);
      expect(await set(false)).toBe(true);
      expect(await set(true, "01900000-0000-7000-8000-000000000999")).toBeNull();
      // The person it names is for its own update only: an operator's UPDATE after it, in the same
      // transaction, is recorded under the operator's role.
      const client = await owner.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          "SELECT api.set_legal_hold('test', $1, true, 'token', 'compliance-officer')",
          [held],
        );
        await client.query("UPDATE api.messages SET legal_hold = false WHERE id = $1", [held]);
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      const { rows } = await owner.query(
        "SELECT action, actor_kind, actor, details ->> 'role' AS role FROM api.audit_log WHERE entity_type = 'message' AND entity_id = $1 ORDER BY id",
        [held],
      );
      const operator = (await owner.query("SELECT session_user AS name")).rows[0].name as string;
      // The person the api names, and the role that called, which shows the api spoke for them.
      const api_ = "libredi_test_retention_api";
      expect(rows).toEqual([
        {
          action: "message.legal-hold",
          actor_kind: "token",
          actor: "compliance-officer",
          role: api_,
        },
        {
          action: "message.legal-hold-lifted",
          actor_kind: "token",
          actor: "compliance-officer",
          role: api_,
        },
        {
          action: "message.legal-hold",
          actor_kind: "token",
          actor: "compliance-officer",
          role: operator,
        },
        {
          action: "message.legal-hold-lifted",
          actor_kind: "user",
          actor: operator,
          role: operator,
        },
      ]);
      // A person the api cannot name is refused, as is a hold that is neither set nor lifted.
      for (const [kind, actor, hold] of [
        ["service", "worker", true],
        ["token", "", true],
        ["token", "x".repeat(201), true],
        ["token", "compliance-officer", null],
      ] as const) {
        await expect(
          api.query("SELECT api.set_legal_hold('test', $1, $2, $3, $4)", [held, hold, kind, actor]),
        ).rejects.toThrow(/a legal hold is set or lifted by a user, a token or an MCP client/);
      }
      // Each role has its own functions: the worker sets no hold, the api removes nothing.
      await expect(
        worker.query("SELECT api.set_legal_hold('test', $1, true, 'user', 'someone')", [held]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        api.query("SELECT * FROM api.worker_retention_apply('test', 'P6Y', '{}', '{}', 10)"),
      ).rejects.toThrow(/permission denied/);
      // The api may not set the column itself, only through the function.
      await expect(
        api.query("UPDATE api.messages SET legal_hold = true WHERE id = $1", [held]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await api.end();
    }
  });
});
