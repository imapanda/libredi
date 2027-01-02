import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { freePort, runServiceProcess } from "@libredi/service-kit/testing-process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { folderArchive } from "./archive.ts";
import { readConfig } from "./config.ts";
import {
  connectionsOf,
  PIPELINE_RETRY,
  RESULTS_RETRY,
  type RunningWorker,
  startWorker,
} from "./start.ts";

/*
 * The worker as it runs in production, on PostgreSQL: its login role is a member of
 * libredi_worker only, its queues and stores are those of packages/db, its archive a folder, its
 * flows those the api stores (#452): the reference flow orders-to-csv, recorded as
 * `libredi flow import` records it. A message recorded as the api's intake does, and its first
 * job, end as a transport.deliver job for the connectors with the CSV the flow expects; the
 * connectors' result then moves it to delivered. A change of the flow's versions takes effect at
 * the next message, without a restart; production runs no draft. A message left received for two
 * hours is alerted: the scheduler sends the sweep of its environment, which sends the alert (#420).
 */

const repo = new URL("../../../../", import.meta.url);

describe.skipIf(TEST_DATABASE_URL === "")("the worker on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let scratch: string;
  let worker: RunningWorker | undefined;
  let replica: (log: (entry: Record<string, unknown>) => void) => Promise<RunningWorker>;
  const logs: Record<string, unknown>[] = [];
  const ids: Record<string, string> = {};
  const yaml = async (path: string) =>
    parse(await readFile(new URL(path, repo), "utf8")) as Record<string, unknown>;
  const one = async (sql: string, values: unknown[] = []) =>
    (await owner.query(sql, values)).rows[0] as Record<string, unknown>;

  /** A new version of the mapping, as the api records it: a draft. */
  const newVersion = async (version: number) => {
    const document = await yaml("examples/flows/orders-to-csv/orders.mapping.yaml");
    return String(
      (
        await one(
          `INSERT INTO api.mapping_versions (mapping_id, version, document, sha256)
            VALUES ($1, $2, $3::jsonb, sha256(convert_to($3::text, 'UTF8'))) RETURNING id`,
          [ids["mapping"], version, JSON.stringify(document)],
        )
      )["id"],
    );
  };

  /** A flow of an environment, as `libredi flow import` makes it. */
  const newFlow = async (environment: string, partner: string, endpoint: string) => {
    const format = await yaml("examples/flows/orders-to-csv/orders.csv.yaml");
    return String(
      (
        await one(
          `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type,
              message_version, destination_endpoint_id, settings)
            VALUES ($1, $2, 'Distributor orders to the ERP', 'inbound', 'ORDERS', 'D.96A', $3, $4)
            RETURNING id`,
          [environment, partner, endpoint, JSON.stringify({ format })],
        )
      )["id"],
    );
  };

  /**
   * What the api's intake does: the file in the archive, the message, its first job. Each file
   * has an interchange reference of its own, or it would be a duplicate of the first.
   */
  let received = 100;
  const receive = async (
    environment: "test" | "production",
    flow: string,
    partner = ids[`${environment} partner`],
  ) => {
    const archive = await folderArchive(join(scratch, "archive"));
    const reference = `IC${String(++received).padStart(6, "0")}`;
    const fileSha256 = await archive.put(
      new TextEncoder().encode(
        (
          await readFile(new URL("examples/flows/orders-to-csv/fixtures/po-0100.edi", repo), "utf8")
        ).replaceAll("IC000101", reference),
      ),
    );
    await owner.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1) ON CONFLICT DO NOTHING",
      [fileSha256],
    );
    const id = (
      await one(
        `INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256)
          VALUES ($1, 'inbound', $2, $3, decode($4, 'hex')) RETURNING id`,
        [ids[environment], partner, flow, fileSha256],
      )
    )["id"] as string;
    await owner.query("SELECT pgmq.send('messages', $1::jsonb)", [
      JSON.stringify({
        type: "message.parse",
        version: 1,
        messageId: id,
        environment,
        enqueuedAt: new Date().toISOString(),
        payload: { fileSha256 },
      }),
    ]);
    return id;
  };

  const message = (id: string) =>
    one("SELECT state, error FROM api.messages WHERE id = $1", [id]) as Promise<{
      state: string;
      error: { code: string; message: string } | null;
    }>;
  const until = async (id: string, states: readonly string[]) => {
    for (let i = 0; i < 100 && !states.includes((await message(id)).state); i++)
      await new Promise((r) => setTimeout(r, 100));
    return message(id);
  };
  const mappedWith = async (id: string) =>
    (
      await one(
        "SELECT mapping_version_ids::text[] AS ids FROM api.transitions WHERE message_id = $1 AND to_state = 'mapped'",
        [id],
      )
    )?.["ids"];

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 3 });
    // Roles belong to the server, not to the database of the test: one run may have left it.
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'libredi_test_worker') THEN
        CREATE ROLE libredi_test_worker LOGIN PASSWORD 'test-only-password' IN ROLE libredi_worker;
      END IF;
    END $$`);
    scratch = await mkdtemp(join(tmpdir(), "libredi-worker-"));
    await mkdir(join(scratch, "alerts"));
    await writeFile(
      join(scratch, "alerts", "alerts.json"),
      JSON.stringify({
        consoleUrl: "https://edi.example.org",
        environments: {
          test: {
            stuckAfterMinutes: 60,
            channels: [{ type: "email", to: ["edi-team@example.org"], endpoint: "alerts-mail" }],
          },
          // From before the rule on the console's address (#634): used all the same.
          production: { consoleUrl: "http://edi.example.org", channels: [] },
        },
      }),
    );
    await mkdir(join(scratch, "registries"));
    for (const [i, registry] of corpusRegistries.entries()) {
      await writeFile(join(scratch, "registries", `${i}.json`), JSON.stringify(registry));
    }
    // The configuration, as the api records it: an environment of each kind, the partner and the
    // ERP's endpoint in each, the mapping and its first version, promoted, and the test flow.
    for (const [key, production] of [
      ["test", false],
      ["production", true],
    ] as const) {
      ids[key] = String(
        (
          await one(
            "INSERT INTO api.environments (key, name, is_production) VALUES ($1, $1, $2) RETURNING id",
            [key, production],
          )
        )["id"],
      );
      ids[`${key} partner`] = String(
        (
          await one(
            "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
            [ids[key]],
          )
        )["id"],
      );
      // The sender the fixture's interchanges name: the partner's GLN (#485).
      await owner.query(
        "INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value) VALUES ($1, $2, 'gln', '14', '9520000000011')",
        [ids[key], ids[`${key} partner`]],
      );
      ids[`${key} endpoint`] = String(
        (
          await one(
            "INSERT INTO api.endpoints (environment_id, name, kind) VALUES ($1, 'erp-orders', 'local-folder') RETURNING id",
            [ids[key]],
          )
        )["id"],
      );
    }
    ids["mapping"] = String(
      (await one("INSERT INTO api.mappings (name) VALUES ('Distributor orders') RETURNING id"))[
        "id"
      ],
    );
    ids["v1"] = await newVersion(1);
    await owner.query(
      "UPDATE api.mapping_versions SET status = 'promoted', promoted_at = now() WHERE id = $1",
      [ids["v1"]],
    );
    ids["test flow"] = await newFlow(
      ids["test"] as string,
      ids["test partner"] as string,
      ids["test endpoint"] as string,
    );
    await owner.query(
      "INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id) VALUES ($1, 1, $2)",
      [ids["test flow"], ids["v1"]],
    );

    const url = new URL(database.url);
    url.username = "libredi_test_worker";
    url.password = "test-only-password";
    replica = (log) =>
      startWorker(
        readConfig({
          LIBREDI_DATABASE_URL: url.toString(),
          LIBREDI_ARCHIVE_DIR: join(scratch, "archive"),
          LIBREDI_REGISTRIES_DIR: join(scratch, "registries"),
          LIBREDI_ALERTS_FILE: join(scratch, "alerts", "alerts.json"),
          LIBREDI_WORKER_SCHEDULER_SECONDS: "1",
          // A variable of earlier versions, which the worker says it no longer reads.
          LIBREDI_FLOW_FOLDERS: "1=orders-to-csv",
        }),
        log,
      );
    worker = await replica((entry) => logs.push(entry));
  }, 30_000);
  afterAll(async () => {
    worker?.stop();
    await worker?.closed();
    await owner?.end();
    await database?.drop();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  it("holds the connections it says, a shared pool for its heartbeats and scheduler (#557)", async () => {
    // Defaults: 4 consumers of the pipeline, the events, the schedules and the retention, a pool
    // of 2, and the three LISTEN connections: 12, against 18 with a heartbeat connection each.
    expect(connectionsOf({ concurrency: 4, notify: true })).toBe(12);
    expect(connectionsOf({ concurrency: 4, notify: false })).toBe(10);
    expect(logs).toContainEqual(
      expect.objectContaining({ level: "info", msg: "PostgreSQL connections", replica: 12 }),
    );
    const held = async () =>
      Number(
        (
          await owner.query<{ held: string }>(
            "SELECT count(*) AS held FROM pg_stat_activity WHERE usename = 'libredi_test_worker'",
          )
        ).rows[0]?.held,
      );
    // Each consumer, listener and the scheduler connect at start: wait until they all have.
    // All of them, idle or not, and no more: the next replica counts what this one may take. The
    // connection that counted them ends once they are open.
    await vi.waitFor(async () => expect(await held()).toBe(12), 10_000);
  });

  it("takes an ORDERS from its intake to delivered, through the flow the api stores", async () => {
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        msg: expect.stringContaining("LIBREDI_FLOW_FOLDERS is no longer read"),
      }),
    );
    const id = await receive("test", ids["test flow"] as string);
    const deliveries = async () =>
      (
        await owner.query<{ msg_id: string; message: { payload: Record<string, string> } }>(
          "SELECT msg_id, message FROM pgmq.q_connectors_deliver WHERE message ->> 'messageId' = $1",
          [id],
        )
      ).rows;
    for (let i = 0; i < 100 && (await deliveries()).length === 0; i++)
      await new Promise((r) => setTimeout(r, 100));
    const [delivery] = await deliveries();
    expect(delivery?.message.payload).toMatchObject({
      endpoint: "erp-orders",
      fileName: `orders-${id}.csv`,
    });
    const archive = await folderArchive(join(scratch, "archive"));
    const csv = await archive.get(delivery?.message.payload["archiveSha256"] as string);
    expect(Buffer.from(csv)).toEqual(
      await readFile(new URL("examples/flows/orders-to-csv/fixtures/po-0100.orders.csv", repo)),
    );
    expect((await message(id)).state).toBe("mapped");
    // The history and the output name the version that mapped it.
    expect(await mappedWith(id)).toEqual([ids["v1"]]);
    expect(
      (
        await one(
          "SELECT mapping_version_ids::text[] AS ids FROM api.outputs WHERE message_id = $1",
          [id],
        )
      )["ids"],
    ).toEqual([ids["v1"]]);

    // The connectors say it is delivered.
    await owner.query("SELECT pgmq.send('worker_events', $1::jsonb)", [
      JSON.stringify({
        type: "transport.result",
        version: 1,
        messageId: id,
        environment: "test",
        enqueuedAt: new Date().toISOString(),
        payload: {
          deliveryId: String(delivery?.msg_id),
          archiveSha256: delivery?.message.payload["archiveSha256"],
          outcome: "delivered",
          at: new Date().toISOString(),
          attempt: 1,
        },
      }),
    ]);
    expect((await until(id, ["delivered"])).state).toBe("delivered");
    const history = (
      await owner.query(
        "SELECT from_state, to_state, login_role FROM api.transitions WHERE message_id = $1 ORDER BY id",
        [id],
      )
    ).rows;
    expect(history.map((row) => `${row.from_state}>${row.to_state}`)).toEqual([
      "received>parsed",
      "parsed>validated",
      "validated>mapped",
      "mapped>delivered",
    ]);
    expect(new Set(history.map((row) => row.login_role))).toEqual(new Set(["libredi_test_worker"]));
  }, 30_000);

  it("runs the flow that reads the message, when the partner's endpoint has one of another type (#679)", async () => {
    // The flow of invoices is the first of the endpoint: the intake, which reads no file, gives it
    // to every file.
    const invoices = String(
      (
        await one(
          `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type,
              message_version, destination_endpoint_id, settings)
            SELECT environment_id, partner_id, 'Invoices', 'inbound', 'INVOIC', 'D.96A',
              destination_endpoint_id, settings
            FROM api.flows WHERE id = $1 RETURNING id`,
          [ids["test flow"]],
        )
      )["id"],
    );
    try {
      const id = await receive("test", invoices);
      expect(await until(id, ["mapped", "delivered", "failed"])).toMatchObject({ error: null });
      expect(await mappedWith(id)).toEqual([ids["v1"]]);
      const kept = await one("SELECT flow_id::text AS flow FROM api.messages WHERE id = $1", [id]);
      expect(kept["flow"]).toBe(ids["test flow"]);
      // Its history names that flow from the first move on.
      expect(
        await one(
          "SELECT array_agg(DISTINCT flow_id::text) AS flows FROM api.transitions WHERE message_id = $1",
          [id],
        ),
      ).toEqual({ flows: [ids["test flow"]] });
    } finally {
      await owner.query("UPDATE api.flows SET enabled = false WHERE id = $1", [invoices]);
    }
  });

  it("records a delivery whose result could not be written for a night", async () => {
    const id = await receive("test", ids["test flow"] as string);
    const delivery = async () =>
      (
        await owner.query<{ msg_id: string; message: { payload: Record<string, string> } }>(
          "SELECT msg_id, message FROM pgmq.q_connectors_deliver WHERE message ->> 'messageId' = $1",
          [id],
        )
      ).rows[0];
    for (let i = 0; i < 100 && (await delivery()) === undefined; i++)
      await new Promise((r) => setTimeout(r, 100));
    const sent = await delivery();
    // A disk that was full refused it 150 times: the next is not one too many. Sent and counted in
    // one transaction, so that the worker is told of it once it is as it must be.
    const client = await owner.connect();
    await client.query("BEGIN");
    await client.query("SELECT pgmq.send('worker_events', $1::jsonb)", [
      JSON.stringify({
        type: "transport.result",
        version: 1,
        messageId: id,
        environment: "test",
        enqueuedAt: new Date().toISOString(),
        payload: {
          deliveryId: String(sent?.msg_id),
          archiveSha256: sent?.message.payload["archiveSha256"],
          outcome: "delivered",
          at: new Date().toISOString(),
          attempt: 1,
        },
      }),
    ]);
    await client.query(
      "UPDATE pgmq.q_worker_events SET read_ct = 150 WHERE message ->> 'messageId' = $1",
      [id],
    );
    await client.query("COMMIT");
    client.release();
    expect((await until(id, ["delivered"])).state).toBe("delivered");
    expect((await owner.query("SELECT FROM pgmq.q_worker_events_dlq")).rowCount).toBe(0);
  }, 30_000);

  it("alerts a message left received for two hours, through the scheduler and the sweep (#420)", async () => {
    const stuck = (
      await one(
        "INSERT INTO api.messages (environment_id, direction, partner_id, received_at) VALUES ($1, 'inbound', $2, now() - interval '2 hours') RETURNING id",
        [ids["test"], ids["test partner"]],
      )
    )["id"] as string;
    // The sweep of `test` ran when the worker started; this is the next minute.
    await owner.query("UPDATE worker.schedules SET next_run_at = now() WHERE name = 'alerts-test'");
    const alerts = async () =>
      (
        await owner.query<{ message: { payload: Record<string, string> } }>(
          "SELECT message FROM pgmq.q_connectors_deliver WHERE message -> 'payload' ->> 'endpoint' = 'alerts-mail'",
        )
      ).rows;
    for (let i = 0; i < 100 && (await alerts()).length === 0; i++)
      await new Promise((r) => setTimeout(r, 100));
    const [alert] = await alerts();
    // The file is named for partners' file systems, a colon read as a dash (#472); the mail
    // keeps the real subject, which the job carries.
    expect(alert?.message.payload["fileName"]).toMatch(
      /^\[Libredi\] Test - message .* received since .*\.txt$/,
    );
    expect(alert?.message.payload["subject"]).toMatch(
      /^\[Libredi\] Test: message .* received since/,
    );
    const archive = await folderArchive(join(scratch, "archive"));
    const text = new TextDecoder().decode(
      await archive.get(alert?.message.payload["archiveSha256"] as string),
    );
    expect(text).toContain(stuck);
    expect(logs).toContainEqual(expect.objectContaining({ msg: "alert settings loaded" }));
    expect(logs.filter((entry) => String(entry["msg"]).startsWith("alert settings of"))).toEqual([
      expect.objectContaining({
        level: "warn",
        msg: expect.stringMatching(/^alert settings of production: consoleUrl must use https/),
      }),
    ]);
  }, 30_000);

  it("runs a new version of the flow at the next message, without a restart", async () => {
    // The worker keeps the flow it read; the change notifies it (migration 0020).
    ids["v2"] = await newVersion(2);
    await owner.query("UPDATE api.flow_mappings SET mapping_version_id = $1 WHERE flow_id = $2", [
      ids["v2"],
      ids["test flow"],
    ]);
    const id = await receive("test", ids["test flow"] as string);
    expect((await until(id, ["mapped", "failed"])).state).toBe("mapped");
    expect(await mappedWith(id)).toEqual([ids["v2"]]);
  }, 30_000);

  it("runs each environment's flow of the same message with its own versions, production promoted ones only", async () => {
    // The same flow key in both environments: test chains the draft v2 (the test above),
    // production the promoted v1.
    const flow = await newFlow(
      ids["production"] as string,
      ids["production partner"] as string,
      ids["production endpoint"] as string,
    );
    await owner.query(
      "INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id) VALUES ($1, 1, $2)",
      [flow, ids["v1"]],
    );
    const inProduction = await receive("production", flow);
    const inTest = await receive("test", ids["test flow"] as string);
    expect((await until(inProduction, ["mapped", "failed"])).state).toBe("mapped");
    expect((await until(inTest, ["mapped", "failed"])).state).toBe("mapped");
    expect(await mappedWith(inProduction)).toEqual([ids["v1"]]);
    expect(await mappedWith(inTest)).toEqual([ids["v2"]]);

    // A draft in production's chain: refused, until it is promoted.
    await owner.query("UPDATE api.flow_mappings SET mapping_version_id = $1 WHERE flow_id = $2", [
      ids["v2"],
      flow,
    ]);
    const refused = await receive("production", flow);
    expect(await until(refused, ["mapped", "failed"])).toEqual({
      state: "failed",
      error: {
        code: "FLOW_NOT_CONFIGURED",
        message: `Flow ${flow}: mapping "Distributor orders" version 2 is a draft, and production runs promoted versions only: promote the flow.`,
      },
    });
    await owner.query(
      "UPDATE api.mapping_versions SET status = 'promoted', promoted_at = now() WHERE id = $1",
      [ids["v2"]],
    );
    const promoted = await receive("production", flow);
    expect((await until(promoted, ["mapped", "failed"])).state).toBe("mapped");
    expect(await mappedWith(promoted)).toEqual([ids["v2"]]);

    // A retired version left in production's chain runs no more.
    await owner.query("UPDATE api.mapping_versions SET status = 'retired' WHERE id = $1", [
      ids["v1"],
    ]);
    await owner.query("UPDATE api.flow_mappings SET mapping_version_id = $1 WHERE flow_id = $2", [
      ids["v1"],
      flow,
    ]);
    const retired = await receive("production", flow);
    expect((await until(retired, ["mapped", "failed"])).error?.message).toContain(
      'mapping "Distributor orders" version 1 is retired',
    );
  }, 30_000);

  it("refuses a file whose sender two partners could own, and takes it once one only can", async () => {
    // Another partner of test, with the value of the test partner's GLN and no qualifier (which
    // takes any): written by SQL, as before the api refused such a pair (#485).
    const other = String(
      (
        await one(
          "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Another Retail') RETURNING id",
          [ids["test"]],
        )
      )["id"],
    );
    const unqualified = String(
      (
        await one(
          "INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value) VALUES ($1, $2, 'other', '', '9520000000011') RETURNING id",
          [ids["test"], other],
        )
      )["id"],
    );
    try {
      // Through the test partner's endpoint, and through the other's: either could own the sender.
      const mine = await receive("test", ids["test flow"] as string);
      const theirs = await receive("test", ids["test flow"] as string, other);
      for (const id of [mine, theirs]) {
        const { state, error } = await until(id, ["failed", "mapped", "delivered"]);
        expect([state, error?.code], id).toEqual(["failed", "SENDER_AMBIGUOUS"]);
        // Neither partner is named: the reason is for the operator, who has both.
        expect(JSON.stringify(error)).not.toMatch(/Retail|9520000000011/);
      }
      expect(
        (
          await owner.query(
            "SELECT action, details ->> 'code' AS code FROM api.audit_log WHERE entity_id = $1",
            [mine],
          )
        ).rows,
      ).toEqual([{ action: "message.sender-refused", code: "SENDER_AMBIGUOUS" }]);
      // One partner only can own it again: its file goes through, with a qualifier or without.
      await owner.query("DELETE FROM api.partner_identifiers WHERE id = $1", [unqualified]);
      expect(
        (await until(await receive("test", ids["test flow"] as string), ["mapped", "delivered"]))
          .state,
      ).not.toBe("failed");
      await owner.query("UPDATE api.partner_identifiers SET qualifier = '' WHERE partner_id = $1", [
        ids["test partner"],
      ]);
      const alone = await receive("test", ids["test flow"] as string);
      expect((await until(alone, ["mapped", "delivered", "failed"])).state).not.toBe("failed");
    } finally {
      // The later tests find the test partner as it was, whatever failed above.
      await owner.query("DELETE FROM api.partner_identifiers WHERE id = $1", [unqualified]);
      await owner.query(
        "UPDATE api.partner_identifiers SET qualifier = '14' WHERE partner_id = $1",
        [ids["test partner"]],
      );
    }
  }, 30_000);

  it("shares the messages between two replicas, each once, and both run a new version at once", async () => {
    const flow = ids["test flow"] as string;
    const others: Record<string, unknown>[] = [];
    const other = await replica((entry) => others.push(entry));
    try {
      const batch = async (version: string) => {
        const messages = await Promise.all(Array.from({ length: 30 }, () => receive("test", flow)));
        for (const id of messages) {
          expect((await until(id, ["mapped", "failed"])).state).toBe("mapped");
          expect(await mappedWith(id)).toEqual([version]);
        }
        // One delivery of each, whichever replica made it.
        const { rows } = await owner.query<{ id: string; deliveries: string }>(
          "SELECT message ->> 'messageId' AS id, count(*) AS deliveries FROM pgmq.q_connectors_deliver WHERE message ->> 'messageId' = ANY ($1) GROUP BY 1",
          [messages],
        );
        expect(rows).toHaveLength(messages.length);
        expect(rows.filter((row) => row.deliveries !== "1")).toEqual([]);
        return messages;
      };
      // The jobs of the pipeline each replica did since it was last asked.
      const counted = new Map<unknown, number>();
      const done = (entries: readonly Record<string, unknown>[]) => {
        const all = entries.filter(
          (entry) => entry["result"] === "done" && entry["queue"] === "messages",
        ).length;
        const since = all - (counted.get(entries) ?? 0);
        counted.set(entries, all);
        return since;
      };
      done(logs);
      /** Batches until both replicas did some of them: one may take the whole of a small one. */
      const shared = async (version: string) => {
        const total = [0, 0];
        for (let n = 1; n <= 10 && total.includes(0); n++) {
          await batch(version);
          const [mine, theirs] = [done(logs), done(others)];
          expect(mine + theirs).toBe(30);
          total[0] = (total[0] as number) + mine;
          total[1] = (total[1] as number) + theirs;
        }
        expect(total).not.toContain(0);
      };
      await shared(ids["v2"] as string);

      // Both keep the flow they read: a change of its versions notifies both (migration 0020),
      // well before the minute after which they would read it again, and none goes on with the
      // version before.
      const heard = (entries: readonly Record<string, unknown>[]) =>
        entries.filter((entry) => String(entry["msg"]).startsWith("configuration changed")).length;
      // The new version is a change of its own, which notifies too: heard before the one awaited.
      const [idle, idler] = [heard(logs), heard(others)];
      ids["v3"] = await newVersion(3);
      await vi.waitFor(() => {
        expect(heard(logs)).toBeGreaterThan(idle);
        expect(heard(others)).toBeGreaterThan(idler);
      }, 10_000);
      const [first, second] = [heard(logs), heard(others)];
      await owner.query("UPDATE api.flow_mappings SET mapping_version_id = $1 WHERE flow_id = $2", [
        ids["v3"],
        flow,
      ]);
      await vi.waitFor(
        () => {
          expect(heard(logs)).toBeGreaterThan(first);
          expect(heard(others)).toBeGreaterThan(second);
        },
        { timeout: 10_000, interval: 20 },
      );
      await shared(ids["v3"] as string);
    } finally {
      other.stop();
      await other.closed();
    }
  }, 60_000);

  it("stops cleanly: the consumers finish and close their connections", async () => {
    worker?.stop();
    await worker?.closed();
    worker = undefined;
    expect(logs.filter((entry) => entry["level"] === "error")).toEqual([]);
  }, 30_000);

  it("fails the message of a job it gives up, in the transaction of the letter, and logs it (#439)", async () => {
    // A message of the test environment, a replay of one already received (its file is archived
    // and its content is not a second original), and a job about it that is not valid: the worker
    // gives it up at once, without reading the flow.
    const [original] = (
      await owner.query<{
        id: string;
        environment_id: number;
        partner_id: string;
        flow_id: string;
      }>(
        "SELECT id, environment_id, partner_id, flow_id FROM api.messages WHERE environment_id = (SELECT id FROM api.environments WHERE key = 'test') AND replay_of IS NULL AND duplicate_of IS NULL ORDER BY received_at LIMIT 1",
      )
    ).rows;
    if (original === undefined) throw new Error("the tests above leave a message of test");
    const id = String(
      (
        await owner.query(
          "INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256, file_name, replay_of) SELECT environment_id, direction, partner_id, flow_id, file_sha256, 'stopped.edi', id FROM api.messages WHERE id = $1 RETURNING id",
          [original.id],
        )
      ).rows[0].id,
    );
    await owner.query("SELECT pgmq.send('messages', $1::jsonb)", [
      JSON.stringify({
        type: "message.parse",
        version: 1,
        messageId: id,
        environment: "test",
        enqueuedAt: new Date().toISOString(),
        payload: {},
      }),
    ]);
    const url = new URL(database.url);
    url.username = "libredi_test_worker";
    url.password = "test-only-password";
    logs.length = 0;
    worker = await startWorker(
      readConfig({
        LIBREDI_DATABASE_URL: url.toString(),
        LIBREDI_ARCHIVE_DIR: join(scratch, "archive"),
        LIBREDI_REGISTRIES_DIR: join(scratch, "registries"),
        LIBREDI_ALERTS_FILE: join(scratch, "alerts", "alerts.json"),
      }),
      (entry) => logs.push(entry),
    );
    const failed = await until(id, ["failed"]);
    expect(failed.error).toMatchObject({ code: "PROCESSING_STOPPED" });
    expect(failed.error?.message).toContain("while reading the file after 1 attempt(s)");
    const letters = await owner.query(
      "SELECT message FROM pgmq.q_messages_dlq WHERE message->'message'->>'messageId' = $1",
      [id],
    );
    expect(letters.rows).toHaveLength(1);
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "error",
        msg: "message processing stopped",
        messageId: id,
        jobType: "message.parse",
        attempts: 1,
      }),
    );
    worker.stop();
    await worker.closed();
    worker = undefined;
  }, 30_000);

  describe("told to stop in the middle of its work", () => {
    const environment = () => {
      const url = new URL(database.url);
      url.username = "libredi_test_worker";
      url.password = "test-only-password";
      return {
        LIBREDI_DATABASE_URL: url.toString(),
        LIBREDI_ARCHIVE_DIR: join(scratch, "archive"),
        LIBREDI_REGISTRIES_DIR: join(scratch, "registries"),
        LIBREDI_ALERTS_FILE: join(scratch, "alerts", "alerts.json"),
      };
    };
    const jobs = async (id: string) =>
      (
        await owner.query(
          `SELECT message->>'type' AS type, read_ct, vt <= clock_timestamp() AS ready
            FROM pgmq.q_messages WHERE message->>'messageId' = $1`,
          [id],
        )
      ).rows;
    const deliveries = async (messages: readonly string[]) =>
      (
        await owner.query(
          `SELECT message->>'messageId' AS id, count(*)::int AS n
            FROM pgmq.q_connectors_deliver WHERE message->>'messageId' = ANY($1) GROUP BY 1`,
          [messages],
        )
      ).rows as { id: string; n: number }[];

    it("hands the job it cannot finish back at once, as if it had not been read", async () => {
      // A translator that takes the message and never answers.
      let asked = () => {};
      const working = new Promise<void>((resolve) => {
        asked = resolve;
      });
      const translator = createServer((request) => {
        request.resume();
        if (request.method === "POST") asked();
      });
      await new Promise<void>((resolve) => translator.listen(0, "127.0.0.1", resolve));
      const { port } = translator.address() as AddressInfo;
      try {
        const id = await receive("test", ids["test flow"] as string);
        logs.length = 0;
        worker = await startWorker(
          readConfig({ ...environment(), LIBREDI_TRANSLATOR_URL: `http://127.0.0.1:${port}` }),
          (entry) => logs.push(entry),
        );
        await working;
        const began = performance.now();
        worker.stop(300);
        await worker.closed();
        worker = undefined;
        // The translator has 30 s to answer, and the lease of the job lasts a minute.
        expect(performance.now() - began).toBeLessThan(10_000);
        expect(logs).toContainEqual(
          expect.objectContaining({ msg: "the jobs in hand take too long: handed back" }),
        );
        const left = await jobs(id);
        expect(left).toHaveLength(1);
        expect(left[0]).toMatchObject({ read_ct: 0, ready: true });
        expect((await message(id)).error).toBeNull();

        worker = await startWorker(readConfig(environment()), (entry) => logs.push(entry));
        expect((await until(id, ["mapped"])).state).toBe("mapped");
        expect(await deliveries([id])).toEqual([{ id, n: 1 }]);
        worker.stop();
        await worker.closed();
        worker = undefined;
      } finally {
        translator.closeAllConnections();
        await new Promise<void>((resolve) => translator.close(() => resolve()));
      }
    }, 60_000);

    it("loses nothing and does nothing twice, as its container runs it", async () => {
      const messages: string[] = [];
      for (let n = 0; n < 12; n++) {
        messages.push(await receive("test", ids["test flow"] as string));
      }
      const main = fileURLToPath(new URL("../main.ts", import.meta.url));
      const mapped = async () => {
        const { rows } = await owner.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM api.messages WHERE id = ANY($1) AND state = 'mapped'",
          [messages],
        );
        return rows[0]?.n ?? 0;
      };
      for (const last of [false, false, true]) {
        const service = runServiceProcess(main, {
          ...environment(),
          PORT: String(await freePort()),
          LIBREDI_WORKER_CONCURRENCY: "2",
          // A job that is done is said at this level only.
          LOG_LEVEL: "debug",
        });
        try {
          const before = await mapped();
          if (last) await expect.poll(mapped, { timeout: 30_000 }).toBe(messages.length);
          // Told to stop as soon as it has done something, with the next jobs in hand.
          else await service.says('"result":"done"');
          service.child.kill("SIGTERM");
          expect(await service.exit).toEqual({ code: 0, signal: null });
          expect(await mapped()).toBeGreaterThan(before);
        } finally {
          service.child.kill("SIGKILL");
        }
        // What it had read and not begun is there for the next one, now.
        const { rows } = await owner.query<{ held: number }>(
          "SELECT count(*)::int AS held FROM pgmq.q_messages WHERE message->>'messageId' = ANY($1) AND vt > clock_timestamp()",
          [messages],
        );
        expect(rows[0]?.held).toBe(0);
      }
      const sent = await deliveries(messages);
      expect(sent).toHaveLength(messages.length);
      expect(sent.every(({ n }) => n === 1)).toBe(true);
    }, 120_000);
  });
});

describe("the retry budget of the pipeline", () => {
  it("rides out an outage of about 50 minutes, with delays of at most 5 minutes", () => {
    expect(PIPELINE_RETRY).toEqual({ maxAttempts: 16, baseDelaySeconds: 5, maxDelaySeconds: 300 });
    let total = 0;
    for (let attempt = 1; attempt < (PIPELINE_RETRY.maxAttempts ?? 0); attempt++) {
      total += Math.min(300, 5 * 2 ** (attempt - 1));
    }
    expect(total / 60).toBeGreaterThan(48);
    expect(total / 60).toBeLessThan(55);
  });

  it("tries the result of a delivery for three days, as often", () => {
    const { maxAttempts = 0, baseDelaySeconds = 0, maxDelaySeconds = 0 } = RESULTS_RETRY;
    let total = 0;
    for (let attempt = 1; attempt < maxAttempts; attempt++) {
      total += Math.min(maxDelaySeconds, baseDelaySeconds * 2 ** (attempt - 1));
    }
    expect(maxDelaySeconds).toBe(300);
    expect(total / 86_400).toBeGreaterThan(3);
    expect(total / 86_400).toBeLessThan(3.1);
  });
});
