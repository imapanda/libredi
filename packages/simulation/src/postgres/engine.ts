import { HarnessError, type Simulation } from "../core/simulation.ts";

/*
 * PostgreSQL as the services see it, in memory: what READ COMMITTED gives and no more.
 *
 * - A transaction sees what is committed when it reads, and its own writes. Two reads of one
 *   transaction can differ.
 * - A row is locked by who writes it or reads it FOR UPDATE, until the transaction ends or is
 *   rolled back to a savepoint before the lock. Another that wants it waits, then sees the row as
 *   it is once the first has ended.
 * - Who waits for a lock taken under a savepoint that was released since waits for the end of the
 *   whole transaction, even when a rollback to an outer savepoint gives the lock back before: it
 *   waits for the number of a transaction, and that of a released savepoint is its transaction's.
 * - Two transactions that insert the same key of a unique index wait for each other: one gets it.
 * - Transactions that wait for each other in a circle are found after a second, and one fails.
 * - A statement that fails aborts its transaction: its locks are given back, up to its last
 *   savepoint, and nothing but a rollback goes through after it.
 * - COMMIT of an aborted transaction rolls back, without an error.
 *
 * It is a model, written from the documentation of PostgreSQL and the migrations of packages/db:
 * README.md says what it leaves out.
 */

/** An error of PostgreSQL, as node-postgres gives it. */
export class DatabaseError extends Error {
  override readonly name = "error";
  readonly code: string;
  readonly constraint: string | undefined;

  constructor(code: string, message: string, constraint?: string) {
    super(message);
    this.code = code;
    this.constraint = constraint;
  }
}

/** The strengths of a row lock, weakest first. */
const LOCKS = ["key share", "share", "no key update", "update"] as const;
export type LockMode = (typeof LOCKS)[number];

/** Which locks two transactions cannot hold together on one row (PostgreSQL, 13.3.2). */
const CONFLICTS: Readonly<Record<LockMode, readonly LockMode[]>> = {
  "key share": ["update"],
  share: ["no key update", "update"],
  "no key update": ["share", "no key update", "update"],
  update: ["key share", "share", "no key update", "update"],
};

/** A table: a name for its rows, and their type. */
export interface Table<Row> {
  readonly name: string;
  readonly row?: Row;
}

export const table = <Row>(name: string): Table<Row> => ({ name });

/** A row that a commit changed: `before` or `after` is undefined when there was, or is, none. */
export interface Change {
  readonly table: string;
  readonly key: string;
  readonly before: unknown;
  readonly after: unknown;
}

interface HeldLock {
  readonly tx: Transaction;
  readonly mode: LockMode;
}

interface Waiting {
  readonly tx: Transaction;
  readonly mode: LockMode;
  readonly grant: () => void;
  readonly fail: (error: Error) => void;
  /** Looks for a deadlock in a second, once: again when it waits for another transaction. */
  watch: () => void;
  /** The transaction whose end it waits for, though the lock itself was given back. */
  until?: Transaction | undefined;
}

interface Savepoint {
  readonly name: string;
  readonly writes: Map<string, Map<string, unknown>>;
  readonly locks: number;
  readonly notifications: number;
  readonly lockTimeoutMs: number;
}

const copyOf = (writes: Map<string, Map<string, unknown>>) =>
  new Map([...writes].map(([name, rows]) => [name, new Map(rows)]));

const DEADLOCK_TIMEOUT_MS = 1_000;

export class Transaction {
  readonly database: Database;
  readonly id: number;
  /** now(): the time of its start. */
  readonly startedAt: number;
  aborted = false;
  /** Its session is gone: a statement of it that is still running takes nothing more. */
  ended = false;
  lockTimeoutMs = 0;
  /** What it will tell those who listen, once it commits. */
  notifications: string[] = [];
  writes = new Map<string, Map<string, unknown>>();
  savepoints: Savepoint[] = [];
  /** The locks it took, in order: a rollback to a savepoint gives back those after it. */
  locks: { readonly key: string; readonly mode: LockMode; merged?: boolean }[] = [];
  /** The lock on its number, which it holds until it ends. */
  readonly ownLock: string;
  /** The lock it waits for, if it waits. */
  waitsFor: string | undefined;

