import type pg from "pg";

/*
 * What a statement really does to the tables of the services, read from PostgreSQL inside the
 * transaction that runs it. The linter reads the text of a migration; this watches its effects,
 * those of the SQL it builds at run time and of the functions it calls included.
 */

export interface Observation {
  /** The tables written again, file and all. */
  readonly rewritten: readonly string[];
  /**
   * The tables read from the first row to the last, but for a VALIDATE CONSTRAINT alone, which
   * lets the services read and write meanwhile.
   */
  readonly readWhole: readonly string[];
  /** Of the two above, those that no service could write, or even read, meanwhile. */
  readonly blocked: readonly string[];
}

const SCHEMAS = ["api", "worker", "connectors", "pgmq"];

/**
 * The mode of VALIDATE CONSTRAINT on its table, and on the one a foreign key refers to: neither
 * stops a service.
 */
const VALIDATING = "ShareUpdateExclusiveLock";
const REFERRED_TO = "RowShareLock";

/** The modes that stop the writes of a table, or its reads too. */
const BLOCKING: ReadonlySet<string> = new Set([
  "ShareLock",
  "ShareRowExclusiveLock",
  "ExclusiveLock",
  "AccessExclusiveLock",
]);

interface TableRow {
  oid: number;
  name: string;
  file: string;
  scans: string;
  locks: string[];
}

/**
 * The tables there now. `scans` counts the sequential scans since the start of the session's
 * statistics, which may be older than the transaction: compare two readings. A scan counts on an
 * empty table too, so no row is needed to see one.
 */
async function tables(client: pg.Client): Promise<Map<number, TableRow>> {
  const { rows } = await client.query<TableRow>(
    `SELECT c.oid::integer AS oid, n.nspname || '.' || c.relname AS name,
        pg_relation_filenode(c.oid)::text AS file, pg_stat_get_xact_numscans(c.oid)::text AS scans,
        ARRAY(SELECT l.mode FROM pg_locks l WHERE l.pid = pg_backend_pid() AND l.granted
          AND l.relation = c.oid) AS locks
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND n.nspname = ANY($1)`,
    [SCHEMAS],
  );
  return new Map(rows.map((row) => [row.oid, row]));
}

/**
 * Runs `sql` in the transaction open on `client`, and says what it did to the tables that were
 * there before it. The transaction stays open.
 */
export async function observe(client: pg.Client, sql: string): Promise<Observation> {
  const before = await tables(client);
  await client.query(sql);
  const after = await tables(client);
  const validates = [...after.values()].some((table) => table.locks.includes(VALIDATING));
  const rewritten: string[] = [];
  const readWhole: string[] = [];
  const blocked: string[] = [];
  for (const [oid, was] of before) {
    const is = after.get(oid);
    if (is === undefined) continue;
    const isBlocked = is.locks.some((mode) => BLOCKING.has(mode));
    const isValidated =
      !isBlocked &&
      (is.locks.includes(VALIDATING) || (validates && is.locks.includes(REFERRED_TO)));
    const isRewritten = is.file !== was.file;
    const isRead = Number(is.scans) > Number(was.scans) && !isValidated;
    if (isRewritten) rewritten.push(was.name);
    if (isRead) readWhole.push(was.name);
    if ((isRewritten || isRead) && isBlocked) blocked.push(was.name);
  }
  return { rewritten, readWhole, blocked };
}
