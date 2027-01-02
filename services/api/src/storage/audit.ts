import type pg from "pg";
import {
  AUDIT_ACTIONS,
  type AuditDetails,
  type AuditEntry,
  type AuditLog,
  type AuditPage,
  type AuditQuery,
  type NewAuditEntry,
  TOKEN_ACTIONS,
  UnknownAuditCursor,
} from "../audit/log.ts";
import { TOKEN_ENVIRONMENTS } from "../auth/roles.ts";
import { change, inOpenTransaction, inTransaction, sharedPool } from "./transaction.ts";

/*
 * The audit log on api.audit_log (migration 0005), which the api's role may only add to and read
 * (#468): it survives restarts and upgrades, and every replica writes to and reads the same one.
 *
 * A row of the table has who (actor_kind, actor), what (action), on what (entity_type, entity_id),
 * where (environment_id) and when (at). What the api records besides (the name and the role of the
 * token, the channel, the outcome, the details) is in the row's `details`, under `recordedBy: "api"`.
 * The database functions write rows of their own (a replay, a late delivery, ADR 12): kept in the
 * table as evidence, they are not served here, as the contract of `GET /audit` does not have them.
 *
 * Ids are given when a row is inserted, not when it is committed: a reader that pages backwards
 * while entries are added may miss one committed late with a lower id; the first page always has it.
 */

interface Row {
  id: string;
  at: Date;
  environment: string | null;
  actor: string;
  action: string;
  entity_type: string;
  entity_id: string;
  details: {
    recordedBy: "api";
    environment: string | null;
    tokenName: string;
    role: AuditEntry["role"];
    via: AuditEntry["via"];
    outcome: AuditEntry["outcome"];
    details: AuditDetails;
  };
}

/** The largest details kept, in bytes of JSON: past it, the details are replaced by a mark. */
export const MAX_DETAILS_BYTES = 16_384;
const CURSOR = /^[1-9][0-9]{0,17}$/;

/**
 * Text PostgreSQL keeps as it is: a NUL and a lone surrogate, which jsonb and text refuse, become
 * U+FFFD. Without this, a caller who put one in an argument would make its entry fail to record.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a NUL is what PostgreSQL refuses
const REFUSED = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

function storable(text: string): string {
  return text.replace(REFUSED, "\ufffd");
}

function storableDetails(value: unknown): unknown {
  if (typeof value === "string") return storable(value);
  if (Array.isArray(value)) return value.map(storableDetails);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [storable(key), storableDetails(item)]),
    );
  }
  return value;
}

/** What the table holds: 1 to 64 characters for what an entry is about. */
const clip = (text: string) => (text === "" ? "-" : storable(text).slice(0, 64));

const entryOf = (row: Row): AuditEntry => ({
  id: row.id,
  at: row.at,
  tokenId: row.actor,
  tokenName: row.details.tokenName,
  role: row.details.role,
  via: row.details.via,
  action: row.action as AuditEntry["action"],
  environment: row.environment ?? row.details.environment,
  targetType: row.entity_type,
  targetId: row.entity_id,
  outcome: row.details.outcome,
  details: row.details.details,
});

/**
 * Whether a reader sees an entry `a` of the environment `e`, as visibleTo of audit/log.ts says it:
 * `environments` are those of its token (null: all), `every` whether it has them all, and
 * `tokenActions` the actions on tokens, which name their environments.
 */
const visible = (environments: string, every: string, tokenActions: string) =>
  `(${environments}::text[] IS NULL OR CASE
      WHEN coalesce(e.key, a.details->>'environment') IS NOT NULL
        THEN coalesce(e.key, a.details->>'environment') = ANY(${environments}::text[])
      WHEN a.action = ANY(${tokenActions}::text[])
        AND jsonb_typeof(a.details->'details'->'environments') = 'array'
        THEN NOT EXISTS (
          SELECT FROM jsonb_array_elements_text(a.details->'details'->'environments') t(key)
          WHERE t.key <> ALL(${environments}::text[]))
      WHEN a.action = 'mcp.call' THEN ${every}::boolean
      ELSE true
    END)`;

/** Whether PostgreSQL refused a row for what it holds: a value, a constraint, a size. */
const refusesTheData = (error: unknown): boolean =>
  /^(22|23|54)/.test(String((error as { code?: unknown } | null)?.code));