  constructor(database: Database, id: number) {
    this.database = database;
    this.id = id;
    this.ownLock = `transaction ${id}`;
    this.startedAt = database.clock();
  }

  get<Row>(of: Table<Row>, key: string): Row | undefined {
    const own = this.writes.get(of.name);
    if (own?.has(key) === true) return own.get(key) as Row | undefined;
    return this.database.committed(of).get(key);
  }

  /** The rows of a table it sees, those committed first, in the order they were written. */
  all<Row>(of: Table<Row>): Row[] {
    const own = this.writes.get(of.name);
    if (own === undefined) return [...this.database.committed(of).values()];
    const rows = new Map<string, unknown>(this.database.committed(of));
    for (const [key, row] of own) {
      if (row === undefined) rows.delete(key);
      else rows.set(key, row);
    }
    return [...rows.values()] as Row[];
  }

  /** Writes a row. The caller holds its lock, or is the only one to know its key. */
  put<Row>(of: Table<Row>, key: string, row: Row): void {
    this.#own(of.name).set(key, row);
  }

  remove<Row>(of: Table<Row>, key: string): void {
    this.#own(of.name).set(key, undefined);
  }

  #own(name: string): Map<string, unknown> {
    let own = this.writes.get(name);
    if (own === undefined) {
      own = new Map();
      this.writes.set(name, own);
    }
    return own;
  }

  /** Locks a row, waiting for who holds it. The row may have changed meanwhile: read it after. */
  lock<Row>(of: Table<Row>, key: string, mode: LockMode): Promise<void> {
    return this.database.lock(this, `${of.name} ${key}`, mode);
  }

  /** Locks a row if nobody holds it: false otherwise (SKIP LOCKED). */
  tryLock<Row>(of: Table<Row>, key: string, mode: LockMode): boolean {
    return this.database.tryLock(this, `${of.name} ${key}`, mode);
  }

  advisoryLock(key: string): Promise<void> {
    return this.database.lock(this, `advisory ${key}`, "update");
  }

  /**
   * Takes a key of a unique index for `owner`, waiting for a transaction that is inserting the
   * same one: undefined when it has it, else the owner of the key. `rows` is the table of the
   * index, when its rows change after they are inserted: a row that another transaction is
   * changing may leave the index, so its end is waited for too.
   */
  async unique(
    index: string,
    key: string,
    owner: string,
    rows?: Table<unknown>,
  ): Promise<string | undefined> {
    const of = table<string>(index);
    for (;;) {
      const before = this.locks.length;
      await this.lock(of, key, "update");
      const taken = this.get(of, key);
      if (taken === undefined) {
        this.put(of, key, owner);
        return undefined;
      }
      // Refused: it holds nothing of a row it did not insert.
      this.database.release(this, before);
      const changing = rows && this.database.changing(this, rows, taken);
      if (changing === undefined) return taken;
      await this.database.lock(this, changing.ownLock, "share");
      this.database.release(this, before);
    }
  }

  /** The moment between two statements of a function, where another transaction can commit. */
  between(): Promise<void> {
    return this.database.moment();
  }
}

/** What a statement answers, as node-postgres. */
export interface Result {
  readonly rows: Record<string, unknown>[];
  readonly rowCount: number;
}

/** Runs one statement other than those of transactions. */
export type Interpreter = (
  tx: Transaction,
  text: string,
  values: readonly unknown[],
) => Promise<Result>;

export class Session {
  readonly name: string;
  readonly database: Database;
  transaction: Transaction | undefined;
  closed = false;
  readonly channels = new Set<string>();
  /** Told of the notifications of its channels. */
  notified: (channel: string) => void = () => {};
  /** Told that the database ended the connection. */
  ended: () => void = () => {};

  constructor(database: Database, name: string) {
    this.database = database;
    this.name = name;
  }
}

const NO_ROWS: Result = { rows: [], rowCount: 0 };

