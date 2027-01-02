import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AlertSettings, type Channel, channelKey, incidentId } from "@libredi/alerts";
import { ArchiveError } from "@libredi/archive";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import type { Job, SqlClient } from "@libredi/queue";
import { Registry } from "@libredi/service-kit";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertDeliveryId } from "../pipeline/alerts.ts";
import { MemoryArchive } from "../pipeline/memory.ts";
import type { Archive } from "../pipeline/ports.ts";
import {
  ALERT_RETRY_MOST_MS,
  ALERT_RETRY_MS,
  type AlertRecord,
  AlertSettingsError,
  ASKED_FAILURES,
  ASKED_MS,
  ASKED_READS,
  alertMessages,
  alertResult,
  alertRetryMs,
  askedForAcknowledgement,
  claimableNow,
  createAlertSweep,
  loadAlertSettings,
  PgAlertStore,
  parseAlertSettings,
  waitedForAcknowledgement,
} from "./alerts.ts";

/*
 * Who is told when a message needs a person (#420): the settings file, and the sweep of an
 * environment on PostgreSQL, as the worker's login role, with its store of the alerts sent.
 * Fictitious data only.
 */

const example = {
  consoleUrl: "https://edi.example.org",
  environments: {
    production: {
      stuckAfterMinutes: 30,
      acknowledgementWithinMinutes: 1440,
      channels: [
        { type: "email", to: ["edi-team@example.org"], endpoint: "alerts-mail" },
        { type: "webhook", url: "https://hooks.example.org/edi", endpoint: "alerts-hook" },
      ],
    },
    test: { failed: false, stuckAfterMinutes: null, channels: [] },
  },
};

