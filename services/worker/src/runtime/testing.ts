import { readFile } from "node:fs/promises";
import { migrate, PgMessageStore, PgReferences } from "@libredi/db";
import { freshDatabase, type TestDatabase } from "@libredi/db/testing";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { type Outcome, type ProcessOptions, processJobs, type SqlClient } from "@libredi/queue";
import pg from "pg";
import { parse } from "yaml";
import { createEventHandler, createPipeline } from "../pipeline/handlers.ts";
import { EVENTS_QUEUE, eventJobs, MESSAGES_QUEUE, pipelineJobs } from "../pipeline/jobs.ts";
import { LocalTranslator, MemoryArchive } from "../pipeline/memory.ts";
import { createDeadLetterHandler } from "../pipeline/stopped.ts";
import { StoredFlows } from "./flows.ts";

/*
 * The pipeline on PostgreSQL, one job at a time and when a test says so, for the tests of what
 * happens between two jobs: the stores, flows and queues are those of production, as the worker's
 * role, and the test decides which queue goes first. `runtime.test.ts` runs the whole service.
 * Fictitious data only.
 */

const repo = new URL("../../../../", import.meta.url);
const read = (path: string) => readFile(new URL(path, repo));
const yaml = async (path: string) =>
  parse((await read(path)).toString("utf8")) as Record<string, unknown>;

/** The partner's GLN: the sender of what it sends, and the recipient of what it receives. */
export const PARTNER_GLN = "9520000000011";

export class PostgresPipeline {
  /** The owner of the schema, for what a test looks at. */
  readonly owner: pg.Pool;
  /** The worker's role: each consumer of a test takes a connection of it. */
  readonly worker: pg.Pool;
  readonly archive = new MemoryArchive();
  readonly store = new PgMessageStore();
  partner = "";
  /** ORDERS of the partner to the ERP, whose CONTRLs go to the endpoint `partner-in`. */
  orders = "";
  /** The ERP's despatches to the partner, as DESADVs that ask for a CONTRL. */
  despatches = "";
  #environment = "";
  #database: TestDatabase;
  #sent = 0;

  private constructor(database: TestDatabase) {
    this.#database = database;
    this.owner = new pg.Pool({ connectionString: database.url, max: 3 });
    this.worker = new pg.Pool({
      connectionString: database.url,
      max: 4,
      options: "-c role=libredi_worker",
    });
    // A test may end a connection on purpose.
    this.worker.on("error", () => undefined);
  }

  static async open(): Promise<PostgresPipeline> {
    const database = await freshDatabase();
    await migrate({ connection: database.url });
    const pipeline = new PostgresPipeline(database);
    await pipeline.#configure();
    return pipeline;
  }

  async close(): Promise<void> {
    await this.worker.end();
    await this.owner.end();
    await this.#database.drop();
  }

