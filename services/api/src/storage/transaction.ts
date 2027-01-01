import { AsyncLocalStorage } from "node:async_hooks";
import type pg from "pg";

/*
 * The transactions of the api. One that is open belongs to whatever runs in it: an adapter given
 * the pool (through sharedPool) then works on its connection, so that a change and its audit entry,
 * each from an adapter of its own, are kept together or not at all (#696).
 */

interface Open {
  readonly pool: pg.Pool;
  readonly client: pg.PoolClient;
  ended: boolean;
}
const open = new AsyncLocalStorage<Open>();
const shared = new WeakMap<pg.Pool, pg.Pool>();
/** The pools behind those of sharedPool. */
const behind = new WeakMap<pg.Pool, pg.Pool>();

const clientOf = (pool: pg.Pool): pg.PoolClient | undefined => {
  const store = open.getStore();
  if (store === undefined || store.pool !== (behind.get(pool) ?? pool)) return undefined;
  // Work left running: its connection may serve another request by now.
  if (store.ended) throw new Error("a query after the end of its transaction");
  return store.client;
};

/** Whether the caller runs in a transaction of the pool. */
export const inOpenTransaction = (pool: pg.Pool): boolean => clientOf(pool) !== undefined;

/** The pool, whose queries run in the transaction that is open around them, when there is one. */
export function sharedPool(pool: pg.Pool): pg.Pool {
  const known = behind.has(pool) ? pool : shared.get(pool);
  if (known !== undefined) return known;
  const proxy = new Proxy(pool, {
    get(target, key) {
      const on = key === "query" ? (clientOf(target) ?? target) : target;
      const value: unknown = Reflect.get(on, key, on);
      return typeof value === "function" ? value.bind(on) : value;
    },
  });
  shared.set(pool, proxy);
  behind.set(proxy, pool);
  return proxy;
}

/**
 * Runs `work` in one transaction: that of the caller when one is open, of which a failure undoes
 * only what `work` did (a savepoint), else one of its own on a connection of the pool. What `work`
 * throws is what the caller gets, also when the connection was lost and ROLLBACK fails in turn; the
 * pool then drops that connection rather than hand it to the next request.
 */
export async function inTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const outer = clientOf(pool);
  if (outer !== undefined) {
    await outer.query("SAVEPOINT nested");
    try {
      const result = await work(outer);
      await outer.query("RELEASE SAVEPOINT nested");
      return result;
    } catch (error) {
      // Lost connection: the outer transaction fails on its own, and says so.
      await outer.query("ROLLBACK TO SAVEPOINT nested").catch(() => undefined);
      throw error;
    }
  }
  const client = await pool.connect();
  const store: Open = { pool: behind.get(pool) ?? pool, client, ended: false };
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await open
      .run(store, () => work(client))
      .finally(() => {
        store.ended = true;
      });
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollback) {
      broken = rollback as Error;
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

/** How PostgreSQL refuses a change for another made at the same moment. */
const CONCURRENT = new Set([
  "23505", // unique_violation
  "40001", // serialization_failure
  "40P01", // deadlock_detected
]);
/** Times a change is tried while others are made at the same moment. */
const ATTEMPTS = 5;

/**
 * A change refused by the database each time it was tried: by others made at the same moment, or by
 * a constraint that the service does not check first, which the log tells by its name.
 */
export class ConcurrentChange extends Error {
  override readonly name = "ConcurrentChange";
  readonly statusCode = 503;
  readonly expose = true;
  readonly retryAfterSeconds = 1;
  /** What PostgreSQL said: its code, and the constraint. */
  readonly code: string;
  constructor(cause: unknown) {
    super("The configuration is being changed by others at the same moment: try again.", { cause });
    const { code, constraint } = cause as { code?: unknown; constraint?: unknown };
    this.code = [code, constraint].filter((part) => typeof part === "string").join(" ");
  }
}

/**
 * Runs a change in one transaction, in the caller's when one is open. Two changes at the same
 * moment may each find that nothing stands in the way, such as two mappings of one name: the
 * database takes the first and refuses the second. The second is then done again, and finds what
 * the first one wrote: it answers as it would have a moment later. `work` may so run several times:
 * it reads and writes in the database only.
 */
export async function change<T>(pool: pg.Pool, work: () => Promise<T>): Promise<T> {
  // The outer change is the one done again, whole.
  if (inOpenTransaction(pool)) return work();
  for (let attempt = 1; ; attempt++) {
    try {
      return await inTransaction(pool, work);
    } catch (error) {
      if (!CONCURRENT.has(String((error as { code?: unknown }).code))) throw error;
      if (attempt === ATTEMPTS) throw new ConcurrentChange(error);
    }
    // A little apart, so that those refused together do not meet again.
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * attempt));
  }
}