describe("the alert settings file", () => {
  it("gives the settings of each environment, with the defaults of what it does not say", () => {
    const settings = parseAlertSettings(example);
    expect(settings.get("production")).toEqual({
      environment: "production",
      failed: true,
      stuckAfterMinutes: 30,
      acknowledgementWithinMinutes: 1440,
      consoleUrl: "https://edi.example.org",
      channels: [
        { type: "email", to: ["edi-team@example.org"], endpoint: "alerts-mail" },
        // The worker never signs: the connectors' endpoint holds the secret.
        {
          type: "webhook",
          url: "https://hooks.example.org/edi",
          secret: "",
          endpoint: "alerts-hook",
        },
      ],
    });
    expect(settings.get("test")).toMatchObject({ failed: false, stuckAfterMinutes: null });
  });

  it("says every problem at once, in plain language", () => {
    const run = () =>
      parseAlertSettings({
        consoleUrl: "https://edi.example.org",
        colour: "red",
        environments: {
          staging: {},
          production: {
            stuckAfterMinutes: 0,
            channels: [
              { type: "email", to: ["not an address"], endpoint: "alerts-mail" },
              { type: "webhook", url: "http://hooks.example.org/edi", endpoint: "alerts-hook" },
              { type: "email", to: ["edi-team@example.org"] },
              { type: "sms", endpoint: "alerts-sms" },
            ],
          },
        },
      });
    expect(run).toThrow(AlertSettingsError);
    const message = (() => {
      try {
        run();
      } catch (error) {
        return (error as Error).message;
      }
    })();
    for (const part of [
      'unknown setting "colour"',
      "environments.staging: the environments are test and production",
      "stuckAfterMinutes",
      "not an address",
      "https",
      "channels[2]: endpoint names the connectors' outbound endpoint",
      "channels[3]: type is email or webhook",
    ]) {
      expect(message).toContain(part);
    }
  });

  it("reads the example of the repository", async () => {
    const settings = await loadAlertSettings(
      new URL("../../alerts.example.json", import.meta.url).pathname,
    );
    expect([...(settings?.keys() ?? [])]).toEqual(["production", "test"]);
  });

  it("is optional: without the file nobody is told, and a file that is not JSON is refused", async () => {
    const folder = await mkdtemp(join(tmpdir(), "libredi-alerts-"));
    try {
      expect(await loadAlertSettings(join(folder, "alerts.json"))).toBeUndefined();
      await writeFile(join(folder, "alerts.json"), "{ not json");
      await expect(loadAlertSettings(join(folder, "alerts.json"))).rejects.toThrow(/not JSON/);
      await writeFile(join(folder, "alerts.json"), JSON.stringify(example));
      expect((await loadAlertSettings(join(folder, "alerts.json")))?.size).toBe(2);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

/** An outbound interchange, as the worker builds it: UNB 0031 is 1 when it asks for a CONTRL. */
const interchange = (reference: string, asks: boolean) =>
  new TextEncoder().encode(
    [
      "UNA:+.? ",
      `UNB+UNOC:3+9520000000035:14+9520000000011:14+301015:0830+${reference}${asks ? "++++1" : ""}`,
      "UNH+1+DESADV:D:96A:UN:EAN005",
      "BGM+351+DN-0001+9",
      "UNT+3+1",
      `UNZ+1+${reference}`,
      "",
    ].join("'\n"),
  );

describe("the acknowledgement an interchange asks for (#572)", () => {
  /** The files of each message's latest output, as api.worker_output_files gives them. */
  const files = new Map<string, string[]>();
  let queries = 0;
  const client = {
    query: async (_text: string, values?: unknown[]) => {
      queries++;
      return { rows: (files.get(values?.[0] as string) ?? []).map((sha256) => ({ sha256 })) };
    },
  } as unknown as Parameters<typeof askedForAcknowledgement>[0];
  const archive = new MemoryArchive();
  const delivered = (id: string) => ({
    id,
    environment: "production" as const,
    state: "delivered" as const,
    since: new Date("2030-10-14T10:00:00Z"),
  });

  // The archive of the worker says NOT_FOUND for an object it does not have; a failing one throws.
  const gone = "f".repeat(64);
  const damaged = "d".repeat(64);
  const broken = "e".repeat(64);
  const store = {
    put: (bytes: Uint8Array) => archive.put(bytes),
    get: async (sha256: string) => {
      if (sha256 === gone) throw new ArchiveError("NOT_FOUND", "no such object", sha256);
      if (sha256 === damaged) throw new ArchiveError("CORRUPTED", "hash mismatch", sha256);
      if (sha256 === broken) throw new Error("EIO: i/o error");
      return archive.get(sha256);
    },
  };

  it("reads UNB 0031 from the file sent, and keeps the alert when in doubt", async () => {
    files.set("asks", [await archive.put(interchange("IC000101", true))]);
    files.set("silent", [await archive.put(interchange("IC000102", false))]);
    files.set("csv", [await archive.put(new TextEncoder().encode("H;PO-0100;2030-10-15\n"))]);
    const cut = interchange("IC000103", true).subarray(0, 90);
    files.set("cut", [await archive.put(cut)]);
    files.set("gone", [gone]);
    files.set("damaged", [damaged]);
    files.set("broken", [broken]);
    // Two interchanges in one file: the second asks.
    const second = new Uint8Array([
      ...interchange("IC000104", false),
      ...interchange("IC000105", true).subarray(10),
    ]);
    files.set("second", [await archive.put(second)]);
    expect(await askedForAcknowledgement(client, store, "asks")).toBe(true);
    expect(await askedForAcknowledgement(client, store, "silent")).toBe(false);
    expect(await askedForAcknowledgement(client, store, "csv")).toBe(false);
    // Cut after its UNB: what the partner received still asked.
    expect(await askedForAcknowledgement(client, store, "cut")).toBe(true);
    expect(await askedForAcknowledgement(client, store, "gone")).toBe(true);
    expect(await askedForAcknowledgement(client, store, "damaged")).toBe(true);
    expect(await askedForAcknowledgement(client, store, "second")).toBe(true);
    expect(await askedForAcknowledgement(client, store, "no output")).toBe(true);
    await expect(askedForAcknowledgement(client, store, "broken")).rejects.toThrow("EIO");
  });

  it("leaves out the delivered messages that asked for nothing, and reads each file once", async () => {
    const asked = new Map<string, boolean>();
    const failed = { ...delivered("failed"), state: "failed" as const };
    const messages = [failed, ...["asks", "silent", "csv", "gone"].map(delivered)];
    queries = 0;
    const first = await waitedForAcknowledgement(client, store, messages, asked);
    expect(first).toEqual({
      messages: [failed, delivered("asks"), delivered("gone")],
      unchecked: 0,
    });
    expect(queries).toBe(4);
    const again = await waitedForAcknowledgement(client, store, messages, asked);
    expect(again.messages.map((message) => message.id)).toEqual(["failed", "asks", "gone"]);
    expect(queries).toBe(4);
  });

  it("keeps the alert of a file it cannot read, and reads the others (#575 review)", async () => {
    const asked = new Map<string, boolean>();
    const messages = ["broken", "asks", "silent"].map(delivered);
    const result = await waitedForAcknowledgement(client, store, messages, asked);
    expect(result.messages.map((message) => message.id)).toEqual(["broken", "asks"]);
    expect(result.unchecked).toBe(0);
    expect(String(result.error)).toContain("EIO");
    // Not kept: it is read again at the next sweep.
    expect([...asked.keys()]).toEqual(["asks", "silent"]);
  });

  it("stops reading once the archive fails again and again, or the sweep has read long enough", async () => {
    const down = Array.from({ length: ASKED_FAILURES }, (_, i) => delivered(`down${i}`));
    for (const message of down) files.set(message.id, [broken]);
    const stopped = await waitedForAcknowledgement(
      client,
      store,
      [...down, delivered("asks")],
      new Map(),
    );
    expect(stopped.messages).toHaveLength(ASKED_FAILURES);
    expect(stopped.unchecked).toBe(1);
    // A slow archive: the reading stops once ASKED_MS have passed in the sweep.
    let now = 0;
    const slow = await waitedForAcknowledgement(
      client,
      store,
      ["asks", "silent"].map(delivered),
      new Map(),
      () => (now += ASKED_MS / 2 + 1),
    );
    expect(slow).toEqual({ messages: [delivered("asks")], unchecked: 1 });
  });

  it("lets a failure of the database through: the job is tried again", async () => {
    const failing = {
      query: async () => {
        throw new Error("current transaction is aborted");
      },
    } as unknown as Parameters<typeof askedForAcknowledgement>[0];
    await expect(
      waitedForAcknowledgement(failing, store, [delivered("asks")], new Map()),
    ).rejects.toThrow("current transaction is aborted");
  });

  it("reads a bounded number of files per sweep, and leaves the others for the next", async () => {
    const many = Array.from({ length: ASKED_READS + 3 }, (_, i) => delivered(`m${i}`));
    for (const message of many) files.set(message.id, files.get("silent") as string[]);
    const asked = new Map<string, boolean>();
    const first = await waitedForAcknowledgement(client, archive, many, asked);
    expect(first).toEqual({ messages: [], unchecked: 3 });
    const next = await waitedForAcknowledgement(client, archive, many, asked);
    expect(next).toEqual({ messages: [], unchecked: 0 });
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("the alert sweep on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let worker: pg.Pool;
  let environment: number;
  let partner: number;
  const logs: Record<string, unknown>[] = [];
  const settings = parseAlertSettings(example);
  const archive = new MemoryArchive();
  const T0 = new Date("2030-10-15T10:00:00Z");

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    await owner.query(
      "CREATE ROLE libredi_test_alerts LOGIN PASSWORD 'test-only-password' IN ROLE libredi_worker",
    );
    const url = new URL(database.url);
    url.username = "libredi_test_alerts";
    url.password = "test-only-password";
    worker = new pg.Pool({ connectionString: url.toString(), max: 3 });
    environment = (
      await owner.query(
        "INSERT INTO api.environments (key, name) VALUES ('production', 'Production') RETURNING id",
      )
    ).rows[0].id;
    partner = (
      await owner.query(
        "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
        [environment],
      )
    ).rows[0].id;
  }, 30_000);
  afterAll(async () => {
    await worker?.end();
    await owner?.end();
    await database?.drop();
  });

  /** A message received at `received`, failed at `failedAt` when given. */
  const message = async (received: Date, failedAt?: Date): Promise<string> => {
    const id = (
      await owner.query(
        "INSERT INTO api.messages (environment_id, direction, partner_id, received_at) VALUES ($1, 'inbound', $2, $3) RETURNING id",
        [environment, partner, received],
      )
    ).rows[0].id as string;
    if (failedAt !== undefined) {
      await owner.query(
        "SELECT api.try_transition($1, 'received', 'failed', 'worker', NULL, NULL, NULL, $2::jsonb)",
        [id, JSON.stringify({ code: "SYNTAX", message: "UNB is missing." })],
      );
      await owner.query("UPDATE api.transitions SET at = $2 WHERE message_id = $1", [id, failedAt]);
    }
    return id;
  };
  /** One sweep job, as a replica takes it: in a transaction, as the worker's login role. */
  const sweep = async (now: Date, registry?: Registry) => {
    const handler = createAlertSweep({
      settings,
      archive,
      log: (e) => logs.push(e),
      now: () => now,
      ...(registry === undefined ? {} : { registry }),
    });
    const client = await worker.connect();
    try {
      await client.query("BEGIN");
      const job: Job = {
        type: "alerts.sweep",
        version: 1,
        environment: "production",
        enqueuedAt: now.toISOString(),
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
  const deliveries = async () =>
    (
      await owner.query<{ message: { messageId: string; payload: Record<string, string> } }>(
        "SELECT message FROM pgmq.q_connectors_deliver ORDER BY msg_id",
      )
    ).rows.map((row) => row.message);
  const clear = () => owner.query("DELETE FROM pgmq.q_connectors_deliver");

  it("sends a failed and a stuck message to each channel once, however many replicas sweep", async () => {
    await clear();
    await message(new Date(T0.getTime() - 3_600_000), new Date(T0.getTime() - 600_000));
    await message(new Date(T0.getTime() - 2 * 3_600_000)); // received two hours ago, still there
    await message(new Date(T0.getTime() - 60_000)); // received a minute ago: not stuck yet

    const registry = new Registry();
    await Promise.all([sweep(T0, registry), sweep(T0, registry), sweep(T0, registry)]);
    const sent = await deliveries();
    // Prometheus is told of the four alerts and of the sweep (#457).
    expect(registry.render()).toContain(
      'libredi_alerts_total{environment="production",outcome="sent"} 4\n',
    );
    expect(registry.render()).toMatch(
      /libredi_alert_sweep_timestamp_seconds\{environment="production"\} \d+/,
    );
    // Two incidents, two channels: four alerts, each a job of the connectors.
    expect(sent).toHaveLength(4);
    expect(new Set(sent.map((job) => job.payload["endpoint"]))).toEqual(
      new Set(["alerts-mail", "alerts-hook"]),
    );
    const recorded = await owner.query("SELECT key FROM worker.alert_sends WHERE status = 'sent'");
    expect(recorded.rows).toHaveLength(4);
    const email = await archive.get(
      sent.find((job) => job.payload["endpoint"] === "alerts-mail")?.payload[
        "archiveSha256"
      ] as string,
    );
    expect(new TextDecoder().decode(email)).toMatch(/Production: message .*Sample Retail/);
    expect(sent.some((job) => job.messageId === undefined)).toBe(false);

    // The next minutes find the same incidents: nothing more.
    await sweep(new Date(T0.getTime() + 60_000));
    expect(await deliveries()).toHaveLength(4);
  });

  const recordSent = (id: string, reference: string) =>
    owner.query("SELECT api.worker_record_sent($1, 'SENDER', NULL, 'RECIPIENT', NULL, $2)", [
      id,
      reference,
    ]);
  /** The message moved on, and its acknowledgement is awaited, since `at`. */
  const age = async (id: string, at: Date) => {
    await owner.query("UPDATE api.transitions SET at = $2 WHERE message_id = $1", [id, at]);
    await owner.query(
      "UPDATE api.interchanges SET acknowledgement_awaited_since = $2 WHERE message_id = $1 AND acknowledgement_awaited_since IS NOT NULL",
      [id, at],
    );
  };

  it("waits for an acknowledgement of an outbound message only: an inbound one stays delivered (#499)", async () => {
    // Both delivered a day and a half ago: the delay of production is a day.
    const delivered = async (direction: "inbound" | "outbound"): Promise<string> => {
      const id = (
        await owner.query(
          "INSERT INTO api.messages (environment_id, direction, partner_id, received_at) VALUES ($1, $2, $3, $4) RETURNING id",
          [environment, direction, partner, new Date(T0.getTime() - 40 * 3_600_000)],
        )
      ).rows[0].id as string;
      // What it asks for is not known: recorded by a worker of a version before.
      if (direction === "outbound") await recordSent(id, "IC000200");
      let from = "received";
      for (const to of ["parsed", "validated", "mapped", "delivered"]) {
        await owner.query(
          "SELECT api.try_transition($1, $2, $3, 'worker', NULL, NULL, NULL, NULL)",
          [id, from, to],
        );
        from = to;
      }
      await age(id, new Date(T0.getTime() - 36 * 3_600_000));
      return id;
    };
    const inbound = await delivered("inbound");
    const outbound = await delivered("outbound");
    const client = await worker.connect();
    try {
      const found = new Map(
        (await alertMessages(client, settings.get("production") as AlertSettings, T0)).map(
          (snapshot) => [snapshot.id, snapshot.state],
        ),
      );
      expect(found.get(outbound)).toBe("delivered");
      expect(found.has(inbound)).toBe(false);
    } finally {
      client.release();
    }
  });

  it("sends again an alert the connectors could not deliver, after the retry delay", async () => {
    await clear();
    // On the clock of the database, which records the connectors' result.
    const now = Date.now();
    await message(new Date(now - 3_600_000), new Date(now - 300_000));
    await sweep(new Date(now));
    const mail = (await deliveries()).find(
      (delivery) => delivery.payload["endpoint"] === "alerts-mail",
    );
    expect(mail).toBeDefined();
    const deliveryId = mail?.messageId as string;
    expect(deliveryId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8/);

    // The SMTP server refused it: the connectors say so.
    const client = await worker.connect();
    try {
      await client.query("BEGIN");
      await alertResult((e) => logs.push(e))(
        deliveryId,
        "failed",
        { code: "SMTP_REFUSED", message: "550 mailbox unavailable" },
        client,
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(
      (
        await owner.query("SELECT status, reason FROM worker.alert_sends WHERE delivery_id = $1", [
          deliveryId,
        ])
      ).rows[0],
    ).toEqual({ status: "failed", reason: "SMTP_REFUSED: 550 mailbox unavailable" });

    await clear();
    await sweep(new Date(now + 60_000)); // too soon after the failure: not yet
    expect(await deliveries()).toHaveLength(0);
    await sweep(new Date(now + 6 * 60_000));
    const again = await deliveries();
    expect(again.map((delivery) => delivery.messageId)).toEqual([deliveryId]);
  });

  it("sends an alert again for as long as its incident lasts, less and less often (#748)", async () => {
    await clear();
    const now = Date.now();
    await message(new Date(now - 3_600_000), new Date(now - 200_000));
    await sweep(new Date(now));
    const mail = (await deliveries()).find(
      (delivery) => delivery.payload["endpoint"] === "alerts-mail",
    );
    const deliveryId = mail?.messageId as string;
    const refuse = async () => {
      const client = await worker.connect();
      try {
        await client.query("BEGIN");
        await alertResult((e) => logs.push(e))(
          deliveryId,
          "failed",
          { code: "SMTP_AUTH", message: "535 authentication failed" },
          client,
        );
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    };
    // The relay is down for a day. The failures are on the clock of the database, the sweeps on
    // that of the test: each is as far from the last failure as the alert must wait.
    const levels: unknown[] = [];
    const minute = 60_000;
    for (const wait of [5, 10, 20, 40, 60, 60, 60, 60]) {
      logs.length = 0;
      await refuse();
      levels.push(logs.find((entry) => entry["deliveryId"] === deliveryId)?.["level"]);
      await clear();
      await sweep(new Date(Date.now() + (wait - 1) * minute));
      expect(await deliveries()).toHaveLength(0);
      await sweep(new Date(Date.now() + (wait + 1) * minute));
      expect((await deliveries()).map((delivery) => delivery.messageId)).toEqual([deliveryId]);
    }
    // After an hour and a quarter without an answer, somebody has to look at the channel.
    expect(levels).toEqual(["warn", "warn", "warn", "warn", "error", "error", "error", "error"]);
  });

  it("uses the settings saved through the api over the file's, at the next sweep (#548)", async () => {
    // The shape the api saves (services/api/src/storage/postgres.test.ts reads it back through
    // api.worker_alert_settings): an entry of the file, without the environment or any secret.
    const saved = {
      failed: true,
      stuckAfterMinutes: null,
      acknowledgementWithinMinutes: 1440,
      consoleUrl: "https://edi.example.org",
      channels: [
        { type: "email", to: ["night-desk@example.org"], endpoint: "saved-mail" },
        { type: "webhook", url: "https://hooks.example.org/night", endpoint: "saved-hook" },
      ],
    };
    const save = (value: unknown) =>
      owner.query(
        `INSERT INTO api.alert_settings (environment_id, settings) VALUES ($1, $2::jsonb)
          ON CONFLICT (environment_id) DO UPDATE SET settings = EXCLUDED.settings`,
        [environment, JSON.stringify(value)],
      );
    try {
      await clear();
      const now = Date.now() + 3 * 3_600_000;
      await message(new Date(now - 3_600_000), new Date(now - 60_000));
      await save(saved);
      // No restart: the same handler, the file's settings in its options, reads the saved ones.
      await sweep(new Date(now));
      const sent = await deliveries();
      expect(sent.length).toBeGreaterThan(0);
      expect(new Set(sent.map((job) => job.payload["endpoint"]))).toEqual(
        new Set(["saved-mail", "saved-hook"]),
      );

      // Settings this worker cannot use are logged, and the sweep falls back on the file's.
      await clear();
      await message(new Date(now - 3_600_000), new Date(now - 30_000));
      await save({ ...saved, failed: "yes" });
      await sweep(new Date(now + 60_000));
      expect(new Set((await deliveries()).map((job) => job.payload["endpoint"]))).toEqual(
        new Set(["alerts-mail", "alerts-hook"]),
      );
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: "error",
          environment: "production",
          msg: expect.stringMatching(/saved through the api cannot be used/),
          error: expect.stringMatching(/failed is true or false/),
        }),
      );
    } finally {
      await owner.query("DELETE FROM api.alert_settings");
    }
  });

  it("sends a test alert asked through the api to each saved channel, once (#548)", async () => {
    await clear();
    const id = "7e".repeat(32);
    await owner.query("INSERT INTO api.alert_tests (id, environment_id) VALUES ($1, $2)", [
      id,
      environment,
    ]);
    const now = new Date(Date.now() + 6 * 3_600_000);
    // While the file's settings are used, the request waits: the api counted the saved channels.
    await sweep(now);
    expect(
      (await owner.query("SELECT taken_at FROM api.alert_tests WHERE id = $1", [id])).rows[0]
        .taken_at,
    ).toBeNull();
    // Saved through the api: the next sweep takes it.
    await owner.query(
      "INSERT INTO api.alert_settings (environment_id, settings) VALUES ($1, $2::jsonb)",
      [
        environment,
        JSON.stringify({ ...example.environments.production, consoleUrl: example.consoleUrl }),
      ],
    );
    try {
      await sweep(new Date(now.getTime() + 60_000));
    } finally {
      await owner.query("DELETE FROM api.alert_settings");
    }
    const channels = settings.get("production")?.channels ?? [];
    const tests = (await deliveries()).filter((job) =>
      channels.some((channel) => job.messageId === alertDeliveryId(id, channel)),
    );
    // Through the connectors like any alert: one job per channel, to its endpoint.
    expect(tests.map((job) => job.payload["endpoint"]).sort()).toEqual([
      "alerts-hook",
      "alerts-mail",
    ]);
    const email = tests.find((job) => job.payload["endpoint"] === "alerts-mail");
    const text = new TextDecoder().decode(
      await archive.get(email?.payload["archiveSha256"] as string),
    );
    expect(text).toMatch(/Production: a test alert\./);
    expect(text).toMatch(/Nothing needs a person/);
    const hook = tests.find((job) => job.payload["endpoint"] === "alerts-hook");
    const event = JSON.parse(
      new TextDecoder().decode(await archive.get(hook?.payload["archiveSha256"] as string)),
    );
    expect(event).toMatchObject({
      type: "libredi.alert",
      id,
      kind: "test",
      environment: "production",
    });
    expect(logs).toContainEqual(
      expect.objectContaining({ msg: "test alert sent", alertId: id, channels: 2 }),
    );
    // Taken once: the next sweep sends it no more.
    expect(
      (await owner.query("SELECT taken_at FROM api.alert_tests WHERE id = $1", [id])).rows[0]
        .taken_at,
    ).not.toBeNull();
    await clear();
    await sweep(new Date(now.getTime() + 120_000));
    expect(
      (await deliveries()).filter((job) =>
        channels.some((channel) => job.messageId === alertDeliveryId(id, channel)),
      ),
    ).toEqual([]);
  });

  it("lets the worker read the saved settings only through api.worker_alert_settings", async () => {
    await expect(worker.query("SELECT settings FROM api.alert_settings")).rejects.toMatchObject({
      code: "42501",
    });
    await expect(worker.query("SELECT id FROM api.alert_tests")).rejects.toMatchObject({
      code: "42501",
    });
    const { rows } = await worker.query("SELECT api.worker_alert_settings('production') AS s");
    expect(rows[0].s).toBeNull();
  });

  it("sends nothing for an environment without channels, and the schedules sweep each environment every minute", async () => {
    await clear();
    const handler = createAlertSweep({ settings: new Map(), archive, log: () => {} });
    const client = await worker.connect();
    try {
      await client.query("BEGIN");
      await handler(
        {
          type: "alerts.sweep",
          version: 1,
          environment: "production",
          enqueuedAt: T0.toISOString(),
          payload: {},
        },
        client,
      );
      await client.query("COMMIT");
      expect(await deliveries()).toHaveLength(0);

      // The migrations put one alert sweep and one retention sweep (0021) per environment in
      // worker.schedules, due at once, each sent to its own queue.
      const { rows } = await client.query<{ schedule: string }>(
        "SELECT schedule FROM worker.run_due_schedules() ORDER BY schedule",
      );
      expect(rows.map((row) => row.schedule)).toEqual([
        "alerts-production",
        "alerts-test",
        "retention-production",
        "retention-test",
      ]);
      const jobs = (
        await owner.query<{ message: Job }>(
          "SELECT message FROM pgmq.q_worker_schedules ORDER BY msg_id",
        )
      ).rows.map((row) => row.message);
      expect(jobs.map((job) => `${job.type} ${job.environment}`).sort()).toEqual([
        "alerts.sweep production",
        "alerts.sweep test",
      ]);
      // Retention has a queue of its own: no alert sweep waits behind it.
      const retention = (
        await owner.query<{ message: Job }>(
          "SELECT message FROM pgmq.q_worker_retention ORDER BY msg_id",
        )
      ).rows.map((row) => row.message);
      expect(retention.map((job) => `${job.type} ${job.environment}`).sort()).toEqual([
        "retention.sweep production",
        "retention.sweep test",
      ]);
      expect(
        (await client.query("SELECT count(*)::int AS n FROM worker.run_due_schedules()")).rows[0].n,
      ).toBe(0);
    } finally {
      client.release();
    }
  });

  it("waits for the CONTRL of an outbound interchange that asked for one only (#572)", async () => {
    // Delivered a day and a half ago; the delay of production is a day.
    const sent = async (asks: boolean, reference: string): Promise<string> => {
      const id = (
        await owner.query(
          "INSERT INTO api.messages (environment_id, direction, partner_id, received_at) VALUES ($1, 'outbound', $2, $3) RETURNING id",
          [environment, partner, new Date(T0.getTime() - 40 * 3_600_000)],
        )
      ).rows[0].id as string;
      // What it asks for is not known, as of a worker of a version before: its file says it.
      await recordSent(id, reference);
      let from = "received";
      for (const to of ["parsed", "validated", "mapped", "delivered"]) {
        await owner.query(
          "SELECT api.try_transition($1, $2, $3, 'worker', NULL, NULL, NULL, NULL)",
          [id, from, to],
        );
        from = to;
      }
      await age(id, new Date(T0.getTime() - 36 * 3_600_000));
      const bytes = interchange(reference, asks);
      const sha256 = await archive.put(bytes);
      await owner.query(
        "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), $2) ON CONFLICT DO NOTHING",
        [sha256, bytes.length],
      );
      const output = (
        await owner.query(
          "INSERT INTO api.outputs (message_id, version, mapping_version_ids) VALUES ($1, 1, '{}') RETURNING id",
          [id],
        )
      ).rows[0].id;
      await owner.query(
        "INSERT INTO api.output_files (output_id, sha256, file_name) VALUES ($1, decode($2, 'hex'), $3)",
        [output, sha256, `${reference}.edi`],
      );
      return id;
    };
    const asks = await sent(true, "IC000201");
    const silent = await sent(false, "IC000202");
    await sweep(T0);
    // The incidents recorded, one key per channel: `<incident>:<channel>`.
    const { rows } = await owner.query<{ key: string }>("SELECT key FROM worker.alert_sends");
    const incidents = new Set(rows.map((row) => row.key.split(":")[0]));
    const incident = (id: string) =>
      incidentId("missing-acknowledgement", {
        id,
        environment: "production",
        state: "delivered",
        since: new Date(T0.getTime() - 36 * 3_600_000),
      });
    expect(incidents.has(incident(asks))).toBe(true);
    expect(incidents.has(incident(silent))).toBe(false);
  });

  it("never lets alerts it cannot send hide a new incident (#605)", async () => {
    // 101 messages failed an hour ago: told together on both channels.
    const base = Date.now();
    for (let i = 0; i < 101; i++) {
      await message(new Date(base - 2 * 3_600_000), new Date(base - 3_600_000));
    }
    await sweep(new Date(base));
    // The webhook was down since: each of its alerts is due again. The emails were sent.
    const production = settings.get("production") as AlertSettings;
    const hook = channelKey(
      production.channels.find((channel) => channel.type === "webhook") as Channel,
    );
    await owner.query(
      "UPDATE worker.alert_sends SET status = 'failed', attempts = 6, at = $2 WHERE key LIKE '%:' || $1",
      [hook, new Date(base - ALERT_RETRY_MOST_MS)],
    );
    // A new failure is alerted on both channels at the next sweep, whatever is behind it.
    const failedAt = new Date(base + 90_000);
    const fresh = await message(new Date(base + 80_000), failedAt);
    await sweep(new Date(base + 120_000));
    const id = incidentId("failed", {
      id: fresh,
      environment: "production",
      state: "failed",
      since: failedAt,
    });
    const { rows } = await owner.query<{ status: string }>(
      "SELECT status FROM worker.alert_sends WHERE key LIKE $1 || ':%'",
      [id],
    );
    expect(rows.map((row) => row.status)).toEqual(["sent", "sent"]);
  });

  it("tells of a backlog once an hour on each channel, and of each failure once (#834)", async () => {
    // Whole hours, long after the other tests: an alert of many is one for the hour.
    const hour = Date.parse("2031-03-03T08:00:00Z");
    const at = (minutes: number) => new Date(hour + minutes * 60_000);
    const mails = async () => {
      const found = (await deliveries()).filter((job) => job.payload["endpoint"] === "alerts-mail");
      await clear();
      return found.map((job) => job.payload["subject"]);
    };
    await clear();
    // The worker comes back after a night: 300 messages have waited for two hours and more.
    await owner.query(
      `INSERT INTO api.messages (environment_id, direction, partner_id, received_at)
        SELECT $1, 'inbound', $2, $3::timestamptz - n * interval '1 second' FROM generate_series(1, 300) n`,
      [environment, partner, at(-120)],
    );
    await sweep(at(0));
    expect(await mails()).toEqual([
      expect.stringMatching(
        /^\[Libredi\] Production: 300 messages with Sample Retail are stuck, the oldest received since 2031-03-03T05:55:00/,
      ),
    ]);
    for (const minute of [1, 2, 59]) await sweep(at(minute));
    expect(await mails()).toEqual([]);
    await sweep(at(60));
    expect(await mails()).toEqual([expect.stringContaining("300 messages")]);

    // They are done but one, which stays: an incident of its own.
    await owner.query(
      `DELETE FROM api.messages WHERE received_at < $1 AND received_at > $2
        AND id <> (SELECT id FROM api.messages WHERE received_at < $1 ORDER BY received_at DESC LIMIT 1)`,
      [at(-119), at(-180)],
    );
    await sweep(at(61));
    expect(await mails()).toEqual([expect.stringMatching(/Production: message .* received since/)]);

    // Fifty failures: told together, recorded one by one, and never again while it was delivered.
    const failures = await Promise.all(Array.from({ length: 50 }, () => message(at(61), at(62))));
    await sweep(at(63));
    expect(await mails()).toEqual([
      expect.stringContaining("50 messages with Sample Retail failed"),
    ]);
    await sweep(at(130));
    expect(await mails()).toEqual([]);
    const told = async () =>
      (
        await owner.query(
          "SELECT status, count(*)::int AS alerts, count(DISTINCT delivery_id)::int AS deliveries, max(attempts) AS attempts FROM worker.alert_sends WHERE key = ANY ($1) GROUP BY 1",
          [
            failures.flatMap((id) => {
              const incident = incidentId("failed", {
                id,
                environment: "production",
                state: "failed",
                since: at(62),
              });
              return (settings.get("production") as AlertSettings).channels.map(
                (channel) => `${incident}:${channelKey(channel)}`,
              );
            }),
          ],
        )
      ).rows;
    expect(await told()).toEqual([{ status: "sent", alerts: 100, deliveries: 2, attempts: 1 }]);

    // The relay refused that mail: the fifty are told again, in one.
    const production = settings.get("production") as AlertSettings;
    const mail = production.channels.find((channel) => channel.type === "email") as Channel;
    const { rows: refused } = await owner.query<{ delivery_id: string }>(
      "SELECT delivery_id FROM worker.alert_sends WHERE key = $1 || ':' || $2",
      [
        incidentId("failed", {
          id: failures[0] as string,
          environment: "production",
          state: "failed",
          since: at(62),
        }),
        channelKey(mail),
      ],
    );
    const client = await worker.connect();
    try {
      await alertResult(() => {}, new Registry())(
        refused[0]?.delivery_id as string,
        "failed",
        { code: "REFUSED", message: "the relay refused it" },
        client as never,
      );
    } finally {
      client.release();
    }
    await owner.query(
      "UPDATE worker.alert_sends SET at = $1 WHERE status = 'failed' AND reason LIKE 'REFUSED%'",
      [at(130)],
    );
    await sweep(at(140));
    expect(await mails()).toEqual([
      expect.stringContaining("50 messages with Sample Retail failed"),
    ]);
    expect(await told()).toEqual([{ status: "sent", alerts: 100, deliveries: 2, attempts: 2 }]);

    // The webhook is down for hours: the twenty are told again after 5, 10, 20, 40, then 60 minutes
    // (#748), in one alert, whose own record starts again each hour. The mail, which went, is never
    // sent a second time.
    await clear();
    const late = await Promise.all(Array.from({ length: 20 }, () => message(at(299), at(300))));
    const sent = { mails: 0, hooks: 0 };
    for (let minute = 301; minute < 600; minute += 20) {
      await sweep(at(minute));
      const jobs = await deliveries();
      await clear();
      sent.mails += jobs.filter((job) => job.payload["endpoint"] === "alerts-mail").length;
      for (const job of jobs.filter((job) => job.payload["endpoint"] === "alerts-hook")) {
        sent.hooks++;
        await owner.query(
          "UPDATE worker.alert_sends SET status = 'failed', at = $2 WHERE delivery_id = $1 AND status = 'sent'",
          [job.messageId, at(minute)],
        );
      }
    }
    expect(late).toHaveLength(20);
    expect(sent).toEqual({ mails: 1, hooks: 8 });
  }, 60_000);

  it("leaves out of the batch exactly what the store would not claim (#605 review)", async () => {
    const now = new Date("2030-10-20T10:00:00Z");
    const ago = (ms: number) => new Date(now.getTime() - ms);
    const states: [string, AlertRecord | undefined][] = [
      ["never tried", undefined],
      ["sent", { status: "sent", attempts: 1, at: ago(3_600_000) }],
      ["due", { status: "failed", attempts: 1, at: ago(ALERT_RETRY_MS + 1_000) }],
      ["due at the second", { status: "failed", attempts: 1, at: ago(ALERT_RETRY_MS) }],
      ["not yet due", { status: "failed", attempts: 1, at: ago(ALERT_RETRY_MS - 1_000) }],
      ["failed twice, due", { status: "failed", attempts: 2, at: ago(alertRetryMs(2)) }],
      ["failed twice, too soon", { status: "failed", attempts: 2, at: ago(ALERT_RETRY_MS) }],
      ["failed for days, due", { status: "failed", attempts: 200, at: ago(ALERT_RETRY_MOST_MS) }],
      [
        "failed for days, too soon",
        { status: "failed", attempts: 200, at: ago(ALERT_RETRY_MOST_MS - 1_000) },
      ],
    ];
    const client = await worker.connect();
    try {
      for (const [name, record] of states) {
        const key = `${"c".repeat(64)}:${name}`;
        await client.query("BEGIN");
        if (record !== undefined) {
          await client.query(
            "INSERT INTO worker.alert_sends (key, status, attempts, at) VALUES ($1, $2, $3, $4)",
            [key, record.status, record.attempts, record.at],
          );
        }
        const claimed = await new PgAlertStore(client).claim(key, now, ALERT_RETRY_MS);
        await client.query("ROLLBACK");
        expect([name, claimableNow(record, now)]).toEqual([name, claimed]);
      }
    } finally {
      client.release();
    }
  });

  it("gives every alert the delivery id that the connectors' result names", () => {
    const channel = example.environments.production.channels[0] as {
      type: "email";
      to: string[];
      endpoint: string;
    };
    expect(alertDeliveryId("a".repeat(64), channel)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8/);
  });
});

describe("a test alert no channel received", () => {
  it("is logged as not sent, not as sent (#548)", async () => {
    const logs: Record<string, unknown>[] = [];
    const saved = {
      failed: true,
      stuckAfterMinutes: null,
      acknowledgementWithinMinutes: null,
      consoleUrl: "https://edi.example.org",
      channels: [{ type: "email", to: ["edi-team@example.org"], endpoint: "alerts-mail" }],
    };
    // A sweep as the database answers it: saved settings, the lock, one test waiting, no message.
    const client = {
      query: async (sql: string) => {
        if (sql.includes("worker_alert_settings")) return { rows: [{ settings: saved }] };
        if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked: true }] };
        if (sql.includes("worker_take_alert_tests")) {
          return { rows: [{ id: "5e".repeat(32), requested_at: new Date() }] };
        }
        return { rows: [] };
      },
    } as unknown as SqlClient;
    // Every channel fails: the archive cannot keep the email.
    const archive = {
      put: async () => {
        throw new Error("the archive's disk is full");
      },
    } as unknown as Archive;
    const handler = createAlertSweep({ settings: new Map(), archive, log: (e) => logs.push(e) });
    await handler(
      {
        type: "alerts.sweep",
        version: 1,
        environment: "production",
        enqueuedAt: new Date().toISOString(),
        payload: {},
      },
      client,
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "error",
        msg: "a test alert could not be sent to a channel",
      }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({ level: "warn", msg: "test alert not sent to any channel" }),
    );
    expect(logs.some((entry) => entry["msg"] === "test alert sent")).toBe(false);
  });
});

describe("the metrics of the in-app alerts", () => {
  it("say when an environment without channels was swept, and count the alerts not delivered", async () => {
    const registry = new Registry();
    const handler = createAlertSweep({
      settings: new Map(),
      archive: {} as Archive,
      log: () => {},
      registry,
    });
    const job: Job = {
      type: "alerts.sweep",
      version: 1,
      environment: "test",
      enqueuedAt: new Date().toISOString(),
      payload: {},
    };
    // Without settings, saved through the api (#548) or in the file, the sweep reads only that
    // nothing was saved.
    const nothingSaved = {
      query: async () => ({ rows: [{ settings: null }] }),
    } as unknown as SqlClient;
    await handler(job, nothingSaved);
    expect(registry.render()).toMatch(
      /libredi_alert_sweep_timestamp_seconds\{environment="test"\} \d+/,
    );

    const client = { query: async () => ({ rows: [{ attempts: 1 }] }) } as unknown as SqlClient;
    const result = alertResult(() => {}, registry);
    await result("0190f4a0-0000-8000-8000-000000000001", "delivered", undefined, client);
    await result(
      "0190f4a0-0000-8000-8000-000000000002",
      "failed",
      { code: "SMTP_REFUSED", message: "550" },
      client,
    );
    expect(registry.render()).toContain("libredi_alert_deliveries_failed_total 1\n");
    // Every series is there from the start, at 0: increase() sees the first failure.
    expect(new Registry().render()).toBe("");
    const fresh = new Registry();
    alertResult(() => {}, fresh);
    expect(fresh.render()).toContain("libredi_alert_deliveries_failed_total 0\n");
    expect(fresh.render()).toContain(
      'libredi_alerts_total{environment="production",outcome="failed"} 0\n',
    );
  });
});