export class Database {
  readonly simulation: Simulation;
  /** Told of the rows each commit changed, before anyone else sees them. */
  onCommit: (changes: readonly Change[], session: string) => void = () => {};
  /** Told that it restarts, for what holds a connection and is not in the model of its statements. */
  onRestart: () => void = () => {};
  /** The triggers that wait for the end of a transaction: they may write too. */
  beforeCommit: (tx: Transaction) => void = () => {};
  /** Runs the statements of the services: a test changes it to plant a bug. */
  interpret: Interpreter;
  readonly #tables = new Map<string, Map<string, unknown>>();
  readonly #held = new Map<string, HeldLock[]>();
  readonly #waiting = new Map<string, Waiting[]>();
  readonly #sessions = new Set<Session>();
  #transactions = 0;
  #lastMoment = 0;
  #sameMoment = 0;
  #moments = 0;
  #serial = 0;

  constructor(simulation: Simulation, interpret: Interpreter) {
    this.simulation = simulation;
    this.interpret = interpret;
  }

  /**
   * clock_timestamp(), in ms since 1970. Many statements run at one moment of the simulation, and
   * none at one moment of a real clock: each call is a microsecond after the one before.
   */
  clock(): number {
    const now = this.simulation.clockOf("database");
    this.#sameMoment = now === this.#lastMoment ? this.#sameMoment + 1 : 0;
    this.#lastMoment = now;
    return now + this.#sameMoment / 1000;
  }

  /** The next number of an identity column: never given back, whatever the transaction becomes. */
  serial(): number {
    return ++this.#serial;
  }

  /** The committed rows of a table. */
  committed<Row>(of: Table<Row>): Map<string, Row> {
    let rows = this.#tables.get(of.name);
    if (rows === undefined) {
      rows = new Map();
      this.#tables.set(of.name, rows);
    }
    return rows as Map<string, Row>;
  }

