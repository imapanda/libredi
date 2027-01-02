import type { SqlClient } from "./client.ts";

/** A token as services/api stores it (src/auth/repository.ts, StoredToken). */
export interface TokenRecord {
  readonly id: string;
  readonly name: string;
  readonly role: "viewer" | "operator" | "admin";
  readonly secretHash: string;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
  readonly bootstrap: boolean;
  /**
   * Where the token may act (#361). When it is not given, a bootstrap token is for both
   * environments and any other for test only, as migration 0010 decides.
   */
  readonly environments?: readonly ("test" | "production")[];
  /** Made for an AI assistant; not one when it is not given, as its migration decides. */
  readonly assistant?: boolean;
}

interface Row extends Record<string, unknown> {
  id: string;
  name: string;
  role: TokenRecord["role"];
  secret_hash: string;
  created_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  bootstrap: boolean;
  environments: ("test" | "production")[];
  assistant: boolean;
}

/** A token read back: what its insertion left out is there. */
type KeptToken = TokenRecord & Required<Pick<TokenRecord, "environments" | "assistant">>;

const token = (row: Row): KeptToken => ({
  id: row.id,
  name: row.name,
  role: row.role,
  secretHash: row.secret_hash,
  createdAt: new Date(row.created_at),
  expiresAt: row.expires_at === null ? null : new Date(row.expires_at),
  revokedAt: row.revoked_at === null ? null : new Date(row.revoked_at),
  bootstrap: row.bootstrap,
  environments: row.environments,
  assistant: row.assistant,
});

/**
 * The TokenRepository of the api (#264) on api.tokens (migration 0009). It runs on any connection
 * of the api's role; `list` and `findById` read, `insert` refuses an id twice, `revoke` keeps the
 * date of the first revocation.
 */
export class PgTokenRepository {
  readonly #client: SqlClient;

  constructor(client: SqlClient) {
    this.#client = client;
  }

  async insert(value: TokenRecord): Promise<void> {
    await this.#client.query(
      "INSERT INTO api.tokens (id, name, role, secret_hash, created_at, expires_at, revoked_at, bootstrap, environments, assistant) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10)",
      [
        value.id,
        value.name,
        value.role,
        value.secretHash,
        value.createdAt,
        value.expiresAt,
        value.revokedAt,
        value.bootstrap,
        [...(value.environments ?? (value.bootstrap ? ["test", "production"] : ["test"]))],
        value.assistant ?? false,
      ],
    );
  }

  async findById(id: string): Promise<KeptToken | undefined> {
    const [row] = (await this.#client.query<Row>("SELECT * FROM api.tokens WHERE id = $1", [id]))
      .rows;
    return row === undefined ? undefined : token(row);
  }

  async list(): Promise<KeptToken[]> {
    return (
      await this.#client.query<Row>("SELECT * FROM api.tokens ORDER BY created_at DESC, id")
    ).rows.map(token);
  }

  /**
   * Revokes the token at `at`, or keeps the time it already has if that is earlier. A time to
   * come retires the token then: it works until that time (a rotation, #149).
   */
  async revoke(id: string, at: Date): Promise<KeptToken | undefined> {
    const [row] = (
      await this.#client.query<Row>(
        // Never before its creation (the CHECK of migration 0009): a token revoked within the
        // margin of the api is revoked from the moment it was created.
        "UPDATE api.tokens SET revoked_at = least(revoked_at, greatest($2::timestamptz, created_at)) WHERE id = $1 RETURNING *",
        [id, at],
      )
    ).rows;
    return row === undefined ? undefined : token(row);
  }
}
