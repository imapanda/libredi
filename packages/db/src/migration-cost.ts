import type pg from "pg";
import { ALLOWED } from "./lint/allowed.ts";

/*
 * How long a migration holds a large table, as its author measured it. A statement that reads or
 * writes a whole table takes a time that grows with its rows: the reason that allows it
 * (lint/rules.ts) says `<seconds> s on <rows> rows of <table>`, which a reviewer can judge, and
 * which the runner turns into an estimate for the rows of the database it upgrades.
 */

export interface Cost {
  readonly seconds: number;
  readonly rows: number;
  readonly table: string;
}

/** The form of a measured cost, as messages show it. */
export const COST_FORM = "<seconds> s on <rows> rows of <table>";

/** The costs a reason gives: one per table, none when it has none in that form. */
export function measuredCosts(reason: string): Cost[] {
  const form =
    /(?<![\d.,])(\d+(?:\.\d+)?) s on ([1-9][\d,]*) rows of ([a-z][a-z0-9_]*\.[a-z0-9_]+)/g;
  return [...reason.matchAll(form)].map(([, seconds, rows, table]) => ({
    seconds: Number(seconds),
    rows: Number((rows ?? "").replaceAll(",", "")),
    table: table ?? "",
  }));
}

interface Measured {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/** The costs of a migration: those its comments give, or allowed.ts when it is older than them. */
export function costsOf(migration: Measured): Cost[] {
  const comments = migration.sql
    .split("\n")
    .filter((line) => /^\s*--/.test(line))
    .map((line) => line.replace(/^\s*--\s*/, "").trim())
    .join(" ");
  const own = measuredCosts(comments);
  if (own.length > 0) return own;
  const before = ALLOWED.filter((allowance) => allowance.version === migration.version);
  return before.flatMap((allowance) => measuredCosts(allowance.reason));
}

/** A large table that a migration holds while it goes through it. */
export interface Wait {
  readonly version: number;
  readonly name: string;
  readonly table: string;
  readonly rows: number;
  readonly seconds: number;
}

export const describeWait = (wait: Wait): string =>
  `${wait.version} ${wait.name}, ${Math.ceil(wait.seconds)} s on ${wait.rows.toLocaleString("en-US")} rows of ${wait.table}`;

/** How long each migration would hold the large tables of this database. */
export async function estimateWait(
  client: pg.Client,
  migrations: readonly Measured[],
): Promise<Wait[]> {
  const rowsOf = new Map<string, number>();
  const waits: Wait[] = [];
  for (const migration of migrations) {
    for (const cost of costsOf(migration)) {
      const rows = rowsOf.get(cost.table) ?? (await countRows(client, cost.table));
      rowsOf.set(cost.table, rows);
      if (rows === 0) continue;
      const { version, name } = migration;
      const seconds = (cost.seconds * rows) / cost.rows;
      waits.push({ version, name, table: cost.table, rows, seconds });
    }
  }
  return waits;
}

/**
 * The rows of a table: as PostgreSQL last estimated them, or counted when it never did (a few
 * seconds for millions). None when the table is not there yet.
 */
async function countRows(client: pg.Client, table: string): Promise<number> {
  const { rows } = await client.query<{ estimate: string; size: string }>(
    `SELECT greatest(c.reltuples, pg_stat_get_live_tuples(c.oid))::bigint AS estimate,
        pg_relation_size(c.oid) AS size
      FROM pg_class c WHERE c.oid = to_regclass($1)`,
    [table],
  );
  const found = rows[0];
  if (found === undefined || found.size === "0") return 0;
  if (Number(found.estimate) > 0) return Number(found.estimate);
  // The name has the form that measuredCosts reads: letters, digits and underscores.
  const counted = await client.query<{ rows: string }>(`SELECT count(*) AS rows FROM ${table}`);
  return Number(counted.rows[0]?.rows ?? 0);
}
