import type { FastifyRequest } from "fastify";
import type { Role } from "../auth/roles.ts";
import { uuidv7 } from "../messages/uuid.ts";

export const AUDIT_ACTIONS = [
  "token.create",
  "token.revoke",
  "partner.create",
  "partner.update",
  "endpoint.create",
  "endpoint.update",
  "mapping.create",
  "mapping-version.create",
  "flow.create",
  "flow.update",
  "flow.promote",
  "alert-settings.save",
  "alert-settings.test",
  "mcp.tool",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];
export type AuditVia = "api" | "console" | "mcp";
export type AuditOutcome = "success" | "refused" | "error";

/** A fact about an action: a short value, or a list of names. Never a secret or a file. */
export type AuditValue = string | number | boolean | null | readonly string[];
export type AuditDetails = { readonly [name: string]: AuditValue | AuditDetails };

/** One line of the audit log: who (the token), what, on what, where, when, and how it ended. */
export interface AuditEntry {
  readonly id: string;
  readonly at: Date;
  readonly tokenId: string;
  readonly tokenName: string;
  readonly role: Role;
  readonly via: AuditVia;
  readonly action: AuditAction;
  readonly environment: string | null;
  readonly targetType: string;
  readonly targetId: string;
  readonly outcome: AuditOutcome;
  readonly details: AuditDetails;
}

export type NewAuditEntry = Omit<AuditEntry, "id" | "at">;

export interface AuditQuery {
  readonly action?: AuditAction | undefined;
  readonly tokenId?: string | undefined;
  readonly environment?: string | undefined;
  readonly via?: AuditVia | undefined;
  readonly limit: number;
  /** The id of the last entry of the previous page. */
  readonly cursor?: string | undefined;
}

export interface AuditPage {
  readonly items: readonly AuditEntry[];
  readonly nextCursor: string | null;
}

/** A cursor that is not an entry of the log (HTTP 400). */
export class UnknownAuditCursor extends Error {
  override readonly name = "UnknownAuditCursor";
  readonly statusCode = 400;
}

/**
 * Where the audit log is kept. Appended to, never changed: there is no update or delete. In
 * memory until the schema has a table for it.
 */
export interface AuditLog {
  record(entry: NewAuditEntry): Promise<AuditEntry>;
  /** Newest first. */
  list(query: AuditQuery): Promise<AuditPage>;
}

/**
 * The audit log in memory: the most recent `capacity` entries, so that a long-running api does
 * not grow without bound. Lost on restart, like the rest of the in-memory configuration.
 */
export class MemoryAuditLog implements AuditLog {
  readonly #entries: AuditEntry[] = [];
  readonly #capacity: number;
  readonly #now: () => Date;

  constructor(options: { capacity?: number; now?: () => Date } = {}) {
    this.#capacity = options.capacity ?? 10_000;
    this.#now = options.now ?? (() => new Date());
  }

  async record(entry: NewAuditEntry): Promise<AuditEntry> {
    const at = this.#now();
    const saved: AuditEntry = { ...entry, id: uuidv7(at.getTime()), at };
    this.#entries.push(saved);
    if (this.#entries.length > this.#capacity) this.#entries.shift();
    return saved;
  }

  async list(query: AuditQuery): Promise<AuditPage> {
    let start = this.#entries.length - 1;
    if (query.cursor !== undefined) {
      const index = this.#entries.findIndex((entry) => entry.id === query.cursor);
      if (index === -1) {
        throw new UnknownAuditCursor("The cursor is not an entry of the audit log: start over.");
      }
      start = index - 1;
    }
    const items: AuditEntry[] = [];
    for (let i = start; i >= 0; i--) {
      const entry = this.#entries[i] as AuditEntry;
      if (query.action !== undefined && entry.action !== query.action) continue;
      if (query.tokenId !== undefined && entry.tokenId !== query.tokenId) continue;
      if (query.environment !== undefined && entry.environment !== query.environment) continue;
      if (query.via !== undefined && entry.via !== query.via) continue;
      if (items.length === query.limit) {
        return { items, nextCursor: (items.at(-1) as AuditEntry).id };
      }
      items.push(entry);
    }
    return { items, nextCursor: null };
  }
}

/** How the request came: the console says so in a header; informative only. */
export function viaOf(request: FastifyRequest): AuditVia {
  return request.headers["libredi-client"] === "console" ? "console" : "api";
}

/**
 * Records what the caller of `request` did. A failure to record is logged, not thrown: the action
 * itself is already done.
 */
export async function audit(
  log: AuditLog,
  request: FastifyRequest,
  entry: Omit<NewAuditEntry, "tokenId" | "tokenName" | "role" | "via" | "outcome" | "details"> & {
    readonly via?: AuditVia;
    readonly outcome?: AuditOutcome;
    readonly details?: AuditDetails;
  },
): Promise<void> {
  const token = request.token;
  if (token === null) throw new Error("audited route without a token");
  try {
    await log.record({
      tokenId: token.id,
      tokenName: token.name,
      role: token.role,
      via: entry.via ?? viaOf(request),
      outcome: entry.outcome ?? "success",
      details: entry.details ?? {},
      action: entry.action,
      environment: entry.environment,
      targetType: entry.targetType,
      targetId: entry.targetId,
    });
  } catch (error) {
    request.log.error({ err: error, action: entry.action }, "audit entry not recorded");
  }
}

const MAX_ARGUMENTS = 20;
const MAX_ARGUMENT_LENGTH = 200;

/**
 * The arguments of a tool call as the log keeps them: short strings, numbers and booleans. Text
 * longer than 200 characters, objects and lists are dropped, as content could hide in them.
 */
export function shortArguments(args: { readonly [name: string]: unknown }): AuditDetails {
  const kept: Record<string, AuditValue> = {};
  for (const [name, value] of Object.entries(args).slice(0, MAX_ARGUMENTS)) {
    if (name.length > 64) continue;
    if (typeof value === "number" || typeof value === "boolean" || value === null) {
      kept[name] = value;
    } else if (typeof value === "string" && value.length <= MAX_ARGUMENT_LENGTH) {
      kept[name] = value;
    }
  }
  return kept;
}
