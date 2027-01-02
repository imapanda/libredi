import { COST_FORM } from "../migration-cost.ts";

/** The longest a migration may wait for a lock: everything that uses the table waits behind it. */
export const LONGEST_LOCK_TIMEOUT_MS = 10_000;

/** A time measured on fewer rows says little about millions of them. */
export const FEWEST_ROWS = 100_000;

/** What each rule refuses, and what to do instead. */
export const RULES = {
  "large-index":
    "reads the whole table while every write of it waits: say how long it takes on 2,000,000 messages, with the services stopped",
  "table-rewrite":
    "writes the whole table again while every query of it waits: add a nullable column, or one with a constant default, and fill it in batches from the worker",
  "one-step-constraint":
    "reads the whole table while every query of it waits: add the constraint NOT VALID, then VALIDATE CONSTRAINT in a later migration, which lets reads and writes go on",
  "large-data-change":
    "reads or changes the rows of a large table in the migration's transaction: let the worker do it in batches",
  "lock-timeout": `waits for a lock longer than ${LONGEST_LOCK_TIMEOUT_MS / 1000} s, and every query of the table waits behind it: the runner already sets a shorter limit for each migration`,
  "outside-transaction":
    "cannot run in the transaction of the migration, or ends it: the migration could then be half applied",
  "definer-search-path":
    "runs with its owner's rights on names its caller can choose: SET search_path = pg_catalog, pg_temp, with pg_temp last",
  "excess-grant":
    "gives more than a service's own work takes (0032_least_privilege.sql): a service uses the tables of its own schema, and the functions and queues made for it",
  "contract-step":
    "takes away what the previous release may still use: stop using it in one release, take it away in the next (docs/upgrades.md)",
  "unchecked-sql": "runs SQL that the linter cannot read: say what it does",
  syntax: "is what PostgreSQL 18 answers to it",
  allowance: `allows nothing in the statement below it: write \`-- lint: allow <rule>: <reason>\` for a rule that finds something there and, when it is about a large table, give the time it takes on ${FEWEST_ROWS.toLocaleString("en-US")} rows or more, "${COST_FORM}"`,
} as const;

export type Rule = keyof typeof RULES;

export interface Finding {
  readonly version: number;
  readonly migration: string;
  readonly line: number;
  readonly rule: Rule;
  /** What it is about: a table, an index, a function. */
  readonly object: string;
  /** The large table the statement reads or writes whole, when it does: the reason times it. */
  readonly table?: string;
  /** Why the author, or allowed.ts, says it is safe. Absent: the migration is refused. */
  readonly allowed?: string;
}

/** A finding in one line, as a compiler writes its errors. */
export function describeFinding(finding: Finding): string {
  const file = `${String(finding.version).padStart(4, "0")}_${finding.migration}.sql`;
  return `${file}:${finding.line} ${finding.rule}: ${finding.object} ${RULES[finding.rule]}`;
}

/** What a statement gives, before it has its place in a file and its reason. */
export type Found = Pick<Finding, "rule" | "object" | "table">;
