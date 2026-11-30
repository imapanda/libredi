import type { StoredToken, TokenRepository } from "./repository.ts";
import type { Role } from "./roles.ts";
import { generateToken, hashSecret, parseToken, secretMatches } from "./tokens.ts";

export interface NewToken {
  readonly name: string;
  readonly role: Role;
  readonly expiresInDays?: number | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Compared with when the token id is unknown, so that a miss costs the same time as a hit.
const DUMMY_HASH = hashSecret("no such token");

/** Why a token was refused. Logged, never sent to the caller. */
export type Refusal = "malformed" | "unknown" | "wrong secret" | "revoked" | "expired";

export type Verification =
  | { readonly ok: true; readonly token: StoredToken }
  | { readonly ok: false; readonly reason: Refusal; readonly tokenId?: string };

export class TokenService {
  readonly #repository: TokenRepository;
  readonly #now: () => Date;

  constructor(repository: TokenRepository, now: () => Date = () => new Date()) {
    this.#repository = repository;
    this.#now = now;
  }

  /** Creates a token. The returned secret is the only copy: it is not stored. */
  async create(request: NewToken): Promise<{ token: StoredToken; secret: string }> {
    const generated = generateToken();
    const createdAt = this.#now();
    const token: StoredToken = {
      id: generated.id,
      name: request.name,
      role: request.role,
      secretHash: hashSecret(generated.secret),
      createdAt,
      expiresAt:
        request.expiresInDays === undefined
          ? null
          : new Date(createdAt.getTime() + request.expiresInDays * DAY_MS),
      revokedAt: null,
    };
    await this.#repository.insert(token);
    return { token, secret: generated.value };
  }

  /**
   * Registers a token generated outside the service, such as the first admin token that
   * scripts/init-env.sh writes to .env. Does nothing when its id is already known.
   */
  async register(value: string, name: string, role: Role): Promise<"registered" | "known"> {
    const parsed = parseToken(value);
    if (parsed === undefined)
      throw new Error("the token does not have the libredi_<id>_<secret> format");
    if ((await this.#repository.findById(parsed.id)) !== undefined) return "known";
    await this.#repository.insert({
      id: parsed.id,
      name,
      role,
      secretHash: hashSecret(parsed.secret),
      createdAt: this.#now(),
      expiresAt: null,
      revokedAt: null,
    });
    return "registered";
  }

  async verify(value: string): Promise<Verification> {
    const parsed = parseToken(value);
    if (parsed === undefined) return { ok: false, reason: "malformed" };
    const token = await this.#repository.findById(parsed.id);
    const matches = secretMatches(parsed.secret, token?.secretHash ?? DUMMY_HASH);
    if (token === undefined) return { ok: false, reason: "unknown", tokenId: parsed.id };
    if (!matches) return { ok: false, reason: "wrong secret", tokenId: parsed.id };
    if (token.revokedAt !== null) return { ok: false, reason: "revoked", tokenId: parsed.id };
    if (token.expiresAt !== null && token.expiresAt.getTime() <= this.#now().getTime()) {
      return { ok: false, reason: "expired", tokenId: parsed.id };
    }
    return { ok: true, token };
  }

  list(): Promise<StoredToken[]> {
    return this.#repository.list();
  }

  revoke(id: string): Promise<StoredToken | undefined> {
    return this.#repository.revoke(id, this.#now());
  }

  /** True when an admin token that is neither revoked nor expired exists. */
  async hasActiveAdmin(): Promise<boolean> {
    const now = this.#now().getTime();
    return (await this.#repository.list()).some(
      (token) =>
        token.role === "admin" &&
        token.revokedAt === null &&
        (token.expiresAt === null || token.expiresAt.getTime() > now),
    );
  }
}
