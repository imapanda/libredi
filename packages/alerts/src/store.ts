/**
 * Remembers which alerts were sent, so each goes once per incident and channel, even with many
 * worker replicas finding the same incident at the same time. The worker's store is a table of
 * PostgreSQL (one row per incident and channel, claimed with `INSERT ... ON CONFLICT DO NOTHING`
 * or `FOR UPDATE SKIP LOCKED`); `MemoryAlertStore` is the same rules in memory.
 */
export interface AlertStore {
  /**
   * Takes the right to send the alert `key`: true for one caller only, until it is
   * {@link AlertStore.sent} or {@link AlertStore.failed}. After a failure, true again for one
   * caller once `retryAfterMs` has passed. Never true again once sent.
   */
  claim(key: string, now: Date, retryAfterMs: number): Promise<boolean>;
  /** The alert went: it is never sent again. */
  sent(key: string, now: Date): Promise<void>;
  /** The alert did not go: it may be claimed again after the retry delay. */
  failed(key: string, now: Date, reason: string): Promise<void>;
}

type Entry =
  | { readonly status: "sending"; readonly at: number }
  | { readonly status: "sent"; readonly at: number }
  | { readonly status: "failed"; readonly at: number; readonly reason: string };

export class MemoryAlertStore implements AlertStore {
  readonly entries = new Map<string, Entry>();
  /** A claim not settled after this long (a replica that died while sending) can be taken again. */
  readonly #leaseMs: number;

  constructor(options: { leaseMs?: number } = {}) {
    this.#leaseMs = options.leaseMs ?? 5 * 60_000;
  }

  async claim(key: string, now: Date, retryAfterMs: number): Promise<boolean> {
    const entry = this.entries.get(key);
    const at = now.getTime();
    const free =
      entry === undefined ||
      (entry.status === "failed" && at - entry.at >= retryAfterMs) ||
      (entry.status === "sending" && at - entry.at >= this.#leaseMs);
    if (free) this.entries.set(key, { status: "sending", at });
    return free;
  }

  async sent(key: string, now: Date): Promise<void> {
    this.entries.set(key, { status: "sent", at: now.getTime() });
  }

  async failed(key: string, now: Date, reason: string): Promise<void> {
    if (this.entries.get(key)?.status === "sent") return;
    this.entries.set(key, { status: "failed", at: now.getTime(), reason });
  }
}
