import { errorDetails, errorFields } from "@libredi/service-kit";
import type pg from "pg";

export type Log = (entry: Record<string, unknown>) => void;

/** The channel pgmq notifies when a job is sent to `queue` (enable_notify_insert, migration 0013). */
export const insertChannel = (queue: string) => `pgmq.q_${queue}.INSERT`;

/**
 * Wakes the consumer of a queue as soon as a job is sent, rather than at its next poll: a LISTEN on
 * the queue's notifications, on a connection of its own. Polling stays as the fallback: while
 * listening, an empty queue is read again every `safetyMs` at the latest; when the connection is
 * lost, every `idleMs` (the usual poll) until it is back.
 *
 * A notification that comes while the consumer is busy is kept, so that its next wait returns at
 * once: no job sent between a read and the wait that follows is left for the next poll. pgmq
 * notifies at most once per 100 ms per queue (migration 0013); after a notification, the first
 * wait lasts `catchUpMs` (100 ms) only, to read the jobs that came in that interval unnotified.
 */
export class Wakeup {
  readonly #connect: () => Promise<pg.Client>;
  readonly #channel: string;
  readonly #log: Log;
  readonly #safetyMs: number;
  readonly #reconnectMs: number;
  readonly #catchUpMs: number;
  #catchUp = false;
  #client: pg.Client | undefined;
  #listening = false;
  #pending = false;
  #closed = false;
  #retry: ReturnType<typeof setTimeout> | undefined;
  readonly #waiters = new Set<() => void>();

  constructor(
    connect: () => Promise<pg.Client>,
    queue: string,
    log: Log,
    options: { safetyMs?: number; reconnectMs?: number; catchUpMs?: number } = {},
  ) {
    this.#connect = connect;
    this.#channel = insertChannel(queue);
    this.#log = log;
    this.#safetyMs = options.safetyMs ?? 10_000;
    this.#reconnectMs = options.reconnectMs ?? 1_000;
    this.#catchUpMs = options.catchUpMs ?? 100;
  }

  /** Whether notifications are being received; polling alone otherwise. */
  get listening(): boolean {
    return this.#listening;
  }

  /** Starts listening. A failure is not thrown: the consumer polls until a retry succeeds. */
  async start(): Promise<void> {
    if (this.#closed) return;
    let client: pg.Client | undefined;
    try {
      client = await this.#connect();
      const current = client;
      current.on("notification", (message) => {
        if (message.channel === this.#channel) this.#wake();
      });
      const lost = (error?: unknown) => {
        if (this.#client !== current) return;
        this.#client = undefined;
        this.#listening = false;
        current.end().catch(() => undefined);
        if (this.#closed) return;
        this.#log({
          level: "warn",
          msg: "notifications lost: polling until they are back",
          channel: this.#channel,
          ...(error === undefined ? {} : errorFields(error)),
        });
        if (error !== undefined) {
          this.#log({ level: "debug", msg: "notifications lost", ...errorDetails(error) });
        }
        this.#retry = setTimeout(() => void this.start(), this.#reconnectMs);
      };
      current.on("error", lost);
      current.on("end", () => lost());
      await current.query(`LISTEN "${this.#channel.replaceAll('"', '""')}"`);
      this.#client = current;
      this.#listening = true;
      // A job sent while no one listened: read the queue once more.
      this.#wake();
    } catch (error) {
      client?.end().catch(() => undefined);
      if (this.#closed) return;
      this.#log({
        level: "warn",
        msg: "cannot listen for jobs: polling",
        channel: this.#channel,
        ...errorFields(error),
      });
      this.#log({ level: "debug", msg: "cannot listen for jobs", ...errorDetails(error) });
      this.#retry = setTimeout(() => void this.start(), this.#reconnectMs);
    }
  }

  #wake(): void {
    // pgmq notifies at most once per throttle interval (migration 0013): a job sent just after
    // this notification sends none, so the next wait is short, once.
    this.#catchUp = true;
    if (this.#waiters.size === 0) {
      this.#pending = true;
      return;
    }
    for (const done of [...this.#waiters]) done();
  }

  /** The `wait` of `consume`: until a job is sent, `signal` is aborted, or the poll is due. */
  readonly wait = (idleMs: number, signal: AbortSignal): Promise<void> => {
    if (this.#pending || signal.aborted) {
      this.#pending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#waiters.delete(done);
        signal.removeEventListener("abort", done);
        this.#pending = false;
        resolve();
      };
      const timeout = !this.#listening ? idleMs : this.#catchUp ? this.#catchUpMs : this.#safetyMs;
      this.#catchUp = false;
      const timer = setTimeout(done, timeout);
      this.#waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  };

  /** Stops listening, and ends any wait. */
  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#retry);
    for (const done of [...this.#waiters]) done();
    const client = this.#client;
    this.#client = undefined;
    this.#listening = false;
    await client?.end().catch(() => undefined);
  }
}