export class PgAuditLog implements AuditLog {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = sharedPool(pool);
  }

  atomically<T>(work: () => Promise<T>): Promise<T> {
    return change(this.#pool, work);
  }

  async record(entry: NewAuditEntry): Promise<AuditEntry> {
    // An environment that is not one is no environment: a call that named "zzz" must not hide its
    // entry from every admin. What it asked for is kept in the details.
    const known =
      entry.environment !== null &&
      (TOKEN_ENVIRONMENTS as readonly string[]).includes(entry.environment);
    const asked =
      known || entry.environment === null ? {} : { environmentAsked: entry.environment };
    let details = storableDetails({ ...entry.details, ...asked }) as AuditDetails;
    if (Buffer.byteLength(JSON.stringify(details)) > MAX_DETAILS_BYTES) {
      details = { truncated: true };
    }
    const saved: NewAuditEntry = {
      ...entry,
      tokenId: storable(entry.tokenId).slice(0, 200) || "-",
      tokenName: storable(entry.tokenName),
      environment: known ? entry.environment : null,
      targetType: clip(entry.targetType),
      targetId: clip(entry.targetId),
      details,
    };
    // In the transaction of a change, a refused insertion is undone alone, and the next one tried.
    const alone = <T>(work: () => Promise<T>) =>
      inOpenTransaction(this.#pool) ? inTransaction(this.#pool, work) : work();
    const insert = (row: NewAuditEntry) =>
      this.#pool.query<{ id: string; at: Date }>(
        `INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
          VALUES ((SELECT id FROM api.environments WHERE key = $1), 'token', $2, $3, $4, $5, $6::jsonb)
          RETURNING id::text AS id, at`,
        [
          row.environment,
          row.tokenId,
          row.action,
          row.targetType,
          row.targetId,
          JSON.stringify({
            recordedBy: "api",
            environment: row.environment,
            tokenName: row.tokenName,
            role: row.role,
            via: row.via,
            outcome: row.outcome,
            details: row.details,
          }),
        ],
      );
    let rows: { id: string; at: Date }[];
    let kept = saved;
    try {
      ({ rows } = await alone(() => insert(saved)));
    } catch (error) {
      // Whatever the database refused in what was recorded, who did what stays: the entry again,
      // with its details replaced by a mark. Only a database that refuses this too fails the entry.
      if (refusesTheData(error)) kept = { ...saved, details: { dropped: true } };
      // For another reason (a lock, a timeout), the change is made again whole, or not at all.
      else if (inOpenTransaction(this.#pool)) throw error;
      ({ rows } = await insert(kept));
    }
    const row = rows[0];
    if (row === undefined) throw new Error("the audit entry was not recorded");
    return { ...kept, id: row.id, at: row.at };
  }

  /**
   * Newest first, a page at a time by the primary key. Who sees what (#274, #149): an entry of an
   * environment, a reader that has it; an entry of a token, one that has every environment of that
   * token, as the list of tokens does; an MCP call recorded under no environment (one that named
   * none, or one the token does not have, by a token of several environments: audit/mcp.ts), one
   * that has every environment; the others (partners, mappings: none or their own environment),
   * every admin.
   */
  async list(query: AuditQuery): Promise<AuditPage> {
    const allowed = query.visibleEnvironments;
    const everyEnvironment =
      allowed === undefined || TOKEN_ENVIRONMENTS.every((key) => allowed.includes(key));
    const seen = allowed === undefined ? null : [...allowed];
    if (query.cursor !== undefined) {
      // An entry the reader does not see is no cursor of its: the answer does not tell it is there.
      const known =
        CURSOR.test(query.cursor) &&
        (
          await this.#pool.query(
            `SELECT 1 FROM api.audit_log a LEFT JOIN api.environments e ON e.id = a.environment_id
              WHERE a.id = $1::bigint AND a.details->>'recordedBy' = 'api'
                AND a.action = ANY($5::text[]) AND ${visible("$2", "$3", "$4")}`,
            [query.cursor, seen, everyEnvironment, [...TOKEN_ACTIONS], [...AUDIT_ACTIONS]],
          )
        ).rowCount === 1;
      if (!known) {
        throw new UnknownAuditCursor("The cursor is not an entry of the audit log: start over.");
      }
    }
    // Each filter has an index in the order of the ids (migration 0039), which stops at the end of
    // the page. Of some environments only, the entries of each are read apart, and those of none,
    // then merged: in one read, a quiet environment would be looked for among the entries of all.
    // Their ids are read first, not in the query: PostgreSQL then knows how few entries each has.
    const wanted =
      query.environment !== undefined
        ? [query.environment]
        : everyEnvironment
          ? undefined
          : [...allowed];
    const environments =
      wanted === undefined
        ? undefined
        : (
            await this.#pool.query<{ id: number }>(
              "SELECT id FROM api.environments WHERE key = ANY($1::text[])",
              [wanted],
            )
          ).rows.map((row) => row.id);
    const page = (among: string) =>
      `SELECT a.id, a.at, coalesce(e.key, a.details->>'environment') AS environment,
          a.actor, a.action, a.entity_type, a.entity_id, a.details
        FROM api.audit_log a LEFT JOIN api.environments e ON e.id = a.environment_id
        WHERE ${among} a.details->>'recordedBy' = 'api'
          AND a.action = ANY($1::text[])
          AND ($2::text IS NULL OR a.action = $2)
          AND ($3::text IS NULL OR a.actor = $3)
          AND ($4::text IS NULL OR coalesce(e.key, a.details->>'environment') = $4)
          AND ($5::text IS NULL OR a.details->>'via' = $5)
          AND ($6::bigint IS NULL OR a.id < $6::bigint)
          AND ${visible("$7", "$8", "$10")}
        ORDER BY a.id DESC
        LIMIT $9`;
    const pages =
      environments === undefined
        ? [page("")]
        : [
            ...environments.map((_, index) =>
              page(`a.environment_id = $${11 + index}::smallint AND`),
            ),
            page("a.environment_id IS NULL AND"),
          ];
    const { rows } = await this.#pool.query<Row>(
      `SELECT p.id::text AS id, p.at, p.environment, p.actor, p.action, p.entity_type, p.entity_id,
          p.details
        FROM (${pages.map((sql) => `(${sql})`).join(" UNION ALL ")}) p
        ORDER BY p.id DESC
        LIMIT $9`,
      [
        [...AUDIT_ACTIONS],
        query.action ?? null,
        query.tokenId ?? null,
        query.environment ?? null,
        query.via ?? null,
        query.cursor ?? null,
        seen,
        everyEnvironment,
        query.limit + 1,
        [...TOKEN_ACTIONS],
        ...(environments ?? []),
      ],
    );
    const items = rows.slice(0, query.limit).map(entryOf);
    return {
      items,
      nextCursor: rows.length > query.limit ? ((items.at(-1) as AuditEntry).id ?? null) : null,
    };
  }
}
