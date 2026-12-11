import type pg from "pg";

export type Log = (entry: Record<string, unknown>) => void;

/** The channel a change of configuration notifies when it commits (migration 0019). */
export const CONFIGURATION_CHANNEL = "libredi_configuration";

/**
 * Tells the worker that the configuration changed, so that it forgets the flows it keeps: a
 * LISTEN on {@link CONFIGURATION_CHANNEL}, on a connection of its own. Each time it starts
 * listening (the first time, and after the connection was lost and is back) it says so too, since
 * a change may have committed while no one listened. While it does not listen, the flows the
 * worker keeps expire on their own (StoredFlows, `maxAgeMs`).
 */
export class ConfigurationListener {
  readonly #connect: () => Promise<pg.Client>;
  readonly #changed: (cause: string) => void;
  readonly #log: Log;
  readonly #reconnectMs: number;
  #client: pg.Client | undefined;
  #closed = false;
  #retry: ReturnType<typeof setTimeout> | undefined;

  constructor(
    connect: () => Promise<pg.Client>,
    changed: (cause: string) => void,
    log: Log,
    options: { reconnectMs?: number } = {},
  ) {
    this.#connect = connect;
    this.#changed = changed;
    this.#log = log;
    this.#reconnectMs = options.reconnectMs ?? 1_000;
  }

  /** Whether changes are being heard; the flows expire on their own otherwise. */
  get listening(): boolean {
    return this.#client !== undefined;
  }

  /** Starts listening. A failure is not thrown: it is logged and tried again. */
  async start(): Promise<void> {
    if (this.#closed) return;
    let client: pg.Client | undefined;
    try {
      client = await this.#connect();
      const current = client;
      current.on("notification", (message) => {
        if (message.channel === CONFIGURATION_CHANNEL) this.#tell(message.payload ?? "");
      });
      const lost = (error?: unknown) => {
        if (this.#client !== current) return;
        this.#client = undefined;
        current.end().catch(() => undefined);
        if (this.#closed) return;
        this.#log({
          level: "warn",
          msg: "configuration changes are not heard: flows are read again every minute until they are",
          error: error === undefined ? undefined : String(error),
        });
        this.#retry = setTimeout(() => void this.start(), this.#reconnectMs);
      };
      current.on("error", lost);
      current.on("end", () => lost());
      await current.query(`LISTEN ${CONFIGURATION_CHANNEL}`);
      if (this.#closed) {
        await current.end().catch(() => undefined);
        return;
      }
      this.#client = current;
      // A change may have committed while no one listened.
      this.#tell("listening");
    } catch (error) {
      client?.end().catch(() => undefined);
      if (this.#closed) return;
      this.#log({
        level: "warn",
        msg: "cannot listen for configuration changes: flows are read again every minute",
        error: String(error),
      });
      this.#retry = setTimeout(() => void this.start(), this.#reconnectMs);
    }
  }

  /** Calls `changed`, which must not throw into the connection's events. */
  #tell(cause: string): void {
    try {
      this.#changed(cause);
    } catch (error) {
      this.#log({
        level: "error",
        msg: "a change of configuration was not applied",
        error: String(error),
      });
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#retry);
    const client = this.#client;
    this.#client = undefined;
    await client?.end().catch(() => undefined);
  }
}
