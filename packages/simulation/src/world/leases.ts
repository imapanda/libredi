import { HarnessError, type SimProcess, type Simulation } from "../core/simulation.ts";

/** What the work under a lease is given. */
export interface Held {
  /** Aborted once the lease is known to be lost: another replica may have it. */
  readonly signal: AbortSignal;
  /** Asks the database whether the lease is still held: before what cannot be undone. */
  readonly confirm: () => Promise<void>;
}

/** The connection of a replica for its leases, which the server ends with all its locks. */
interface Session {
  alive: boolean;
  /** One statement at a time. */
  last: Promise<unknown>;
}

const STATEMENT_MS = 10_000;
const lost = () => new Error("the connection of the lease failed");

/**
 * The leases of the connectors (services/connectors/internal/lease): one replica does the work of a
 * name at a time. They are advisory locks of PostgreSQL, all on one connection of each replica: when
 * it ends, or the database restarts, they are free at once, all of them, and another replica may
 * take them while the work of the first goes on, until its next renewal says that they are lost.
 */
export class Leases {
  readonly #simulation: Simulation;
  /** Who holds each name, as the server knows it. */
  readonly #held = new Map<string, Session>();
  readonly #sessions = new Map<SimProcess, Session>();

  constructor(simulation: Simulation) {
    this.#simulation = simulation;
  }

  /** The database restarts: every session ends. Who held one learns it when it asks. */
  restart(): void {
    for (const session of this.#sessions.values()) this.#end(session);
  }

  #end(session: Session): void {
    session.alive = false;
    for (const [name, holder] of this.#held) if (holder === session) this.#held.delete(name);
    for (const [process, own] of this.#sessions) {
      if (own === session) this.#sessions.delete(process);
    }
  }

  #sessionOf(process: SimProcess): Session {
    let session = this.#sessions.get(process);
    if (session === undefined) {
      const opened: Session = { alive: true, last: Promise.resolve() };
      process.onExit(() => this.#end(opened));
      this.#sessions.set(process, opened);
      session = opened;
    }
    return session;
  }

  /** A statement on the session: one that fails, or has no answer, costs the session. */
  #ask(session: Session, what: string, run: () => boolean): Promise<boolean> {
    const asked = session.last.then(async () => {
      try {
        return await this.#simulation.call({
          to: "database",
          what,
          faults: ["crash", "crash-after", "lost-call", "lost-answer", "slow", "pause"],
          timeoutMs: STATEMENT_MS,
          lost,
          onLost: () => this.#end(session),
          run: () => {
            if (!session.alive) throw lost();
            return run();
          },
        });
      } catch (error) {
        this.#end(session);
        throw error;
      }
    });
    session.last = asked.catch(() => undefined);
    return asked;
  }

  /**
   * Runs `work` while this replica has the lease of a name, renewed every third of `ttlMs`; nothing
   * when another has it. An error of the work ends it, and is for the next time.
   */
  async hold(
    name: string,
    process: SimProcess,
    ttlMs: number,
    work: (held: Held) => Promise<void>,
  ): Promise<void> {
    const session = this.#sessionOf(process);
    const controller = new AbortController();
    let renewing: ReturnType<typeof setInterval> | undefined;
    let got = false;
    try {
      got = await this.#ask(session, "lease", () => {
        if (this.#held.has(name)) return false;
        this.#held.set(name, session);
        return true;
      });
      if (!got) return;
      renewing = setInterval(() => {
        this.#ask(session, "renew lease", () => true).catch((error: unknown) => {
          if (error instanceof HarnessError) this.#simulation.break(error);
          clearInterval(renewing);
          controller.abort();
        });
      }, ttlMs / 3);
      const confirm = async () => {
        await this.#ask(session, "confirm lease", () => true);
      };
      await work({ signal: controller.signal, confirm });
    } catch (error) {
      const own = error instanceof HarnessError || error instanceof TypeError;
      if (own) this.#simulation.break(error);
      this.#simulation.note(process.name, () => `${name}: ${String(error)}`);
    } finally {
      clearInterval(renewing);
      // A release that fails costs the connection, and every lease on it.
      if (got && session.alive) {
        await this.#ask(session, "release lease", () => this.#held.delete(name)).catch(() => false);
      }
    }
  }
}
