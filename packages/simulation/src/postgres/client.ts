import type { SqlClient } from "@libredi/queue";
import { HarnessError, type SimProcess, type Simulation } from "../core/simulation.ts";
import { Database, DatabaseError, type Result, type Session, type Transaction } from "./engine.ts";
import { apiCall } from "./functions.ts";
import { intakeStatement } from "./intake.ts";
import { notifyListeners, pgmqStatement } from "./pgmq.ts";

/** Runs the statement of a service, or says that the model has none such. */
async function interpret(
  tx: Transaction,
  text: string,
  values: readonly unknown[],
): Promise<Result> {
  const call = apiCall(text);
  if (call !== undefined) {
    const answer = await call.run(tx, values);
    const rows = Array.isArray(answer) ? answer : [{ [call.alias]: answer.value }];
    return { rows, rowCount: rows.length };
  }
  const known =
    (await pgmqStatement(tx, text, values)) ?? (await intakeStatement(tx, text, values));
  if (known === undefined) {
    throw new HarnessError(
      `the simulated database does not know this statement. Write it in packages/simulation/src/postgres (pgmq.ts for the queue, intake.ts for the api): see "Teach the model" in packages/simulation/README.md\n${text}`,
    );
  }
  return known;
}

export function createDatabase(simulation: Simulation): Database {
  const database = new Database(simulation, interpret);
  database.beforeCommit = notifyListeners;
  return database;
}

/** A short name for a statement: what the address of a fault, and the trace, say. */
function nameOf(text: string): string {
  const words = text.trim().replaceAll(/\s+/g, " ");
  const call = /\b(?:api|pgmq)\.(\w+)\(/.exec(words);
  if (call !== null) return call[1] as string;
  const table = /\b(?:INTO|FROM|UPDATE) (?:api|pgmq)\.("?)(\w+)\1/.exec(words);
  const verb = words.split(" ", 1)[0] ?? "";
  return table === null ? words.slice(0, 32) : `${verb} ${table[2]}`;
}

/** The statements that add rows: a full disk refuses them for a while, and no other. */
const ADDS_ROWS =
  /^(INSERT |send$|try_transition|replay_message|allocate_\w*reference|worker_(record_|set_|claim_|mark_duplicate))/;

const lost = () => new Error("Connection terminated unexpectedly");

/** An error PostgreSQL gives for reasons of its own: the statement failed, the connection lives. */
const refusal = () => new DatabaseError("53100", "could not extend file: No space left on device");

type Listener = (argument?: unknown) => void;

/**
 * A connection of a process to the simulated PostgreSQL, used as a `pg.Client`: one statement at a
 * time, in the order they are asked for. When it fails, its transaction is rolled back and every
 * statement after fails too.
 */
export class SimClient implements SqlClient {
  readonly #simulation: Simulation;
  readonly #database: Database;
  readonly #session: Session;
  readonly #listeners = new Map<string, Set<Listener>>();
  #last: Promise<unknown> = Promise.resolve();
  #open = true;

  constructor(database: Database, process: SimProcess, name = process.name) {
    this.#simulation = database.simulation;
    this.#database = database;
    this.#session = database.connect(name);
    // A process that dies closes its connections: PostgreSQL rolls back what they were doing.
    process.onExit(() => this.#database.disconnect(this.#session));
    this.#session.notified = (channel) => {
      const delay = this.#simulation.dice.roll(`notified ${process.name} ${channel}`) * 5;
      this.#simulation.after(delay, () => this.#emit("notification", { channel }), process);
    };
    this.#session.ended = () => {
      this.#simulation.after(0, () => this.#fail(), process);
    };
  }

  get open(): boolean {
    return this.#open;
  }

  #fail(): void {
    if (!this.#open) return;
    this.#open = false;
    this.#emit("error", lost());
    this.#emit("end");
  }

  on(event: string, listener: Listener): this {
    const listeners = this.#listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(event, listeners);
    return this;
  }

  #emit(event: string, argument?: unknown): void {
    for (const listener of this.#listeners.get(event) ?? []) listener(argument);
  }

  async end(): Promise<void> {
    this.#open = false;
    this.#database.disconnect(this.#session);
  }

  /** Given back to its pool, by code written for a `pg.PoolClient`. */
  release(): void {}

  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<{ rows: R[]; rowCount: number }> {
    const asked = this.#last.then(() => this.#ask(text, values));
    this.#last = asked.catch(() => undefined);
    return asked as Promise<{ rows: R[]; rowCount: number }>;
  }

  #ask(text: string, values: unknown[]): Promise<Result> {
    if (!this.#open) return Promise.reject(lost());
    const what = nameOf(text);
    // A rollback is the answer to a failure: PostgreSQL does not refuse it.
    const refusable = !/^(COMMIT|ROLLBACK|RELEASE|BEGIN)/.test(what);
    return this.#simulation.call<Result>({
      to: ADDS_ROWS.test(what) ? "database disk" : "database",
      partOf: "database",
      what,
      faults: [
        "crash",
        "crash-after",
        "lost-call",
        "lost-answer",
        "slow",
        "pause",
        "clock",
        "stop",
        "database-clock",
        "database-restart",
      ],
      effects: {
        "database-clock": (ms) => this.#simulation.moveClock("database", ms),
        "database-restart": () => this.#database.restart(),
      },
      lost,
      ...(refusable
        ? {
            refusal,
            // The statement fails, and with it the transaction it is in.
            onRefused: () => {
              const open = this.#session.transaction;
              if (open !== undefined) this.#database.abort(open);
            },
          }
        : {}),
      onLost: () => {
        this.#database.disconnect(this.#session);
        this.#fail();
      },
      run: () => {
        if (this.#session.closed) throw lost();
        return this.#database.execute(this.#session, text, values);
      },
    });
  }
}

/**
 * A `pg.Pool` of at most `size` connections, as the services use one: `connect` and `release` for a
 * transaction, `query` for one statement. A connection that failed is not given again.
 */
export class SimPool implements SqlClient {
  readonly #database: Database;
  readonly #process: SimProcess;
  readonly #size: number;
  readonly #idle: SimClient[] = [];
  readonly #waiting: (() => void)[] = [];
  #taken = 0;

  constructor(database: Database, process: SimProcess, size: number) {
    this.#database = database;
    this.#process = process;
    this.#size = size;
  }

  async connect(): Promise<SimClient> {
    while (this.#taken >= this.#size) {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    this.#taken++;
    let client = this.#idle.pop();
    while (client !== undefined && !client.open) client = this.#idle.pop();
    const given = client ?? new SimClient(this.#database, this.#process);
    let released = false;
    given.release = () => {
      if (released) return;
      released = true;
      this.#taken--;
      if (given.open) this.#idle.push(given);
      this.#waiting.shift()?.();
    };
    return given;
  }

  async query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<{ rows: R[]; rowCount: number }> {
    const client = await this.connect();
    try {
      return await client.query<R>(text, values);
    } finally {
      client.release();
    }
  }
}