  async insert(table: string, row: Record<string, unknown>): Promise<string> {
    const names = Object.keys(row);
    const { rows } = await this.owner.query(
      `INSERT INTO api.${table} (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
      Object.values(row),
    );
    return String(rows[0]?.id);
  }

  async #configure(): Promise<void> {
    const environment = await this.insert("environments", { key: "test", name: "Test" });
    const of = { environment_id: environment };
    this.#environment = environment;
    this.partner = await this.insert("partners", { ...of, name: "Sample Retail" });
    await this.identify(PARTNER_GLN);
    const erp = await this.insert("endpoints", { ...of, name: "erp-in", kind: "local-folder" });
    const partnerIn = await this.insert("endpoints", {
      ...of,
      partner_id: this.partner,
      name: "partner-in",
      kind: "local-folder",
    });
    this.orders = await this.#flow("orders-to-csv", {
      direction: "inbound",
      message_type: "ORDERS",
      destination_endpoint_id: erp,
      acknowledgement: "contrl",
      settings: { acknowledgements: { endpoint: "partner-in" } },
    });
    this.despatches = await this.#flow("csv-to-desadv", {
      direction: "outbound",
      message_type: "DESADV",
      destination_endpoint_id: partnerIn,
      settings: {},
    });
  }

  /** A reference flow of examples/flows, as `libredi flow import` records it. */
  async #flow(
    name: string,
    columns: Record<string, unknown> & { settings: Record<string, unknown> },
  ): Promise<string> {
    const folder = `examples/flows/${name}/`;
    const file = await yaml(`${folder}flow.yaml`);
    const flow = await this.insert("flows", {
      environment_id: this.#environment,
      partner_id: this.partner,
      name,
      message_version: "D.96A",
      association_code: (file["message"] as Record<string, string>)?.["associationCode"] ?? "",
      ...columns,
      settings: JSON.stringify({
        format: await yaml(`${folder}${file["format"] as string}`),
        ...(file["envelope"] === undefined
          ? {}
          : { envelope: { ...(file["envelope"] as object), acknowledgementRequest: true } }),
        ...columns.settings,
      }),
    });
    for (const [i, path] of (file["mappings"] as string[]).entries()) {
      const document = JSON.stringify(await yaml(`${folder}${path}`));
      const mapping = await this.insert("mappings", { name: `${name} ${i + 1}` });
      const { rows } = await this.owner.query(
        `INSERT INTO api.mapping_versions (mapping_id, version, document, sha256)
          VALUES ($1, 1, $2::jsonb, sha256(convert_to($2::text, 'UTF8'))) RETURNING id`,
        [mapping, document],
      );
      await this.owner.query(
        "INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id) VALUES ($1, $2, $3)",
        [flow, i + 1, rows[0]?.id],
      );
    }
    return flow;
  }

  /** Gives the partner an identifier, with the qualifier of a GLN. */
  async identify(value: string): Promise<void> {
    await this.insert("partner_identifiers", {
      environment_id: this.#environment,
      partner_id: this.partner,
      scheme: "gln",
      qualifier: "14",
      value,
    });
  }

  /** An ORDERS of the partner that asks for a CONTRL, under a control reference of its own. */
  async order(reference = `IC${String(++this.#sent).padStart(6, "0")}`): Promise<Uint8Array> {
    const text = (await read("examples/flows/orders-to-csv/fixtures/po-0100.edi")).toString();
    return new TextEncoder().encode(
      text
        .replaceAll("IC000101", reference)
        .replace(/^(UNB\+[^']*)'/m, (_all, unb: string) => `${unb}++++1'`),
    );
  }

  /** A despatch file of the ERP. */
  async despatch(): Promise<Uint8Array> {
    this.#sent++;
    const text = (await read("examples/flows/csv-to-desadv/fixtures/des-0001.csv")).toString();
    return new TextEncoder().encode(text.replaceAll("DES-0001", `DES-${1000 + this.#sent}`));
  }

  /**
   * What the api's intake does: the file in the archive, the message, its first job. `from` is
   * another partner, or another environment (and its partner and flow), than those of the tests.
   */
  async receive(
    flow: string,
    bytes: Uint8Array,
    from: { environment?: string; partner?: string } = {},
  ): Promise<string> {
    const sha256 = await this.archive.put(bytes);
    await this.owner.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), $2) ON CONFLICT DO NOTHING",
      [sha256, bytes.length],
    );
    const { rows } = await this.owner.query(
      `INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256, file_name)
        VALUES ($1, $2, $3, $4, decode($5, 'hex'), 'received') RETURNING id`,
      [
        from.environment ?? this.#environment,
        flow === this.despatches ? "outbound" : "inbound",
        from.partner ?? this.partner,
        flow,
        sha256,
      ],
    );
    const id = String(rows[0]?.id);
    await this.#start(id, sha256);
    return id;
  }

  async #start(id: string, fileSha256: string): Promise<void> {
    await this.send(MESSAGES_QUEUE, "message.parse", id, { fileSha256 });
  }

  async send(
    queue: string,
    type: string,
    messageId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const job = { type, version: 1, messageId, environment: "test", payload };
    await this.owner.query("SELECT pgmq.send($1, $2::jsonb)", [
      queue,
      JSON.stringify({ ...job, enqueuedAt: new Date().toISOString() }),
    ]);
  }

  /**
   * A replay, as the api records it: a message of its own, with the versions of its flow.
   * `start: false` keeps its first job back.
   */
  async replay(id: string, options: { start?: boolean } = {}): Promise<string> {
    const { rows } = await this.owner.query(
      `SELECT api.replay_message(m.id, 'user', 'operator', (SELECT array_agg(fm.mapping_version_id
          ORDER BY fm.position) FROM api.flow_mappings fm WHERE fm.flow_id = m.flow_id), 'test') AS id,
        encode(m.file_sha256, 'hex') AS sha256
        FROM api.messages m WHERE m.id = $1`,
      [id],
    );
    if (options.start !== false) await this.#start(String(rows[0]?.id), rows[0]?.sha256);
    return String(rows[0]?.id);
  }

  /** The next jobs of the pipeline, on a connection: a worker that has just started. */
  #pipeline(options: ProcessOptions = {}): (client: SqlClient) => Promise<Outcome[]> {
    const handler = createPipeline({
      store: this.store,
      archive: this.archive,
      translator: new LocalTranslator(this.archive),
      flows: new StoredFlows(corpusRegistries, { maxAgeMs: 0 }),
      references: new PgReferences(),
    });
    return (client) =>
      processJobs(client, pipelineJobs, MESSAGES_QUEUE, handler, {
        onDeadLetter: createDeadLetterHandler({ store: this.store, log: () => undefined }),
        ...options,
      });
  }

