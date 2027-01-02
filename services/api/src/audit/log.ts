import { errorDetails, errorFields } from "@libredi/service-kit";
import type { FastifyRequest } from "fastify";
import { type Role, TOKEN_ENVIRONMENTS } from "../auth/roles.ts";
import { uuidv7 } from "../messages/uuid.ts";

export const AUDIT_ACTIONS = [
  "token.create",
  "token.revoke",
  "token.rotate",
  "partner.create",
  "partner.update",
  "partner.numbering",
  "endpoint.create",
  "endpoint.update",
  "endpoint.test",
  "endpoint-secret.set",
  "endpoint-secret.delete",
  "certificate.add",
  "certificate.promote",
  "certificate.delete",
  "mapping.create",
  "mapping.run",
  "mapping-version.create",
  "flow.create",
  "flow.update",
  "flow.promote",
  "alert-settings.save",
  "alert-settings.test",
  "sample.validate",
  "mcp.call",
  "message.replay",
  "message.resend-acknowledgement",
  "message.receive",
  "message.bulk-replay",
  "alert.acknowledge",
  "message.refused",
  "specification.ingest",
  "specification.read",
  "specification.delete",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];
/** The actions whose details name the environments of a token, which say who may read them. */
export const TOKEN_ACTIONS: readonly AuditAction[] = [
  "token.create",
  "token.revoke",
  "token.rotate",
];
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
  /**
   * The environments the reader may see: entries of another environment are left out (#274).
   * Entries without an environment (tokens, partners, mappings) are shown.
   */
  readonly visibleEnvironments?: readonly string[] | undefined;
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
  /**
   * Runs a change and the recording of its entry: on a database, both are kept or neither is
   * (#696). `work` may run several times, when another change is made at the same moment.
   */
  atomically<T>(work: () => Promise<T>): Promise<T>;
  /** Newest first. */
  list(query: AuditQuery): Promise<AuditPage>;
}

/**
 * Calls of the MCP server and files received are kept apart from changes, by action: a header
 * cannot move a change among them, and a flood of files or reads never pushes a change out.
 */
type Kind = "changes" | "mcp" | "intake";
const kindOf = (entry: AuditEntry): Kind =>
  entry.action === "mcp.call" ? "mcp" : entry.action === "message.receive" ? "intake" : "changes";

/**
 * The audit log in memory: the most recent `capacity` changes and, apart, the most recent
 * `mcpCapacity` calls of the MCP server, so that a long-running api does not grow without bound
 * and a flood of reads through MCP never pushes a change out. Lost on restart, like the rest of
 * the in-memory configuration.
 */
export class MemoryAuditLog implements AuditLog {
  readonly #entries: AuditEntry[] = [];
  readonly #capacity: number;
  readonly #mcpCapacity: number;
  readonly #intakeCapacity: number;
  readonly #count = { changes: 0, mcp: 0, intake: 0 };
  readonly #now: () => Date;

  constructor(
    options: {
      capacity?: number;
      mcpCapacity?: number;
      intakeCapacity?: number;
      now?: () => Date;
    } = {},
  ) {
    this.#capacity = options.capacity ?? 10_000;
    this.#mcpCapacity = options.mcpCapacity ?? 10_000;
    this.#intakeCapacity = options.intakeCapacity ?? 10_000;
    this.#now = options.now ?? (() => new Date());
  }

  async record(entry: NewAuditEntry): Promise<AuditEntry> {
    const at = this.#now();
    const saved: AuditEntry = { ...entry, id: uuidv7(at.getTime()), at };
    this.#entries.push(saved);
    const kind = kindOf(saved);
    this.#count[kind] += 1;
    const capacity =
      kind === "mcp"
        ? this.#mcpCapacity
        : kind === "intake"
          ? this.#intakeCapacity
          : this.#capacity;
    if (this.#count[kind] > capacity) {
      // The oldest entry of the same kind goes: the kinds never evict each other.
      const oldest = this.#entries.findIndex((other) => kindOf(other) === kind);
      this.#entries.splice(oldest, 1);
      this.#count[kind] -= 1;
    }
    return saved;
  }

  atomically<T>(work: () => Promise<T>): Promise<T> {
    return work();
  }

