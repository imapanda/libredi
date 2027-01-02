/**
 * Usage metering (#177), reduced to what the pilot and ADR 10 §7 ("cost for 1,000 messages") need:
 * counters per environment, day (UTC) and direction. Counters only: no partner, no file name, no
 * content. It measures; billing and a hosted offer are the founder's decisions.
 */

export type UsageDirection = "inbound" | "outbound";

/** What happened, to add to the counters of its day, environment and direction. */
export interface UsageEvent {
  readonly environment: string;
  readonly direction: UsageDirection;
  readonly at: Date;
  /** Files received (originals). */
  readonly received?: number;
  /** Files received again, recorded as duplicates and not processed. */
  readonly duplicates?: number;
  readonly delivered?: number;
  readonly failed?: number;
  /** Bytes written to the archive (a duplicate writes none: the archive holds its bytes). */
  readonly archivedBytes?: number;
  /** Time spent translating, and the number of translations it covers. */
  readonly translationMs?: number;
  readonly translations?: number;
}

export interface UsageCounters {
  readonly received: number;
  readonly duplicates: number;
  readonly delivered: number;
  readonly failed: number;
  readonly archivedBytes: number;
  readonly translationMs: number;
  readonly translations: number;
}

export interface UsageRow extends UsageCounters {
  /** The day, UTC, `YYYY-MM-DD`. */
  readonly day: string;
  readonly environment: string;
  readonly direction: UsageDirection;
}

export const ZERO: UsageCounters = {
  received: 0,
  duplicates: 0,
  delivered: 0,
  failed: 0,
  archivedBytes: 0,
  translationMs: 0,
  translations: 0,
};
const COUNTERS = Object.keys(ZERO) as (keyof UsageCounters)[];

export function addCounters(a: UsageCounters, b: Partial<UsageCounters>): UsageCounters {
  return Object.fromEntries(
    COUNTERS.map((name) => [name, a[name] + (b[name] ?? 0)]),
  ) as unknown as UsageCounters;
}

/** Where the counters are read: the messages of the database (storage/usage.ts), or a meter. */
export interface UsageReader {
  /** The rows of some environments, of the days from `from` to `to` included, in order. */
  report(from: string, to: string, environments: readonly string[]): Promise<UsageRow[]>;
}

/** Counters fed as files come in, for an api without a database. */
export interface UsageMeter extends UsageReader {
  add(event: UsageEvent): Promise<void>;
}

export const DAY_MS = 24 * 60 * 60 * 1000;
export const dayOf = (at: Date) => at.toISOString().slice(0, 10);
/** The moment a day (`YYYY-MM-DD`) starts, in UTC, and the one it ends. */
export const dayStart = (day: string) => new Date(`${day}T00:00:00.000Z`);
export const nextDay = (day: string) => new Date(dayStart(day).getTime() + DAY_MS);

export class MemoryUsageMeter implements UsageMeter {
  readonly #rows = new Map<string, UsageRow>();

  async add(event: UsageEvent): Promise<void> {
    const day = dayOf(event.at);
    const key = `${day}|${event.environment}|${event.direction}`;
    const before = this.#rows.get(key) ?? {
      day,
      environment: event.environment,
      direction: event.direction,
      ...ZERO,
    };
    this.#rows.set(key, { ...before, ...addCounters(before, event) });
  }

  async report(from: string, to: string, environments: readonly string[]): Promise<UsageRow[]> {
    return [...this.#rows.values()]
      .filter((row) => row.day >= from && row.day <= to && environments.includes(row.environment))
      .sort(
        (a, b) =>
          a.day.localeCompare(b.day) ||
          a.environment.localeCompare(b.environment) ||
          a.direction.localeCompare(b.direction),
      );
  }
}