  #results(): (client: SqlClient) => Promise<Outcome[]> {
    const handler = createEventHandler({ store: this.store });
    return (client) => processJobs(client, eventJobs, EVENTS_QUEUE, handler);
  }

  /** Runs the jobs of the pipeline until none is ready, on one connection. */
  async run(options: ProcessOptions = {}): Promise<Outcome[]> {
    return this.#drain(this.#pipeline(options));
  }

  /**
   * A worker whose process ends once it has run `statements` statements of the jobs of a queue: its
   * connection is cut there, and nothing it would do after is done, not even a rollback. Gives how
   * many it ran, fewer when the jobs ended before. Then the lease of the job it held has ended.
   */
  async crash(queue: "messages" | "events", statements: number): Promise<number> {
    const client = await this.worker.connect();
    client.on("error", () => undefined);
    const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
    let ran = 0;
    const dying: SqlClient = {
      query: async (text: string, values?: unknown[]) => {
        if (ran >= statements) throw new Error("the process has ended");
        ran++;
        return client.query(text, values) as never;
      },
    };
    const step = queue === "messages" ? this.#pipeline() : this.#results();
    try {
      while ((await step(dying)).length > 0);
    } catch (error) {
      if ((error as Error).message !== "the process has ended") throw error;
    }
    // Cut, not ended: PostgreSQL undoes what was not committed.
    client.release(true);
    await this.#gone(rows[0]?.pid);
    await this.leasesEnd();
    return ran;
  }

  async #gone(pid: number): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const { rowCount } = await this.owner.query("SELECT FROM pg_stat_activity WHERE pid = $1", [
        pid,
      ]);
      if (rowCount === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`the session ${pid} is still there`);
  }

  /**
   * The leases of the jobs read end now: another worker may read them. Not that of a job a worker
   * is removing at this moment: waiting for it would wait for a worker the test holds up.
   */
  async leasesEnd(): Promise<void> {
    for (const queue of ["q_messages", "q_worker_events"]) {
      await this.owner.query(
        `UPDATE pgmq.${queue} SET vt = now()
          WHERE msg_id IN (SELECT msg_id FROM pgmq.${queue} FOR UPDATE SKIP LOCKED)`,
      );
    }
  }

  /**
   * A worker held up before its statement number `statements` until `release`: a long pause of its
   * process, in which the lease of its job ends. `paused` resolves once it waits there, or once it
   * has ended without getting there; `done` gives what became of its jobs.
   */
  stall(
    queue: "messages" | "events",
    statements: number,
  ): { paused: Promise<void>; release: () => void; done: Promise<Outcome[]> } {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = () => {};
    const paused = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const step = queue === "messages" ? this.#pipeline() : this.#results();
    let ran = 0;
    const done = this.#drain((client) =>
      step({
        query: async (text: string, values?: unknown[]) => {
          if (ran++ === statements) {
            reached();
            await held;
          }
          return client.query(text, values) as never;
        },
      }),
    );
    done.then(reached, reached);
    return { paused, release, done };
  }

  /** What the partners' CONTRLs said of a message, or the CONTRLs sent for it: its record. */
  async acknowledgements(messageId: string): Promise<Record<string, unknown>[]> {
    const { rows } = await this.owner.query(
      `SELECT role, position, interchange_reference AS interchange, outcome, control_reference AS reference,
          delivered_at IS NOT NULL AS delivered, error ->> 'code' AS code, contrl_message_id AS contrl,
          applied, encode(sha256, 'hex') AS sha256
        FROM api.acknowledgements WHERE message_id = $1 ORDER BY id`,
      [messageId],
    );
    return rows;
  }

  /** What the connectors say of the delivery of each file of a message, applied by the worker. */
  async result(
    messageId: string,
    outcome: "delivered" | "failed",
    options: { apply?: boolean } = {},
  ): Promise<void> {
    for (const delivery of await this.deliveries(messageId)) {
      await this.send(EVENTS_QUEUE, "transport.result", messageId, {
        deliveryId: delivery.id,
        archiveSha256: delivery.archiveSha256,
        outcome,
        at: new Date().toISOString(),
        attempt: 1,
        ...(outcome === "failed"
          ? { error: { code: "UNREACHABLE", message: "The server did not answer in time." } }
          : {}),
      });
    }
    if (options.apply !== false) await this.events();
  }

  /** Applies the results the connectors sent. */
  events(): Promise<Outcome[]> {
    return this.#drain(this.#results());
  }

  async #drain(step: (client: SqlClient) => Promise<Outcome[]>): Promise<Outcome[]> {
    const client = await this.worker.connect();
    const outcomes: Outcome[] = [];
    try {
      for (;;) {
        const batch = await step(client as unknown as SqlClient);
        if (batch.length === 0) return outcomes;
        outcomes.push(...batch);
      }
    } finally {
      client.release();
    }
  }

  /** The files of a message handed to the connectors, in order. */
  async deliveries(
    messageId: string,
  ): Promise<{ id: string; endpoint: string; fileName: string; archiveSha256: string }[]> {
    const { rows } = await this.owner.query(
      `SELECT msg_id::text AS id, message -> 'payload' AS payload FROM pgmq.q_connectors_deliver
        WHERE message ->> 'messageId' = $1 ORDER BY msg_id`,
      [messageId],
    );
    return rows.map((row) => ({ id: row.id, ...row.payload }));
  }

  /** The CONTRLs handed to the connectors for a message. */
  async contrls(messageId: string): Promise<Uint8Array[]> {
    const sent = (await this.deliveries(messageId)).filter((d) => d.endpoint === "partner-in");
    return Promise.all(sent.map((delivery) => this.archive.get(delivery.archiveSha256)));
  }

  async message(id: string): Promise<{ state: string; code: string | null; text: string | null }> {
    const { rows } = await this.owner.query(
      "SELECT state, error ->> 'code' AS code, error ->> 'message' AS text FROM api.messages WHERE id = $1",
      [id],
    );
    return rows[0];
  }

  async history(id: string): Promise<string[]> {
    const { rows } = await this.owner.query(
      "SELECT from_state || '>' || to_state AS move FROM api.transitions WHERE message_id = $1 ORDER BY id",
      [id],
    );
    return rows.map((row) => row.move);
  }
}