  async list(query: AuditQuery): Promise<AuditPage> {
    let start = this.#entries.length - 1;
    if (query.cursor !== undefined) {
      const index = this.#entries.findIndex((entry) => entry.id === query.cursor);
      const seen = query.visibleEnvironments;
      // An entry the reader does not see is no cursor of its: the answer does not tell it is there.
      if (
        index === -1 ||
        (seen !== undefined && !visibleTo(this.#entries[index] as AuditEntry, seen))
      ) {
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
      if (query.visibleEnvironments !== undefined && !visibleTo(entry, query.visibleEnvironments)) {
        continue;
      }
      if (items.length === query.limit) {
        return { items, nextCursor: (items.at(-1) as AuditEntry).id };
      }
      items.push(entry);
    }
    return { items, nextCursor: null };
  }
}

/**
 * Whether a reader whose token has `environments` may see an entry (#274, #149): one of an
 * environment, if it has that environment; one of a token, if it has every environment of that
 * token, as the list of tokens does; an MCP call that named no environment (a message read by its
 * id, the token read by the tool), only if it has every environment; the others, such as
 * mappings, which belong to none. storage/audit.ts applies the same rules in SQL.
 */
function visibleTo(entry: AuditEntry, environments: readonly string[]): boolean {
  if (entry.environment !== null) return environments.includes(entry.environment);
  const named = entry.details["environments"];
  if (TOKEN_ACTIONS.includes(entry.action) && Array.isArray(named)) {
    return named.every((environment) => environments.includes(String(environment)));
  }
  if (entry.action === "mcp.call") {
    return TOKEN_ENVIRONMENTS.every((environment) => environments.includes(environment));
  }
  return true;
}

/**
 * How the request came: the console and the MCP server say so in a header; informative only, but that
 * a token made for an assistant never passes for a person in the console.
 */
export function viaOf(request: FastifyRequest): AuditVia {
  const client = request.headers["libredi-client"];
  if (client === "console" && request.token?.assistant === true) return "api";
  return client === "console" || client === "mcp" ? client : "api";
}

/** What a route says of what it did: who asked is in the request. */
export type AuditFacts = Omit<
  NewAuditEntry,
  "tokenId" | "tokenName" | "role" | "via" | "outcome" | "details"
> & {
  readonly via?: AuditVia;
  readonly outcome?: AuditOutcome;
  readonly details?: AuditDetails;
};

function entryOf(request: FastifyRequest, facts: AuditFacts): NewAuditEntry {
  const token = request.token;
  if (token === null) throw new Error("audited route without a token");
  return {
    tokenId: token.id,
    tokenName: token.name,
    role: token.role,
    via: facts.via ?? viaOf(request),
    outcome: facts.outcome ?? "success",
    // A token made for an assistant says so itself, whatever the caller says it is.
    details: { ...facts.details, ...(token.assistant ? { assistant: true } : {}) },
    action: facts.action,
    environment: facts.environment,
    targetType: facts.targetType,
    targetId: facts.targetId,
  };
}

/** Records what the caller of `request` did, in the transaction of the change: it throws (#696). */
export async function recordChange(
  log: AuditLog,
  request: FastifyRequest,
  facts: AuditFacts,
): Promise<void> {
  await log.record(entryOf(request, facts));
}

/**
 * Makes a change that the caller of `request` asked for, and records it: a change that cannot be
 * recorded is not made, and the caller is told that it failed (#696). `factsOf` says what was done,
 * undefined for a request that changed nothing.
 */
export function audited<T>(
  log: AuditLog,
  request: FastifyRequest,
  change: () => Promise<T>,
  factsOf: (result: T) => AuditFacts | undefined,
): Promise<T> {
  return log.atomically(async () => {
    const result = await change();
    const facts = factsOf(result);
    if (facts !== undefined) await recordChange(log, request, facts);
    return result;
  });
}

/**
 * Records what the caller of `request` did, tried or was refused, when nothing was changed or the
 * change is kept whatever happens to its entry (a file received). A failure to record is logged,
 * not thrown: the action itself is already done.
 */
export async function audit(
  log: AuditLog,
  request: FastifyRequest,
  entry: AuditFacts,
): Promise<void> {
  const facts = entryOf(request, entry);
  try {
    await log.record(facts);
  } catch (error) {
    // A database error can quote the row it refused: its text at debug only (#400, ADR 14).
    request.log.error({ action: entry.action, ...errorFields(error) }, "audit entry not recorded");
    request.log.debug({ action: entry.action, ...errorDetails(error) }, "audit entry not recorded");
  }
}

const MAX_ARGUMENTS = 20;
const MAX_ARGUMENT_LENGTH = 200;

/**
 * Parameters as the log keeps them: short strings, numbers and booleans. Text longer than 200
 * characters, objects and lists are dropped, as content could hide in them.
 */
export function shortArguments(args: unknown): AuditDetails {
  if (args === null || typeof args !== "object") return {};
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
