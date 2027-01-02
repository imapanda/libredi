import { type DeadLetter, deadLetterQueue, type Job } from "@libredi/queue";
import {
  DELIVER_QUEUE,
  EVENTS_QUEUE,
  MESSAGES_QUEUE,
  type Translator,
} from "@libredi/worker/pipeline";
import { HarnessError, type SimProcess, type Simulation } from "../core/simulation.ts";
import { createDatabase } from "../postgres/client.ts";
import type { Change, Database } from "../postgres/engine.ts";
import {
  counters,
  endpoints,
  flows,
  identifiers,
  type JobRow,
  jobsOf,
  type MessageRow,
  messages,
  outputs,
  partners,
  throttles,
  versions,
} from "../postgres/schema.ts";
import { type IntakeAnswer, runApi, type SimApi } from "./api.ts";
import { SimArchive } from "./archive.ts";
import { type Connectors, eventAt, runConnectors } from "./connectors.ts";
import { confirmationsFlow, mappingVersions, ordersFlow, secondOrdersVersion } from "./files.ts";
import { type FileIn, IncomingFolder, OutgoingFolder } from "./outside.ts";
import { SimTranslator } from "./translator.ts";
import { runWorker } from "./worker.ts";

/** How many of each thing a run has, drawn from its seed. */
export interface WorldOptions {
  readonly workers: number;
  /** Consumers of the `messages` queue in each worker, and the jobs each reads at once. */
  readonly workerConcurrency: number;
  readonly workerBatch: number;
  /** The worker's default (true): the steps of a message in one job; or one job per step. */
  readonly chainSteps: boolean;
  readonly apis: number;
  readonly connectors: number;
}

/** A partner of the run, with its folders: `in` at Libredi's SFTP gateway, `out` on its server. */
export interface Partner {
  readonly id: string;
  /** Its identifier in interchanges. */
  readonly gln: string;
  readonly gateway: IncomingFolder;
  readonly server: OutgoingFolder;
  /** Where the ERP writes the files for it. */
  readonly drop: IncomingFolder;
  readonly dropEndpoint: string;
}

const GLNS = ["9520000000011", "9520000000042"];

/**
 * Libredi and its surroundings for one run: the database, the archive, the replicas of each
 * service, two partners and an ERP.
 */
export class World {
  readonly simulation: Simulation;
  readonly options: WorldOptions;
  readonly environment = "test";
  readonly database: Database;
  readonly archive: SimArchive;
  translator: Translator;
  /** The documents the translator fails on. */
  readonly stopsOn: SimTranslator["stopsOn"];
  readonly partners: readonly Partner[];
  /** The folder of the ERP that receives the orders. */
  readonly erp: OutgoingFolder;
  /** The SFTP gateway's folders, the ERP's drop folders by endpoint, the destinations by endpoint. */
  readonly gateways = new Map<string, IncomingFolder>();
  readonly drops = new Map<string, IncomingFolder>();
  /** The files a sweep asked the api about without an answer, by folder and key. */
  readonly unanswered = new Set<string>();
  readonly destinations = new Map<string, OutgoingFolder>();
  /** The connectors that answer the hook of the SFTP gateway. */
  readonly hooks = new Map<SimProcess, Connectors>();
  /** What is still to come from outside: files to send, files to read, answers to give. */
  pending = 0;
  onCommit: (changes: readonly Change[], session: string) => void = () => {};
  /** Told of each delivery that is given up: the id of its job in the queue, and its letter. */
  onLetter: (id: number, letter: DeadLetter) => void = () => {};
  /** Told of each error a service met, as it reports it: one that stops it, or a job of it. */
  onError: (process: string, error: string) => void = () => {};
  readonly #apis = new Map<SimProcess, SimApi>();
  readonly #leases = new Map<string, symbol>();
  readonly #jobWatchers = new Map<string, Set<() => void>>();

