import type pg from "pg";
import {
  AUDIT_ACTIONS,
  type AuditDetails,
  type AuditEntry,
  type AuditLog,
  type AuditPage,
  type AuditQuery,
  type NewAuditEntry,
  UnknownAuditCursor,
} from "../audit/log.ts";
import { TOKEN_ENVIRONMENTS } from "../auth/roles.ts";

/*
 * The audit log on api.audit_log (migration 0005), which the api's role may only add to and read
 * (#468): it survives restarts and upgrades, and every replica writes to and reads the same one.
 *
 * A row of the table has who (actor_kind, actor), what (action), on what (entity_type, entity_id),
 * where (environment_id) and when (at). What the api records besides (the name and the role of the
 * token, the channel, the outcome, the details) is in the row's `details`, under `recordedBy: "api"`.
 * The database functions write rows of their own (a replay, a late delivery, ADR 12): kept in the
 * table as evidence, they are not served here, as the contract of `GET /audit` does not have them.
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

/** What the table holds: 1 to 64 characters for what an entry is about. */
const clip = (text: string) => (text === "" ? "-" : text.slice(0, 64));
const CURSOR = /^[1-9][0-9]{0,18}$/;

const entryOf = (row: Row): AuditEntry => ({
  id: row.id,
  at: row.at,
  tokenId: row.actor,
  tokenName: row.details.tokenName,
  role: row.details.role,
  via: row.details.via,
  action: row.action as AuditEntry["action"],
  // The key the api recorded, also when the environment is not (or no longer) in the table.
  environment: row.environment ?? row.details.environment,
  targetType: row.entity_type,
  targetId: row.entity_id,
  outcome: row.details.outcome,
  details: row.details.details,
});

const SELECT = `SELECT a.id::text AS id, a.at, e.key AS environment, a.actor, a.action, a.entity_type,
    a.entity_id, a.details
  FROM api.audit_log a LEFT JOIN api.environments e ON e.id = a.environment_id`;

export class PgAuditLog implements AuditLog {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async record(entry: NewAuditEntry): Promise<AuditEntry> {
    const details = {
      recordedBy: "api",
      environment: entry.environment,
      tokenName: entry.tokenName,
      role: entry.role,
      via: entry.via,
      outcome: entry.outcome,
      details: entry.details,
    };
    const { rows } = await this.#pool.query<{ id: string; at: Date }>(
      `INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
        VALUES ((SELECT id FROM api.environments WHERE key = $1), 'token', $2, $3, $4, $5, $6::jsonb)
        RETURNING id::text AS id, at`,
      [
        entry.environment,
        entry.tokenId,
        entry.action,
        clip(entry.targetType),
        clip(entry.targetId),
        JSON.stringify(details),
      ],
    );
    const row = rows[0];
    if (row === undefined) throw new Error("the audit entry was not recorded");
    return {
      ...entry,
      targetType: clip(entry.targetType),
      targetId: clip(entry.targetId),
      id: row.id,
      at: row.at,
    };
  }

  /**
   * Newest first. Who sees what (#274, #149): an entry of an environment, a reader that has it; an
   * entry of a token, one that has every environment of that token, as the list of tokens does; an
   * MCP call that named no environment (a message read by its id), one that has every environment;
   * the others (mappings, which belong to none), every admin.
   */
  async list(query: AuditQuery): Promise<AuditPage> {
    if (query.cursor !== undefined) {
      const known =
        CURSOR.test(query.cursor) &&
        (
          await this.#pool.query(
            "SELECT 1 FROM api.audit_log WHERE id = $1::bigint AND details->>'recordedBy' = 'api'",
            [query.cursor],
          )
        ).rowCount === 1;
      if (!known) {
        throw new UnknownAuditCursor("The cursor is not an entry of the audit log: start over.");
      }
    }
    const visible = query.visibleEnvironments;
    const everyEnvironment =
      visible === undefined || TOKEN_ENVIRONMENTS.every((key) => visible.includes(key));
    const values: unknown[] = [
      [...AUDIT_ACTIONS],
      query.action ?? null,
      query.tokenId ?? null,
      query.environment ?? null,
      query.via ?? null,
      query.cursor ?? null,
      visible === undefined ? null : [...visible],
      everyEnvironment,
      query.limit + 1,
    ];
    const { rows } = await this.#pool.query<Row>(
      `SELECT * FROM (${SELECT}) a
        WHERE a.details->>'recordedBy' = 'api'
          AND a.action = ANY($1::text[])
          AND ($2::text IS NULL OR a.action = $2)
          AND ($3::text IS NULL OR a.actor = $3)
          AND ($4::text IS NULL OR coalesce(a.environment, a.details->>'environment') = $4)
          AND ($5::text IS NULL OR a.details->>'via' = $5)
          AND ($6::text IS NULL OR a.id::bigint < $6::bigint)
          AND ($7::text[] IS NULL OR CASE
            WHEN coalesce(a.environment, a.details->>'environment') IS NOT NULL
              THEN coalesce(a.environment, a.details->>'environment') = ANY($7::text[])
            WHEN jsonb_typeof(a.details->'details'->'environments') = 'array'
              THEN NOT EXISTS (
                SELECT FROM jsonb_array_elements_text(a.details->'details'->'environments') t(key)
                WHERE t.key <> ALL($7::text[]))
            WHEN a.action = 'mcp.call' THEN $8::boolean
            ELSE true
          END)
        ORDER BY a.id::bigint DESC
        LIMIT $9`,
      values,
    );
    const items = rows.slice(0, query.limit).map(entryOf);
    return {
      items,
      nextCursor: rows.length > query.limit ? ((items.at(-1) as AuditEntry).id ?? null) : null,
    };
  }
}
