import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { migrate, PgMessageStore, PgReferences } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat } from "@libredi/erp-formats";
import {
  createQueue,
  type Job,
  type Outcome,
  processJobs,
  type SqlClient,
  sendJob,
} from "@libredi/queue";
import { databaseWithPgmq } from "@libredi/queue/testing";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  type Archive,
  createEventHandler,
  createPipeline,
  DELIVER_QUEUE,
  EVENTS_QUEUE,
  eventJobs,
  type InboundFlow,
  LocalTranslator,
  MESSAGES_QUEUE,
  MemoryArchive,
  MemoryFlows,
  MemoryMessageStore,
  pipelineJobs,
} from "./index.ts";

/*
 * No message lost, none delivered twice, when something fails in the middle of the pipeline (#786):
 * branches of handlers.ts that could be broken with every other test green.
 */

const repo = new URL("../../../../", import.meta.url);
const read = (path: string) => readFile(new URL(path, repo));
const yaml = async (path: string) =>
  parse(new TextDecoder().decode(await read(path))) as Record<string, unknown>;

/** The reference flow orders-to-csv. */
const ordersFlow = async (id: string): Promise<InboundFlow> => ({
  direction: "inbound",
  id,
  message: { type: "ORDERS", version: "D", release: "96A", agency: "UN" },
  registries: corpusRegistries,
  mappings: [
    (await yaml(
      "examples/flows/orders-to-csv/orders.mapping.yaml",
    )) as unknown as InboundFlow["mappings"][number],
  ],
  format: loadCsvFormat(
    await yaml("examples/flows/orders-to-csv/orders.csv.yaml"),
  ) as InboundFlow["format"],
  outputName: "orders.csv",
  endpoint: "erp-orders",
});
const order = async () =>
  new Uint8Array(await read("examples/flows/orders-to-csv/fixtures/po-0100.edi"));
const parseJob = (messageId: string, fileSha256: string): Job => ({
  type: "message.parse",
  version: 1,
  messageId,
  environment: "test",
  enqueuedAt: new Date().toISOString(),
  payload: { fileSha256 },
});

