import { PartnerBusy } from "./partner-limits.ts";

/** How long a file waits for its partner's other files, as long as it would for the database's lock. */
export const TURN_WAIT_MS = 5_000;
/** The files of one partner that wait on a replica, at most: the next one is answered 503 at once. */
export const MOST_WAITING = 100;

/** Runs a wait for other files: the route gives the place of its request back meanwhile. */
export type WhileWaiting = (wait: () => Promise<void>) => Promise<void>;

/**
 * One file of a partner recorded at a time, in the order they came (#776). The database takes them
 * one at a time too (#480), but a file that waits there holds a connection of the replica's pool:
 * ten files of one partner sent together took all ten, and every other partner waited with them.
 * Here they wait without one. Each replica has its own turns: the lock still orders the replicas.
 */
export class PartnerTurns {
  readonly #waitMs: number;
  readonly #mostWaiting: number;
  /** The partners with a file being recorded, and those that wait for it, first come first. */
  readonly #waiting = new Map<string, (() => void)[]>();

  constructor(options: { waitMs?: number; mostWaiting?: number } = {}) {
    this.#waitMs = options.waitMs ?? TURN_WAIT_MS;
    this.#mostWaiting = options.mostWaiting ?? MOST_WAITING;
  }

  /**
   * Runs `work` when its turn comes, or throws PartnerBusy, having run nothing. When it has to wait,
   * it does so inside `whileWaiting`, which settles after the wait it is given: what it throws once
   * the turn has come goes to the caller, and the turn to the next file.
   */
  async run<T>(
    partner: string,
    work: () => Promise<T>,
    whileWaiting: WhileWaiting = (wait) => wait(),
  ): Promise<T> {
    let hasTurn = false;
    const turn = async () => {
      await this.#turn(partner);
      hasTurn = true;
    };
    try {
      await (this.#waiting.has(partner) ? whileWaiting(turn) : turn());
      return await work();
    } finally {
      if (hasTurn) this.#next(partner);
    }
  }

  #next(partner: string): void {
    const next = this.#waiting.get(partner)?.shift();
    if (next === undefined) this.#waiting.delete(partner);
    else next();
  }

  #turn(partner: string): Promise<void> {
    const waiting = this.#waiting.get(partner);
    if (waiting === undefined) {
      this.#waiting.set(partner, []);
      return Promise.resolve();
    }
    const busy = () =>
      new PartnerBusy("Other files of the partner are being recorded. Retry in a moment.");
    if (waiting.length >= this.#mostWaiting) return Promise.reject(busy());
    return new Promise((resolve, reject) => {
      const start = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(start), 1);
        reject(busy());
      }, this.#waitMs);
      waiting.push(start);
    });
  }
}
