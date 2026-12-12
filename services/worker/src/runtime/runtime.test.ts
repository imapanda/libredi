import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { folderArchive } from "./archive.ts";
import { readConfig } from "./config.ts";
import { PIPELINE_RETRY, type RunningWorker, startWorker } from "./start.ts";

/*
 * The worker as it runs in production, on PostgreSQL: its login role is a member of
 * libredi_worker only, its queues and stores are those of packages/db, its archive a folder, its
 * flows the reference flow orders-to-csv. A message recorded as the api's intake does, and its
 * first job, end as a transport.deliver job for the connectors with the CSV the flow expects; the
 * connectors' result then moves it to delivered. A message left received for two hours is
 * alerted: the scheduler sends the sweep of its environment, which sends the alert (#420).
 */

const repo = new URL("../../../../", import.meta.url);

describe.skipIf(TEST_DATABASE_URL === "")("the worker on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let scratch: string;
  let worker: RunningWorker | undefined;
  const logs: Record<string, unknown>[] = [];

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 3 });
    await owner.query(
      "CREATE ROLE libredi_test_worker LOGIN PASSWORD 'test-only-password' IN ROLE libredi_worker",
    );
    scratch = await mkdtemp(join(tmpdir(), "libredi-worker-"));
    await mkdir(join(scratch, "flows"));
    await cp(
      new URL("examples/flows/orders-to-csv/", repo),
      join(scratch, "flows", "orders-to-csv"),
      { recursive: true },
    );
    await writeFile(
      join(scratch, "flows", "orders-to-csv", "deliver.yaml"),
      "endpoint: erp-orders\n",
    );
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
        },
      }),
    );
    await mkdir(join(scratch, "registries"));
    for (const [i, registry] of corpusRegistries.entries()) {
      await writeFile(join(scratch, "registries", `${i}.json`), JSON.stringify(registry));
    }
  }, 30_000);
  afterAll(async () => {
    worker?.stop();
    await worker?.closed();
    await owner?.end();
    await database?.drop();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  it("takes an ORDERS from its intake to delivered, through the queues and stores of the database", async () => {
    const environment = (
      await owner.query(
        "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id",
      )
    ).rows[0].id;
    const partner = (
      await owner.query(
        "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
        [environment],
      )
    ).rows[0].id;
    // The sender the fixture's interchange names: the partner's GLN.
    await owner.query(
      "INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value) VALUES ($1, $2, 'gln', '14', '9520000000011')",
      [environment, partner],
    );
    const flow = (
      await owner.query(
        "INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version) VALUES ($1, $2, 'orders', 'inbound', 'ORDERS', 'D.96A') RETURNING id",
        [environment, partner],
      )
    ).rows[0].id;

    // What the api's intake does: the file in the archive, the message, its first job.
    const archive = await folderArchive(join(scratch, "archive"));
    const fileSha256 = await archive.put(
      await readFile(new URL("examples/flows/orders-to-csv/fixtures/po-0100.edi", repo)),
    );
    await owner.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1)",
      [fileSha256],
    );
    const id = (
      await owner.query(
        "INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256) VALUES ($1, 'inbound', $2, $3, decode($4, 'hex')) RETURNING id",
        [environment, partner, flow, fileSha256],
      )
    ).rows[0].id as string;
    await owner.query("SELECT pgmq.send('messages', $1::jsonb)", [
      JSON.stringify({
        type: "message.parse",
        version: 1,
        messageId: id,
        environment: "test",
        enqueuedAt: new Date().toISOString(),
        payload: { fileSha256 },
      }),
    ]);

    const url = new URL(database.url);
    url.username = "libredi_test_worker";
    url.password = "test-only-password";
    worker = await startWorker(
      readConfig({
        LIBREDI_DATABASE_URL: url.toString(),
        LIBREDI_ARCHIVE_DIR: join(scratch, "archive"),
        LIBREDI_FLOWS_DIR: join(scratch, "flows"),
        LIBREDI_FLOW_FOLDERS: `${flow}=orders-to-csv`,
        LIBREDI_REGISTRIES_DIR: join(scratch, "registries"),
        LIBREDI_ALERTS_FILE: join(scratch, "alerts", "alerts.json"),
        LIBREDI_WORKER_SCHEDULER_SECONDS: "1",
      }),
      (entry) => logs.push(entry),
    );

    const deliveries = async () =>
      (
        await owner.query<{ msg_id: string; message: { payload: Record<string, string> } }>(
          "SELECT msg_id, message FROM pgmq.q_connectors_deliver",
        )
      ).rows;
    for (let i = 0; i < 100 && (await deliveries()).length === 0; i++)
      await new Promise((r) => setTimeout(r, 100));
    const [delivery] = await deliveries();
    expect(delivery?.message.payload).toMatchObject({
      endpoint: "erp-orders",
      fileName: `orders-${id}.csv`,
    });
    const csv = await archive.get(delivery?.message.payload["archiveSha256"] as string);
    expect(Buffer.from(csv)).toEqual(
      await readFile(new URL("examples/flows/orders-to-csv/fixtures/po-0100.orders.csv", repo)),
    );
    expect(
      (await owner.query("SELECT state FROM api.messages WHERE id = $1", [id])).rows[0].state,
    ).toBe("mapped");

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
    const state = async () =>
      (await owner.query("SELECT state FROM api.messages WHERE id = $1", [id])).rows[0].state;
    for (let i = 0; i < 100 && (await state()) !== "delivered"; i++)
      await new Promise((r) => setTimeout(r, 100));
    expect(await state()).toBe("delivered");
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

    // A message received two hours ago and still there: the sweep of `test` alerts it, once.
    const stuck = (
      await owner.query(
        "INSERT INTO api.messages (environment_id, direction, partner_id, received_at) VALUES ($1, 'inbound', $2, now() - interval '2 hours') RETURNING id",
        [environment, partner],
      )
    ).rows[0].id as string;
    // The sweep of `test` ran when the worker started; this is the next minute.
    await owner.query("UPDATE worker.schedules SET next_run_at = now() WHERE name = 'alerts-test'");
    const alerts = async () =>
      (await deliveries()).filter((job) => job.message.payload["endpoint"] === "alerts-mail");
    for (let i = 0; i < 100 && (await alerts()).length === 0; i++)
      await new Promise((r) => setTimeout(r, 100));
    const [alert] = await alerts();
    expect(alert?.message.payload["fileName"]).toMatch(
      /^\[Libredi\] Test: message .* received since/,
    );
    const text = new TextDecoder().decode(
      await archive.get(alert?.message.payload["archiveSha256"] as string),
    );
    expect(text).toContain(stuck);
    expect(logs).toContainEqual(expect.objectContaining({ msg: "alert settings loaded" }));

    // A clean stop: the consumers finish and close their connections.
    worker.stop();
    await worker.closed();
    worker = undefined;
    expect(logs.filter((entry) => entry["level"] === "error")).toEqual([]);
  }, 30_000);

  it("fails the message of a job it gives up, in the transaction of the letter, and logs it", async () => {
    // A message of a flow the worker does not know: a PermanentError, dead-lettered at once.
    const known = (await owner.query("SELECT id, environment_id, partner_id FROM api.flows"))
      .rows[0];
    const unlisted = (
      await owner.query(
        "INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version) VALUES ($1, $2, 'unlisted', 'inbound', 'ORDERS', 'D.97A') RETURNING id",
        [known.environment_id, known.partner_id],
      )
    ).rows[0].id;
    const archive = await folderArchive(join(scratch, "archive"));
    const fileSha256 = await archive.put(new TextEncoder().encode("UNA:+.? 'UNB+"));
    await owner.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1) ON CONFLICT DO NOTHING",
      [fileSha256],
    );
    const id = (
      await owner.query(
        "INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256) VALUES ($1, 'inbound', $2, $3, decode($4, 'hex')) RETURNING id",
        [known.environment_id, known.partner_id, unlisted, fileSha256],
      )
    ).rows[0].id as string;
    await owner.query("SELECT pgmq.send('messages', $1::jsonb)", [
      JSON.stringify({
        type: "message.parse",
        version: 1,
        messageId: id,
        environment: "test",
        enqueuedAt: new Date().toISOString(),
        payload: { fileSha256 },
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
        LIBREDI_FLOWS_DIR: join(scratch, "flows"),
        LIBREDI_FLOW_FOLDERS: `${known.id}=orders-to-csv`,
        LIBREDI_REGISTRIES_DIR: join(scratch, "registries"),
      }),
      (entry) => logs.push(entry),
    );
    const state = async () =>
      (await owner.query("SELECT state FROM api.messages WHERE id = $1", [id])).rows[0].state;
    for (let i = 0; i < 100 && (await state()) !== "failed"; i++)
      await new Promise((r) => setTimeout(r, 100));
    expect(await state()).toBe("failed");
    const error = (await owner.query("SELECT error FROM api.messages WHERE id = $1", [id])).rows[0]
      .error;
    expect(error).toMatchObject({ code: "PROCESSING_STOPPED" });
    expect(error.message).toContain("while reading the file after 1 attempt(s)");
    const letters = await owner.query(
      "SELECT message FROM pgmq.q_messages_dlq WHERE message->'message'->>'messageId' = $1",
      [id],
    );
    expect(letters.rows).toHaveLength(1);
    expect(logs).toContainEqual({
      level: "error",
      msg: "message processing stopped",
      messageId: id,
      jobType: "message.parse",
      attempts: 1,
      errorName: "PermanentError",
    });
    worker.stop();
    await worker.closed();
    worker = undefined;
  }, 30_000);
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
});