describe("the pipeline, in memory", () => {
  let db: PGlite;
  let archive: MemoryArchive;
  let store: MemoryMessageStore;
  let flow: InboundFlow;

  beforeEach(async () => {
    db = await databaseWithPgmq();
    for (const queue of [MESSAGES_QUEUE, DELIVER_QUEUE, EVENTS_QUEUE]) await createQueue(db, queue);
    archive = new MemoryArchive();
    store = new MemoryMessageStore();
    flow = await ordersFlow("orders-to-csv");
  }, 20_000);
  afterEach(() => db.close());

  const receive = async (bytes: Uint8Array): Promise<string> => {
    const id = randomUUID();
    const fileSha256 = await archive.put(bytes);
    store.identifiers.set("1", [{ qualifier: "14", value: "9520000000011" }]);
    store.add({
      id,
      environment: "test",
      flowId: flow.id,
      state: "received",
      fileSha256,
      partner: "1",
    });
    await sendJob(db, pipelineJobs, MESSAGES_QUEUE, parseJob(id, fileSha256));
    return id;
  };
  /** Handles at most `jobs` jobs, one by one, each step a job of its own. */
  const work = async (jobs = 20, through: Archive = archive): Promise<Outcome["result"][]> => {
    const handler = createPipeline({
      store,
      archive: through,
      translator: new LocalTranslator(archive),
      flows: new MemoryFlows([flow]),
      chainSteps: false,
    });
    const results: Outcome["result"][] = [];
    while (results.length < jobs) {
      const [outcome] = await processJobs(db, pipelineJobs, MESSAGES_QUEUE, handler);
      if (outcome === undefined) break;
      results.push(outcome.result);
    }
    return results;
  };
  const deliveries = async () =>
    (await db.query<{ message: Job }>(`SELECT message FROM pgmq.q_${DELIVER_QUEUE}`)).rows.map(
      (row) => row.message,
    );

  it("takes the corrected file of a partner who first sent another message type", async () => {
    const text = new TextDecoder().decode(await order());
    const wrong = text.replaceAll("ORDERS:D:96A:UN", "ORDERS:D:01B:UN");
    expect(wrong).not.toBe(text);
    const refused = await receive(new TextEncoder().encode(wrong));
    await work();
    const [last] = store.transitions.get(refused)?.slice(-1) ?? [];
    expect(`${last?.to}: ${last?.error?.code}`).toBe("failed: UNEXPECTED_MESSAGE");
    // The same interchange reference: the file refused for its type must not have claimed it.
    const corrected = await receive(new TextEncoder().encode(text));
    await work();
    expect(store.messages.get(corrected)?.state).toBe("mapped");
    expect((await deliveries()).map((job) => job.messageId)).toEqual([corrected]);
  });

  it("sends nothing of a job whose file left the archive before it ended, and stores it at the next attempt", async () => {
    await receive(await order());
    expect(await work(2)).toEqual(["done", "done"]); // parsed, mapped
    // The retention sweep removes a file that no message refers to yet (packages/db, 0021).
    let sweeps = 1;
    const sweeping: Archive = {
      get: (sha256) => archive.get(sha256),
      has: (sha256) => archive.has(sha256),
      put: async (content) => {
        const sha256 = await archive.put(content);
        if (sweeps-- > 0) queueMicrotask(() => archive.objects.delete(sha256));
        return sha256;
      },
    };
    const before = structuredClone([...store.messages]);
    expect(await work(1, sweeping)).toEqual(["retry"]); // rendered, and its file gone
    expect(await deliveries()).toEqual([]);
    // The transaction of the job takes back what it recorded, which the store in memory does not.
    for (const [id, message] of before) store.messages.set(id, message);
    await db.query(`UPDATE pgmq.q_${MESSAGES_QUEUE} SET vt = clock_timestamp()`);
    expect(await work(20, sweeping)).toEqual(["done"]);
    const [delivery] = await deliveries();
    const csv = await archive.get(delivery?.payload["archiveSha256"] as string);
    expect(Buffer.from(csv)).toEqual(
      await read("examples/flows/orders-to-csv/fixtures/po-0100.orders.csv"),
    );
  });

  it("sends nothing for a message that another attempt moved first", async () => {
    const id = await receive(await order());
    store.record = async () => false; // what the database answers then
    expect(await work()).toEqual(["dead"]);
    expect(await deliveries()).toEqual([]);
    expect(store.messages.get(id)?.state).toBe("received"); // as the other attempt left it
  });

  it("leaves a message alone when a file that is not its output could not be delivered", async () => {
    const id = await receive(await order());
    await work();
    await sendJob(db, eventJobs, EVENTS_QUEUE, {
      type: "transport.result",
      version: 1,
      messageId: id,
      environment: "test",
      enqueuedAt: new Date().toISOString(),
      payload: {
        deliveryId: "17",
        attempt: 5,
        at: "2030-10-15T09:05:00Z",
        archiveSha256: "e".repeat(64), // its CONTRL, sent back to the partner
        outcome: "failed",
        error: { code: "UNREACHABLE", message: "The destination could not be reached." },
      },
    });
    const handler = createEventHandler({ store });
    expect((await processJobs(db, eventJobs, EVENTS_QUEUE, handler))[0]?.result).toBe("done");
    expect(store.messages.get(id)?.state).toBe("mapped");
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("the pipeline, on PostgreSQL", () => {
  let database: TestDatabase;
  let client: pg.Client;
  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    client = new pg.Client(database.url);
    await client.connect();
  }, 60_000);
  afterAll(async () => {
    await client?.end();
    await database?.drop();
  });
  const one = async (sql: string, values: unknown[] = []) =>
    (await client.query(sql, values)).rows[0] as Record<string, unknown>;

  /**
   * A step run in the transaction of the one before it records what it did, then fails: what it
   * recorded is undone, or its own job, later, would find it and think the step done, and the
   * message would stay `mapped` with no delivery and no error.
   */
  it("undoes what a failed step recorded, and delivers the file once its own job runs", async () => {
    const environment = (
      await one("INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id")
    )["id"];
    const partner = (
      await one(
        "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
        [environment],
      )
    )["id"] as string;
    await client.query(
      "INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value) VALUES ($1, $2, 'gln', '14', '9520000000011')",
      [environment, partner],
    );
    const flow = await ordersFlow(
      (
        await one(
          `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version)
            VALUES ($1, $2, 'Orders', 'inbound', 'ORDERS', 'D.96A') RETURNING id`,
          [environment, partner],
        )
      )["id"] as string,
    );
    const archive = new MemoryArchive();
    const fileSha256 = await archive.put(await order());
    await client.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1)",
      [fileSha256],
    );
    const id = (
      await one(
        `INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256)
          VALUES ($1, 'inbound', $2, $3, decode($4, 'hex')) RETURNING id`,
        [environment, partner, flow.id, fileSha256],
      )
    )["id"] as string;

    const store = new PgMessageStore();
    const recorded = store.setOutputs.bind(store);
    let failures = 1;
    store.setOutputs = async (...args) => {
      const answer = await recorded(...args);
      if (failures-- > 0) throw new Error("a failure after the outputs are recorded");
      return answer;
    };
    const queue = client as unknown as SqlClient;
    await sendJob(queue, pipelineJobs, MESSAGES_QUEUE, parseJob(id, fileSha256));
    const handler = createPipeline({
      store,
      archive,
      translator: new LocalTranslator(archive),
      flows: new MemoryFlows([flow]),
      references: new PgReferences(),
    });
    const results: string[] = [];
    for (let round = 0; round < 10; round++) {
      const outcomes = await processJobs(queue, pipelineJobs, MESSAGES_QUEUE, handler);
      if (outcomes.length === 0) break;
      results.push(...outcomes.map((outcome) => outcome.result));
    }
    expect(results).toEqual(["done", "done"]); // the three steps, then the last one on its own
    expect(failures).toBe(-1);
    expect(await one("SELECT state, error FROM api.messages WHERE id = $1", [id])).toEqual({
      state: "mapped",
      error: null,
    });
    const delivered = await client.query(
      `SELECT d.message -> 'payload' ->> 'archiveSha256' AS sent, encode(f.sha256, 'hex') AS output
        FROM pgmq.q_${DELIVER_QUEUE} d JOIN api.outputs o ON o.message_id::text = d.message ->> 'messageId'
        JOIN api.output_files f ON f.output_id = o.id`,
    );
    expect(delivered.rows).toHaveLength(1); // one output, one delivery, of the same file
    expect(delivered.rows[0].sent).toBe(delivered.rows[0].output);
  }, 60_000);
});
