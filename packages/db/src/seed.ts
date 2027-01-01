import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { ensureEnvironments } from "./environments.ts";
import { migrate } from "./migrate.ts";

/*
 * Fills a scratch database with a year of invented traffic, through the real schema: partners and
 * flows, messages with their moves, interchanges, documents, outputs and deliveries, files of the
 * archive (their rows, not their bytes), alerts, dead letters and the audit log. It is for the
 * measures of docs/performance.md and for whoever needs large tables; no service uses it, and no
 * image has it. The SQL is in seed/functions.sql.
 *
 * It refuses a database that holds a partner or a message it did not write. The days are filled one
 * transaction each, so a run that was stopped goes on from the last day filled; the same options
 * give the same rows.
 */

const FUNCTIONS = fileURLToPath(new URL("../seed/functions.sql", import.meta.url));

/** One seeder at a time on a database. */
const SEED_LOCK = 7_230_002;
const DAY = 86_400_000;

export interface SeedOptions {
  /** Messages received over the year; those past their retention are then left out. */
  readonly messages: number;
  /** How many days they spread over. Default 365. */
  readonly days?: number;
  /** Partners in each environment. Default 200. */
  readonly partners?: number;
  /** The end of the last day: what "now" is for the data. Default: now. */
  readonly until?: Date;
  /** Another seed gives other rows. Default 1. */
  readonly seed?: number;
  /** Stop after this many milliseconds, between two days: run again to go on. Default: no limit. */
  readonly stopAfterMs?: number;
  /** Told when a day is filled. */
  readonly onDay?: (filled: number, days: number) => void;
}

export interface SeedResult {
  /** False when `stopAfterMs` stopped the run: call again with the same options. */
  readonly complete: boolean;
  /** The foreign keys with rows that refer to nothing, which a complete run must not have. */
  readonly orphans: readonly { readonly constraint: string; readonly rows: number }[];
}

export class SeedError extends Error {
  override readonly name = "SeedError";
}

/** How busy a day is: office days, a third of it on Saturdays, little on Sundays, growing by half over the year. */
function weight(at: Date, day: number, days: number): number {
  const weekday = at.getUTCDay();
  const base = weekday === 0 ? 0.1 : weekday === 6 ? 0.3 : 1;
  return base * (0.8 + (0.4 * day) / Math.max(1, days - 1));
}

/** The messages of each day, in whole sixes (see seed.fill_day), which add up to `messages`. */
export function spread(messages: number, until: Date, days: number): number[] {
  const weights = Array.from({ length: days }, (_, day) =>
    weight(new Date(until.getTime() - (days - day) * DAY), day, days),
  );
  const total = weights.reduce((sum, value) => sum + value, 0);
  const sixes = Math.floor(messages / 6);
  const counts: number[] = [];
  let given = 0;
  let reached = 0;
  for (const value of weights) {
    reached += value;
    const upTo = Math.round((sixes * reached) / total);
    counts.push((upTo - given) * 6);
    given = upTo;
  }
  counts[days - 1] = (counts[days - 1] ?? 0) + (messages - sixes * 6);
  return counts;
}

/** Writes the configuration and the list of the days, once. */
async function prepare(
  client: pg.Client,
  options: Required<Omit<SeedOptions, "stopAfterMs" | "onDay">>,
) {
  const { rows } = await client.query<{ busy: boolean }>(
    "SELECT EXISTS (SELECT FROM api.partners) OR EXISTS (SELECT FROM api.messages) AS busy",
  );
  if (rows[0]?.busy) {
    throw new SeedError(
      "the database holds partners or messages that are not the seeder's: give it a database of its own",
    );
  }
  await client.query("BEGIN");
  try {
    await client.query(await readFile(FUNCTIONS, "utf8"));
    const { messages, days, partners, until, seed } = options;
    await client.query(
      "INSERT INTO seed.run (options, seed, until, days, partners) VALUES ($1, $2, $3, $4, $5)",
      [{ messages, days, partners, seed }, seed, until, days, partners],
    );
    const counts = spread(messages, until, days);
    await client.query(
      `INSERT INTO seed.days (day, starts_at, first, messages)
        SELECT d.day, $2::timestamptz - make_interval(days => $3 - d.day::integer),
          1 + coalesce(sum(d.messages) OVER (ORDER BY d.day ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0),
          d.messages
        FROM unnest($1::integer[]) WITH ORDINALITY AS o(messages, ordinal),
          LATERAL (SELECT o.ordinal - 1 AS day, o.messages) AS d`,
      [counts, until, days],
    );
    await client.query("CALL seed.configure()");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * Migrates the database at `connection` and fills it, or goes on with a run that was stopped. The
 * role must be a superuser, as the owner of the image of infra/postgres is: the triggers and the
 * foreign keys are off while the days are filled, and the keys checked at the end.
 */
export async function seedYear(connection: string, options: SeedOptions): Promise<SeedResult> {
  const { messages, days = 365, partners = 200, seed = 1 } = options;
  for (const [name, value, min] of [
    ["messages", messages, 0],
    ["days", days, 12],
    ["partners", partners, 2],
    ["seed", seed, 0],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < min) {
      throw new SeedError(`${name} is a whole number, ${min} at least`);
    }
  }
  await migrate({ connection });
  await ensureEnvironments(connection);
  const client = new pg.Client(connection);
  await client.connect();
  try {
    const { rows: lock } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [SEED_LOCK],
    );
    if (!lock[0]?.locked) throw new SeedError("another seeder fills this database");
    const { rows: found } = await client.query("SELECT to_regnamespace('seed') AS schema");
    if (found[0]?.schema === null) {
      await prepare(client, { messages, days, partners, seed, until: options.until ?? new Date() });
    }
    const { rows: run } = await client.query<{ same: boolean; until: Date }>(
      "SELECT options = $1::jsonb AS same, until FROM seed.run",
      [{ messages, days, partners, seed }],
    );
    if (
      !run[0]?.same ||
      (options.until !== undefined && options.until.getTime() !== run[0].until.getTime())
    ) {
      throw new SeedError("the database was seeded with other options: give it a new database");
    }
    const { rows: left } = await client.query<{ day: number }>(
      "SELECT day FROM seed.days WHERE filled_at IS NULL ORDER BY day",
    );
    const started = Date.now();
    await client.query("SET session_replication_role = replica");
    await client.query("SET synchronous_commit = off");
    for (const [index, { day }] of left.entries()) {
      if (options.stopAfterMs !== undefined && Date.now() - started >= options.stopAfterMs) {
        return { complete: false, orphans: [] };
      }
      await client.query("CALL seed.fill_day($1)", [day]);
      options.onDay?.(days - left.length + index + 1, days);
    }
    await client.query("RESET session_replication_role");
    // The visibility map and the statistics that autovacuum would have made over the year.
    await client.query("VACUUM (ANALYZE)");
    const { rows: orphans } = await client.query<{ constraint_name: string; orphans: string }>(
      "SELECT constraint_name, orphans FROM seed.orphans()",
    );
    return {
      complete: true,
      orphans: orphans.map((row) => ({
        constraint: row.constraint_name,
        rows: Number(row.orphans),
      })),
    };
  } finally {
    await client.end();
  }
}