  /** Transactions that are open, and sessions that wait. */
  get busy(): boolean {
    for (const session of this.#sessions) if (session.transaction !== undefined) return true;
    return false;
  }

  /** Whether a session of that name waits for a lock. */
  waits(name: string): boolean {
    return [...this.#sessions].some(
      (session) => session.name === name && session.transaction?.waitsFor !== undefined,
    );
  }

  /** Now and then, lets another event happen: the time between two statements of a function. */
  async moment(): Promise<void> {
    const address = `moment ${this.#moments++}`;
    if (!this.simulation.dice.chance(address, 0.2)) return;
    const delay = this.simulation.dice.roll(`${address} lasts`) * 3;
    await new Promise<void>((resolve) => this.simulation.after(delay, resolve));
  }

  // Sessions.

  connect(name: string): Session {
    const session = new Session(this, name);
    this.#sessions.add(session);
    return session;
  }

  /** The connection is gone: its transaction is rolled back, its locks are given back. */
  disconnect(session: Session): void {
    if (session.closed) return;
    session.closed = true;
    this.#sessions.delete(session);
    if (session.transaction !== undefined) this.#rollback(session.transaction);
    session.transaction = undefined;
  }

  /** The database restarts: every session ends, and nothing uncommitted is left. */
  restart(): void {
    this.onRestart();
    for (const session of [...this.#sessions]) {
      this.disconnect(session);
      session.ended();
    }
  }

  /** A transaction of the simulation itself: what a service that is not in the model commits. */
  async transact(name: string, work: (tx: Transaction) => Promise<void>): Promise<void> {
    const tx = this.#begin();
    try {
      await work(tx);
    } catch (error) {
      this.#rollback(tx);
      throw error;
    }
    this.#commit(tx, name);
  }

  async execute(session: Session, text: string, values: readonly unknown[] = []): Promise<Result> {
    if (session.closed) throw new DatabaseError("57P01", "the connection is closed");
    const control = await this.#control(session, text.trim(), values);
    if (control !== undefined) return control;
    const open = session.transaction;
    if (open !== undefined) {
      if (open.aborted) throw inFailedTransaction();
      try {
        return await this.interpret(open, text, values);
      } catch (error) {
        this.#own(error);
        this.abort(open);
        throw error;
      }
    }
    // Outside a transaction, a statement is one of its own.
    const own = this.#begin();
    session.transaction = own;
    try {
      const result = await this.interpret(own, text, values);
      if (session.closed) throw new DatabaseError("57P01", "the connection is closed");
      session.transaction = undefined;
      this.#commit(own, session.name);
      return result;
    } catch (error) {
      this.#own(error);
      session.transaction = undefined;
      this.#rollback(own);
      throw error;
    }
  }

  /** An error that is not PostgreSQL's is one of the model itself: it stops the run. */
  #own(error: unknown): void {
    if (!(error instanceof DatabaseError)) this.simulation.break(error);
  }

  /**
   * A statement of a transaction failed: what it wrote since its last savepoint is undone at once,
   * and those who waited for its locks go on, although its session has yet to ask for the rollback.
   */
  abort(tx: Transaction): void {
    tx.aborted = true;
    this.release(tx, tx.savepoints.at(-1)?.locks ?? 0);
  }

  /** The statements of transactions and settings; undefined for any other. */
  async #control(
    session: Session,
    text: string,
    values: readonly unknown[],
  ): Promise<Result | undefined> {
    const tx = session.transaction;
    const savepoint = /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) (\w+)$/.exec(text);
    if (savepoint !== null) {
      if (tx === undefined) throw new DatabaseError("25P01", "no transaction is open");
      const [, verb, name] = savepoint as unknown as [string, string, string];
      if (verb !== "ROLLBACK TO SAVEPOINT" && tx.aborted) throw inFailedTransaction();
      if (verb === "SAVEPOINT") {
        tx.savepoints.push({
          name,
          writes: copyOf(tx.writes),
          locks: tx.locks.length,
          notifications: tx.notifications.length,
          lockTimeoutMs: tx.lockTimeoutMs,
        });
        return NO_ROWS;
      }
      // The latest savepoint of that name: an older one of the same name is behind it.
      const at = tx.savepoints.findLastIndex((point) => point.name === name);
      const point = tx.savepoints[at];
      if (point === undefined) {
        this.abort(tx);
        throw new DatabaseError("3B001", `savepoint "${name}" does not exist`);
      }
      if (verb === "RELEASE SAVEPOINT") {
        tx.savepoints.length = at;
        for (const lock of tx.locks.slice(point.locks)) lock.merged = true;
        return NO_ROWS;
      }
      tx.savepoints.length = at + 1;
      tx.writes = copyOf(point.writes);
      tx.notifications.length = point.notifications;
      tx.lockTimeoutMs = point.lockTimeoutMs;
      tx.aborted = false;
      this.release(tx, point.locks);
      return NO_ROWS;
    }
    switch (text) {
      case "BEGIN":
        if (tx !== undefined) throw new HarnessError("BEGIN in a transaction");
        session.transaction = this.#begin();
        return NO_ROWS;
      case "COMMIT":
      case "ROLLBACK":
        if (tx === undefined) return NO_ROWS;
        session.transaction = undefined;
        if (text === "COMMIT" && !tx.aborted) this.#commit(tx, session.name);
        else this.#rollback(tx);
        return NO_ROWS;
    }
    if (tx?.aborted === true) throw inFailedTransaction();
    const timeout = /^SET LOCAL lock_timeout = (?:'(\d+)s'|DEFAULT)$/.exec(text);
    if (timeout !== null) {
      if (tx !== undefined) tx.lockTimeoutMs = Number(timeout[1] ?? 0) * 1000;
      return NO_ROWS;
    }
    // A statement of the model lasts as long as it waits for locks.
    if (text === "SELECT set_config('statement_timeout', $1, true)") {
      if (tx !== undefined) tx.lockTimeoutMs = Number(values[0]);
      return NO_ROWS;
    }
    const listen = /^LISTEN (?:"([^"]+)"|(\w+))$/.exec(text);
    if (listen !== null) {
      session.channels.add((listen[1] ?? listen[2]) as string);
      return NO_ROWS;
    }
    return undefined;
  }

  #commit(tx: Transaction, session: string): void {
    this.beforeCommit(tx);
    const changes: Change[] = [];
    for (const [name, rows] of tx.writes) {
      const committed = this.committed(table<unknown>(name));
      for (const [key, after] of rows) {
        const before = committed.get(key);
        if (before === after) continue;
        changes.push({ table: name, key, before, after });
        if (after === undefined) committed.delete(key);
        else committed.set(key, after);
      }
    }
    this.release(tx, 0);
    if (changes.length > 0) {
      this.simulation.count("commits");
      try {
        this.onCommit(changes, session);
      } catch (error) {
        // The checks are at fault, not the commit: the service must not take it for an answer.
        this.simulation.break(error);
      }
    }
    for (const channel of new Set(tx.notifications)) {
      for (const listener of this.#sessions) {
        if (listener.channels.has(channel)) listener.notified(channel);
      }
    }
  }

  #rollback(tx: Transaction): void {
    tx.aborted = true;
    tx.ended = true;
    const waitedFor = tx.waitsFor;
    if (waitedFor !== undefined) {
      const waiting = this.#waiting.get(waitedFor) ?? [];
      const [own] = waiting.splice(
        waiting.findIndex((other) => other.tx === tx),
        1,
      );
      tx.waitsFor = undefined;
      own?.fail(new DatabaseError("57P01", "the connection is closed"));
      this.#wake(waitedFor);
    }
    this.release(tx, 0);
  }

  // Locks.

  #free(tx: Transaction, key: string, mode: LockMode): boolean {
    return !(this.#held.get(key) ?? []).some(
      (held) => held.tx !== tx && CONFLICTS[mode].includes(held.mode),
    );
  }

  #take(tx: Transaction, key: string, mode: LockMode): void {
    const held = this.#held.get(key) ?? [];
    const strong = LOCKS.indexOf(mode);
    if (held.some((lock) => lock.tx === tx && LOCKS.indexOf(lock.mode) >= strong)) return;
    held.push({ tx, mode });
    this.#held.set(key, held);
    tx.locks.push({ key, mode });
  }

  /** The other transaction that has written a row and not ended yet, if there is one. */
  changing(tx: Transaction, of: Table<unknown>, key: string): Transaction | undefined {
    const held = this.#held.get(`${of.name} ${key}`) ?? [];
    return held.find((one) => one.tx !== tx && one.tx.writes.get(of.name)?.has(key) === true)?.tx;
  }

  /** A transaction, which holds the lock of its own number until it ends: who waits takes that. */
  #begin(): Transaction {
    const tx = new Transaction(this, ++this.#transactions);
    this.#take(tx, tx.ownLock, "update");
    return tx;
  }

  tryLock(tx: Transaction, key: string, mode: LockMode): boolean {
    if (tx.ended) throw new DatabaseError("57P01", "the connection is closed");
    if (!this.#free(tx, key, mode)) return false;
    this.#take(tx, key, mode);
    return true;
  }

  async lock(tx: Transaction, key: string, mode: LockMode): Promise<void> {
    if (tx.ended) throw new DatabaseError("57P01", "the connection is closed");
    // A lock that conflicts with none that is held is given at once, even when others wait for a
    // stronger one: those that wait are served in order.
    if (this.tryLock(tx, key, mode)) return;
    const queue = this.#waiting.get(key) ?? [];
    this.simulation.count("lock waits");
    await new Promise<void>((resolve, reject) => {
      const waiting: Waiting = { tx, mode, grant: resolve, fail: reject, watch: () => {} };
      queue.push(waiting);
      this.#waiting.set(key, queue);
      tx.waitsFor = key;
      const giveUp = (error: DatabaseError) => {
        const i = queue.indexOf(waiting);
        if (i === -1) return;
        queue.splice(i, 1);
        tx.waitsFor = undefined;
        reject(error);
        this.#wake(key);
      };
      let looks = 0;
      waiting.watch = () => {
        const look = ++looks;
        this.simulation.after(DEADLOCK_TIMEOUT_MS, () => {
          if (look !== looks || !queue.includes(waiting) || !this.#inCircle(tx)) return;
          this.simulation.count("deadlocks");
          this.simulation.note("database", () => `deadlock on ${key}`);
          giveUp(new DatabaseError("40P01", "deadlock detected"));
        });
      };
      waiting.watch();
      if (tx.lockTimeoutMs > 0) {
        this.simulation.after(tx.lockTimeoutMs, () =>
          giveUp(new DatabaseError("55P03", "canceling statement due to lock timeout")),
        );
      }
    });
  }

  /** Whether a transaction waits, through others, for itself. */
  #inCircle(start: Transaction): boolean {
    const seen = new Set<Transaction>();
    const next = [start];
    for (let tx = next.pop(); tx !== undefined; tx = next.pop()) {
      const key = tx.waitsFor;
      if (key === undefined) continue;
      const queue = this.#waiting.get(key) ?? [];
      const own = queue.findIndex((waiting) => waiting.tx === tx);
      const mode = queue[own]?.mode ?? "update";
      const ahead = [
        ...(this.#held.get(key) ?? []).filter((held) => CONFLICTS[mode].includes(held.mode)),
        ...queue.slice(0, Math.max(0, own)).filter((other) => this.#isBehind(tx, mode, other, key)),
      ].map((other) => other.tx);
      const until = queue[own]?.until;
      if (until !== undefined) ahead.push(until);
      for (const other of ahead) {
        if (other === tx) continue;
        if (other === start) return true;
        if (!seen.has(other)) {
          seen.add(other);
          next.push(other);
        }
      }
    }
    return false;
  }

  /** Gives back the locks a transaction took after its first `keep`, and wakes who waits for them. */
  release(tx: Transaction, keep: number): void {
    const given = tx.locks.splice(keep);
    for (const { key, mode } of given) {
      const held = this.#held.get(key) ?? [];
      const i = held.findIndex((lock) => lock.tx === tx && lock.mode === mode);
      if (i !== -1) held.splice(i, 1);
      if (held.length === 0) this.#held.delete(key);
      // A stronger lock takes the place of the one before: the last one says what is waited for.
      if (keep > 0 && given.findLast((lock) => lock.key === key)?.merged === true) {
        for (const waiting of this.#waiting.get(key) ?? []) {
          if (CONFLICTS[waiting.mode].includes(mode)) waiting.until = tx;
        }
      }
      this.#wake(key);
    }
    if (keep > 0) return;
    for (const [key, queue] of [...this.#waiting]) {
      const own = queue.filter((waiting) => waiting.until === tx);
      for (const waiting of own) waiting.until = undefined;
      if (own.length > 0) this.#wake(key);
    }
  }

  /**
   * Whether it waits behind another that waits for the same row: when their locks conflict, and it
   * has none there already. Who wants a stronger one waits for those that have one only, as those
   * that wait may wait for it.
   */
  #isBehind(tx: Transaction, mode: LockMode, other: Waiting, key: string): boolean {
    const holds = this.#held.get(key)?.some((held) => held.tx === tx) === true;
    return !holds && CONFLICTS[mode].includes(other.mode);
  }

  /** Gives a lock to those that wait for it and can have it, in the order they came. */
  #wake(key: string): void {
    const queue = this.#waiting.get(key);
    if (queue === undefined) return;
    let granted = false;
    const blocked: Waiting[] = [];
    for (const next of [...queue]) {
      const free = next.until === undefined && this.#free(next.tx, key, next.mode);
      if (!free || blocked.some((other) => this.#isBehind(next.tx, next.mode, other, key))) {
        blocked.push(next);
        continue;
      }
      granted = true;
      queue.splice(queue.indexOf(next), 1);
      this.#take(next.tx, key, next.mode);
      next.tx.waitsFor = undefined;
      next.grant();
    }
    if (queue.length === 0) this.#waiting.delete(key);
    // Those left wait for another transaction than before.
    else if (granted) for (const waiting of queue) waiting.watch();
  }
}

const inFailedTransaction = () =>
  new DatabaseError(
    "25P02",
    "current transaction is aborted, commands ignored until end of transaction block",
  );
