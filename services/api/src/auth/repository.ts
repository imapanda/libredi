import type { Role, TokenEnvironment } from "./roles.ts";

export interface StoredToken {
  readonly id: string;
  readonly name: string;
  readonly role: Role;
  /**
   * The environments the token may act on: a route of another environment answers 403. Test only
   * unless asked; the bootstrap token has both. On PostgreSQL: `api.tokens.environments`
   * (migration 0010), with the same defaults, which `PgTokenRepository` of @libredi/db reads and
   * writes.
   */
  readonly environments: readonly TokenEnvironment[];
  /** SHA-256 of the secret, in hex. The secret itself is never stored. */
  readonly secretHash: string;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
  /**
   * Made for an AI assistant (ADR 8): whatever its role and however it calls, it does what the tools
   * of the MCP server do and nothing that is left to a person. Never changed once created. On
   * PostgreSQL: `api.tokens.assistant`.
   */
  readonly assistant: boolean;
  /** The bootstrap token of .env (LIBREDI_ADMIN_TOKEN), short-lived. Not shown in the API. */
  readonly bootstrap: boolean;
}

/**
 * Where tokens are kept. The in-memory implementation serves tests and the first releases; the
 * PostgreSQL one comes with the database schema of M3 and must pass the same tests
 * (repository.test.ts runs against any implementation).
 */
export interface TokenRepository {
  insert(token: StoredToken): Promise<void>;
  findById(id: string): Promise<StoredToken | undefined>;
  /** Every token, newest first. */
  list(): Promise<StoredToken[]>;
  /**
   * Marks the token revoked at `at`, unless it already is at an earlier time; never before its
   * creation, which an earlier `at` becomes (the database refuses a revocation before it). A time
   * to come retires the token then: it works until that time (a rotation). Undefined when it does
   * not exist.
   *
   * `check`, when given, is called with the token and the admin tokens as they are at that moment,
   * and may throw to refuse: the check and the revocation are one step, so two revocations at the
   * same time cannot both pass a check that one alone would pass (the last admin token). On
   * PostgreSQL: in one transaction, with the admin rows and the target locked (SELECT … FOR
   * UPDATE) before `check` runs.
   */
  revoke(
    id: string,
    at: Date,
    check?: (target: StoredToken, admins: readonly StoredToken[]) => void,
  ): Promise<StoredToken | undefined>;
}

export class InMemoryTokenRepository implements TokenRepository {
  readonly #tokens = new Map<string, StoredToken>();

  async insert(token: StoredToken): Promise<void> {
    if (this.#tokens.has(token.id)) throw new Error(`token ${token.id} already exists`);
    this.#tokens.set(token.id, token);
  }

  async findById(id: string): Promise<StoredToken | undefined> {
    return this.#tokens.get(id);
  }

  async list(): Promise<StoredToken[]> {
    return [...this.#tokens.values()].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id),
    );
  }

  async revoke(
    id: string,
    at: Date,
    check?: (target: StoredToken, admins: readonly StoredToken[]) => void,
  ): Promise<StoredToken | undefined> {
    const token = this.#tokens.get(id);
    if (token === undefined) return token;
    // No await between the check and the write: nothing else runs in between. The check sees the
    // token as it is, revoked or retiring.
    check?.(
      token,
      [...this.#tokens.values()].filter((other) => other.role === "admin"),
    );
    // Never before its creation, as the database has it.
    const when = at.getTime() < token.createdAt.getTime() ? token.createdAt : at;
    if (token.revokedAt !== null && token.revokedAt.getTime() <= when.getTime()) return token;
    const revoked = { ...token, revokedAt: when };
    this.#tokens.set(id, revoked);
    return revoked;
  }
}