  constructor(simulation: Simulation, options: WorldOptions) {
    this.simulation = simulation;
    this.options = options;
    this.database = createDatabase(simulation);
    this.archive = new SimArchive(simulation);
    const translator = new SimTranslator(simulation, this.archive);
    this.translator = translator;
    this.stopsOn = translator.stopsOn;
    this.erp = new OutgoingFolder(simulation, "erp");
    this.destinations.set("erp-orders", this.erp);
    this.partners = GLNS.map((gln, i) => {
      const id = String(i + 1);
      const gateway = new IncomingFolder(simulation, `partner-${id}-sftp`);
      const server = new OutgoingFolder(simulation, `partner-${id}-server`);
      const dropEndpoint = `erp-for-partner-${id}`;
      const drop = new IncomingFolder(simulation, dropEndpoint);
      this.gateways.set(gateway.name, gateway);
      this.destinations.set(server.name, server);
      this.drops.set(dropEndpoint, drop);
      return { id, gln, gateway, server, drop, dropEndpoint };
    });
    this.#configure();
    this.database.onCommit = (changes, session) => this.#committed(changes, session);
  }

  /** The configuration, as the api would have stored it. */
  #configure(): void {
    const environment = this.environment;
    const put = <Row>(rows: Map<string, Row>, key: string, row: Row) => rows.set(key, row);
    const { database } = this;
    for (const version of mappingVersions) {
      put(database.committed(versions), version.id, version);
    }
    for (const queue of [MESSAGES_QUEUE, DELIVER_QUEUE, EVENTS_QUEUE]) {
      put(database.committed(throttles), queue, { everyMs: 100, lastNotifiedAt: 0 });
    }
    const endpoint = (id: string, name: string, kind: string, partnerId: string | null) =>
      put(database.committed(endpoints), id, {
        id,
        environment,
        name,
        kind,
        partnerId,
        enabled: true,
      });
    endpoint("1", "erp-orders", "local-folder", null);
    for (const partner of this.partners) {
      const { id, gln } = partner;
      put(database.committed(partners), id, { id, environment });
      put(database.committed(identifiers), id, {
        partnerId: id,
        environment,
        value: gln,
        qualifier: "14",
      });
      // The numbers are given padded, as an operator sets them: IC000001...
      put(database.committed(counters), `${environment} ${id} interchange`, {
        next: 1,
        prefix: `P${id}`,
        width: 6,
      });
      endpoint(`${id}1`, partner.gateway.name, "sftp-folder", id);
      endpoint(`${id}2`, partner.server.name, "sftp-remote", id);
      endpoint(`${id}3`, partner.dropEndpoint, "local-folder", null);
      const common = { environment, partnerId: id };
      const orders = ordersFlow(
        { ...common, id: `${id}1`, sourceEndpointId: `${id}1`, destinationEndpointId: "1" },
        partner.server.name,
      );
      const confirmations = confirmationsFlow(
        { ...common, id: `${id}2`, sourceEndpointId: `${id}3`, destinationEndpointId: `${id}2` },
        gln,
      );
      put(database.committed(flows), orders.id, orders);
      put(database.committed(flows), confirmations.id, confirmations);
    }
  }

  /** When the second version of the orders' mapping was promoted, if it was, in ms of the run. */
  promotedAt: number | undefined;

  /** The api promotes a version: the flows of the orders run it, and the workers are told. */
  async promoteOrders(): Promise<void> {
    await this.database.transact("promotion", async (tx) => {
      tx.put(versions, secondOrdersVersion.id, secondOrdersVersion);
      for (const flow of tx.all(flows).filter((row) => row.messageType === "ORDERS")) {
        await tx.lock(flows, flow.id, "no key update");
        tx.put(flows, flow.id, { ...flow, versionIds: [secondOrdersVersion.id] });
      }
      tx.notifications.push("libredi_configuration");
    });
    this.promotedAt = this.simulation.now;
  }

  /** Starts the services. */
  start(): void {
    const { simulation, options } = this;
    simulation.onExit = (process, error) => this.onError(process, String(error));
    const replicas = (count: number, name: string) =>
      Array.from({ length: count }, (_, i) => `${name}-${i + 1}`);
    for (const name of replicas(options.workers, "worker")) {
      simulation.service(name, (process) => runWorker(this, process));
    }
    for (const name of replicas(options.apis, "api")) {
      simulation.service(name, (process) => {
        process.onExit(() => this.#apis.delete(process));
        return runApi(this, process, (api) => this.#apis.set(process, api));
      });
    }
    for (const name of replicas(options.connectors, "connectors")) {
      simulation.service(name, (process) => runConnectors(this, process));
    }
    // The SFTP server runs its rule on each upload (infra/sftpgo/upload-rule.json): the hook of the
    // connectors, then the move out of the folder, to where the sweeper looks when the hook did not
    // answer 200. When the server dies meanwhile, the file stays.
    const gateway = simulation.service(
      "sftpgo",
      (process) =>
        new Promise((resolve) =>
          process.stopping.signal.addEventListener("abort", () => resolve()),
        ),
    );
    for (const folder of this.gateways.values()) {
      folder.onFile = (file) => {
        if (gateway.current.alive) {
          simulation.as(gateway.current, () => void this.#uploadRule(folder, file));
        }
      };
    }
  }

  async #uploadRule(folder: IncomingFolder, file: FileIn): Promise<void> {
    const { name } = file;
    const event = eventAt(file);
    const notOurs = (error: unknown) => {
      const own = error instanceof HarnessError || error instanceof TypeError;
      if (own) this.simulation.break(error);
    };
    // It reads the file of that name when it makes the call, whichever it is by then.
    const bytes = folder.files.get(name)?.bytes;
    try {
      if (bytes === undefined) throw new Error(`no file ${name}`);
      const status = await this.#ask("hook", "upload", this.hooks, (connectors) =>
        connectors.uploaded(folder, name, event, bytes),
      );
      if (status !== 200) throw new Error(`the hook answered ${status}`);
      await folder.move({ dir: "in", name }, "processed");
    } catch (error) {
      notOurs(error);
      await folder.setWaiting(name, event).catch(notOurs);
    }
  }

  /** A request to one of the replicas that run, whichever. */
  #ask<Server, T>(
    to: string,
    what: string,
    replicas: ReadonlyMap<SimProcess, Server>,
    run: (server: Server) => Promise<T>,
  ): Promise<T> {
    const running = [...replicas.keys()];
    const turn = `${to} ${what} ${this.simulation.now} ${this.simulation.current.name}`;
    const chosen = running.length === 0 ? undefined : this.simulation.dice.pick(turn, running);
    return this.simulation.call({
      to,
      what,
      faults: ["crash", "crash-after", "lost-call", "lost-answer", "slow", "pause", "stop"],
      timeoutMs: 60_000,
      lost: () => new Error("connect ECONNREFUSED"),
      server: () => chosen,
      run: () => {
        const server = chosen === undefined ? undefined : replicas.get(chosen);
        if (server === undefined) throw new Error("connect ECONNREFUSED");
        return run(server);
      },
    });
  }

  askApi(what: string, run: (api: SimApi) => Promise<IntakeAnswer>): Promise<IntakeAnswer> {
    return this.#ask("api", what, this.#apis, run);
  }

  /**
   * Runs `work` under a lease of its name, which one replica holds at a time: an advisory lock on a
   * connection of its own (services/connectors/internal/lease). Nothing when another holds it. An
   * error of the work ends it, and is for the next time.
   */
  async holdLease(
    name: string,
    process: SimProcess,
    work: (confirm: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    const token = Symbol(name);
    const release = () => {
      if (this.#leases.get(name) === token) this.#leases.delete(name);
    };
    const ask = (what: string) =>
      this.simulation.call({
        to: "database",
        what,
        faults: ["crash", "crash-after", "lost-call", "lost-answer", "slow", "pause"],
        lost: () => new Error("the connection of the lease failed"),
        onLost: release,
        run: () => {
          // The lock is the connection's, which is closed when its process is dead.
          if (!process.alive) return false;
          if (!this.#leases.has(name)) this.#leases.set(name, token);
          return this.#leases.get(name) === token;
        },
      });
    const unwatch = process.onExit(release);
    try {
      if (!(await ask("lease"))) return;
      await work(async () => {
        if (this.#leases.get(name) !== token || !(await ask("confirm lease"))) {
          throw new Error("the lease is lost");
        }
      });
    } catch (error) {
      const own = error instanceof HarnessError || error instanceof TypeError;
      if (own) this.simulation.break(error);
      this.simulation.note(process.name, () => `${name}: ${String(error)}`);
    } finally {
      unwatch();
      release();
    }
  }

  /**
   * Waits until a queue has a job to read, then up to `pollMs`: what a consumer that looks at it
   * again and again comes to, without the looks that find nothing.
   */
  async dueJob(queue: string, pollMs: number): Promise<void> {
    const { simulation, database } = this;
    const { name } = simulation.current;
    for (;;) {
      let due = Number.POSITIVE_INFINITY;
      for (const job of database.committed<JobRow>(jobsOf(queue)).values()) {
        due = Math.min(due, job.visibleAt - database.clock());
      }
      if (due <= 0) break;
      const watchers = this.#jobWatchers.get(queue) ?? new Set();
      this.#jobWatchers.set(queue, watchers);
      await new Promise<void>((resolve) => {
        watchers.add(resolve);
        // Looked at again within a minute: the clock of the database may have jumped.
        void simulation.sleep(Math.min(due, 60_000)).then(resolve);
      });
    }
    await simulation.sleep(simulation.dice.roll(`poll ${name} ${simulation.now}`) * pollMs);
  }

  #committed(changes: readonly Change[], session: string): void {
    for (const change of changes) {
      this.simulation.note(session, () => describe(change));
      if (!change.table.startsWith("pgmq.q_")) continue;
      const queue = change.table.slice("pgmq.q_".length);
      if (queue === deadLetterQueue(DELIVER_QUEUE) && change.before === undefined) {
        const { id, message } = change.after as JobRow;
        this.onLetter(id, message as DeadLetter);
      }
      const watchers = this.#jobWatchers.get(queue);
      if (watchers === undefined) continue;
      this.#jobWatchers.delete(queue);
      for (const wake of watchers) wake();
    }
    this.onCommit(changes, session);
  }

  jobs(queue: string): JobRow[] {
    return [...this.database.committed(jobsOf(queue)).values()];
  }

  /** What is left to do, in words: empty once nothing more will happen. */
  left(): string[] {
    const left: string[] = [];
    if (this.pending > 0) left.push(`${this.pending} things to come from outside`);
    for (const folder of [...this.gateways.values(), ...this.drops.values()]) {
      if (!folder.empty)
        left.push(`${folder.files.size + folder.waiting.size} files in ${folder.name}`);
    }
    for (const folder of this.destinations.values()) {
      if (folder.files.size > 0) left.push(`${folder.files.size} files in ${folder.name}`);
    }
    for (const queue of [MESSAGES_QUEUE, DELIVER_QUEUE, EVENTS_QUEUE]) {
      const size = this.database.committed(jobsOf(queue)).size;
      if (size > 0) left.push(`${size} jobs in ${queue}`);
    }
    if (left.length === 0 && this.database.busy) left.push("open transactions");
    return left;
  }

  message(id: string): MessageRow | undefined {
    return this.database.committed(messages).get(id);
  }

  /** Whether a file is one of the outputs of a message. */
  sentAs(id: string, sha256: string): boolean {
    const output = this.database.committed(outputs).get(id);
    return output?.files.some((file) => file.sha256 === sha256) === true;
  }
}

/** A change of the database, as a line of the trace; short ids, which are unique in a run. */
function describe(change: Change): string {
  const short = (id: string) => id.slice(-6);
  const { table, key, before, after } = change;
  if (table.startsWith("pgmq.q_")) {
    const queue = table.slice("pgmq.q_".length);
    const row = (after ?? before) as JobRow;
    const job = row.message as Partial<Job>;
    const what = `${queue} job ${row.id} (${job.type ?? "letter"} of ${short(job.messageId ?? "?")})`;
    if (before === undefined) return `+ ${what}`;
    if (after === undefined) return `- ${what}`;
    const taken = row.readCount > (before as JobRow).readCount;
    return taken ? `  ${what} read, attempt ${row.readCount}` : `  ${what} put off`;
  }
  if (table === messages.name) {
    const was = before as { state: string } | undefined;
    const is = after as { state: string; error: { code: string } | null } | undefined;
    const why = is?.error == null ? "" : ` (${is.error.code})`;
    return `  message ${short(key)}: ${was?.state ?? "new"} -> ${is?.state ?? "gone"}${why}`;
  }
  return `  ${table} ${key.length > 40 ? `${key.slice(0, 40)}...` : key}`;
}
