import type { StoredToken, TokenRepository } from "./repository.ts";
import {
  coversEnvironments,
  DEFAULT_TOKEN_ENVIRONMENTS,
  type Role,
  TOKEN_ENVIRONMENTS,
  type TokenEnvironment,
} from "./roles.ts";
import { generateToken, hashSecret, parseToken, secretMatches } from "./tokens.ts";

export interface NewToken {
  readonly name: string;
  readonly role: Role;
  readonly expiresInDays?: number | undefined;
  /** Test only when left out: the least access. */
  readonly environments?: readonly TokenEnvironment[] | undefined;
  /** For an AI assistant: what is left to a person is refused to it. */
  readonly assistant?: boolean | undefined;
}

/** A token asked for an environment its creator does not have (HTTP 403). */
export class EnvironmentNotGranted extends Error {
  override readonly name = "EnvironmentNotGranted";
  readonly statusCode = 403;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Lifetime of a token created without `expiresInDays`. Longer only when asked for. */
export const DEFAULT_TOKEN_DAYS = 90;

/** Lifetime of the bootstrap token of .env: long enough to create the first admin token. */
export const BOOTSTRAP_TOKEN_HOURS = 24;
export const BOOTSTRAP_TOKEN_NAME = "LIBREDI_ADMIN_TOKEN";

/** Revoking this token would leave no admin able to manage tokens. */
export class LastAdminToken extends Error {
  override readonly name = "LastAdminToken";
  readonly statusCode = 409;
  constructor(environment?: TokenEnvironment) {
    super(
      environment === undefined
        ? "This is the last active admin token: revoking it would lock every administrator out. Create another admin token first."
        : `This is the last active admin token of ${environment}: create another admin token with ${environment} first.`,
    );
  }
}

/** Revoked at a time that has come; a time to come is a retirement, and the token works until then. */
export function isRevoked(token: StoredToken, now: number): boolean {
  return token.revokedAt !== null && token.revokedAt.getTime() <= now;
}

function isActive(token: StoredToken, now: number): boolean {
  return !isRevoked(token, now) && (token.expiresAt === null || token.expiresAt.getTime() > now);
}

/** A token that cannot be rotated (HTTP 409). */
export class TokenNotRotatable extends Error {
  override readonly name = "TokenNotRotatable";
  readonly statusCode = 409;
}

/** The longest a token replaced by a rotation keeps working, in hours. */
export const MAX_GRACE_HOURS = 168;

/**
 * An explicit revocation is dated this much before the request, but never before the token's
 * creation (the repositories clamp it, as the database requires): a replica whose clock is behind
 * refuses the token at once all the same. A token younger than the margin is revoked from its
 * creation, so a replica whose clock is behind the creator's may accept it until its own clock
 * passes that moment. Only a rotation's grace period counts on the clocks otherwise (keep them in
 * time with NTP).
 */
export const REVOCATION_MARGIN_MS = 5 * 60 * 1000;

/** Active and not replaced: what the last admin token must be. */
function isLasting(token: StoredToken, now: number): boolean {
  return token.revokedAt === null && isActive(token, now);
}

/** An administrator: an assistant's token manages no token, and would leave nobody to do it. */
const isAdministrator = (token: StoredToken) => token.role === "admin" && !token.assistant;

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

  /** The time of the service, which says whether a retiring token still works. */
  now(): Date {
    return this.#now();
  }

  /**
   * Creates a token, valid DEFAULT_TOKEN_DAYS days unless asked otherwise. The returned secret is
   * the only copy: it is not stored. An admin token created with the bootstrap token of .env
   * revokes the bootstrap token: it has served its purpose.
   */
  async create(
    request: NewToken,
    createdBy?: StoredToken,
  ): Promise<{ token: StoredToken; secret: string }> {
    const environments = TOKEN_ENVIRONMENTS.filter((environment) =>
      (request.environments ?? DEFAULT_TOKEN_ENVIRONMENTS).includes(environment),
    );
    // Nobody gives what they do not have: a token limited to test cannot create one for production.
    const missing = environments.filter(
      (environment) => createdBy !== undefined && !createdBy.environments.includes(environment),
    );
    if (missing.length > 0) {
      throw new EnvironmentNotGranted(
        `This token cannot give access to ${missing.join(" and ")}: it does not have it.`,
      );
    }
    const generated = generateToken();
    const createdAt = this.#now();
    const token: StoredToken = {
      id: generated.id,
      name: request.name,
      role: request.role,
      environments,
      secretHash: hashSecret(generated.secret),
      createdAt,
      expiresAt: new Date(
        createdAt.getTime() + (request.expiresInDays ?? DEFAULT_TOKEN_DAYS) * DAY_MS,
      ),
      revokedAt: null,
      assistant: request.assistant ?? false,
      bootstrap: false,
    };
    await this.#repository.insert(token);
    // Only an admin token with every environment replaces it: one limited to test would leave
    // production without an administrator.
    const everywhere = TOKEN_ENVIRONMENTS.every((environment) =>
      environments.includes(environment),
    );
    if (isAdministrator(token) && everywhere && createdBy?.bootstrap === true) {
      await this.#repository.revoke(
        createdBy.id,
        new Date(createdAt.getTime() - REVOCATION_MARGIN_MS),
      );
    }
    return { token, secret: generated.value };
  }

  /**
   * Registers the bootstrap admin token that scripts/init-env.sh writes to .env: it expires
   * BOOTSTRAP_TOKEN_HOURS hours later, or as soon as an admin token is created with it. Does
   * nothing when its id is already known, so a revoked or expired one stays unusable: generate
   * a new value to bootstrap again (docs/development.md).
   */
  async registerBootstrap(value: string): Promise<"registered" | "known"> {
    const parsed = parseToken(value);
    if (parsed === undefined) {
      throw new Error("the token does not have the libredi_<id>_<secret> format");
    }
    if ((await this.#repository.findById(parsed.id)) !== undefined) return "known";
    const now = this.#now();
    try {
      await this.#repository.insert({
        id: parsed.id,
        name: BOOTSTRAP_TOKEN_NAME,
        role: "admin",
        // It creates everything else, production included.
        environments: [...TOKEN_ENVIRONMENTS],
        secretHash: hashSecret(parsed.secret),
        createdAt: now,
        expiresAt: new Date(now.getTime() + BOOTSTRAP_TOKEN_HOURS * 60 * 60 * 1000),
        revokedAt: null,
        assistant: false,
        bootstrap: true,
      });
    } catch (error) {
      // Another replica that starts at the same moment registered it in between: known, as if it
      // had started first. Anything else is the error of the insert.
      const known = await this.#repository.findById(parsed.id).catch(() => undefined);
      if (known !== undefined) return "known";
      throw error;
    }
    return "registered";
  }

  async verify(value: string): Promise<Verification> {
    const parsed = parseToken(value);
    if (parsed === undefined) return { ok: false, reason: "malformed" };
    const token = await this.#repository.findById(parsed.id);
    const matches = secretMatches(parsed.secret, token?.secretHash ?? DUMMY_HASH);
    if (token === undefined) return { ok: false, reason: "unknown", tokenId: parsed.id };
    if (!matches) return { ok: false, reason: "wrong secret", tokenId: parsed.id };
    if (isRevoked(token, this.#now().getTime())) {
      return { ok: false, reason: "revoked", tokenId: parsed.id };
    }
    if (token.expiresAt !== null && token.expiresAt.getTime() <= this.#now().getTime()) {
      return { ok: false, reason: "expired", tokenId: parsed.id };
    }
    return { ok: true, token };
  }

  list(): Promise<StoredToken[]> {
    return this.#repository.list();
  }

  /**
   * Revokes a token, unless it is the last active admin token (LastAdminToken). The PostgreSQL
   * repository must make the check and the revocation one transaction.
   */
  async revoke(
    id: string,
    by?: StoredToken,
  ): Promise<{ readonly token: StoredToken; readonly changed: boolean } | undefined> {
    const now = this.#now();
    // A token of an environment the caller does not have is not there for it (#274): an admin of
    // test cannot revoke production's tokens. A token's environments never change, so reading them
    // before the revocation is safe.
    if (by !== undefined) {
      const target = await this.#repository.findById(id);
      if (target !== undefined && !coversEnvironments(by, target)) return undefined;
    }
    // Checked by the repository in the same step as the revocation: two admins revoking each other
    // at the same moment cannot both pass.
    const at = new Date(now.getTime() - REVOCATION_MARGIN_MS);
    let before: Date | null = null;
    const token = await this.#repository.revoke(id, at, (target, admins) => {
      before = target.revokedAt;
      if (!isAdministrator(target) || !isActive(target, now.getTime())) return;
      // A replaced admin token, which retires soon, does not count: revoking its successor would
      // leave nobody once it retires.
      const others = admins.filter(
        (token) =>
          token.id !== target.id && isAdministrator(token) && isLasting(token, now.getTime()),
      );
      if (others.length === 0) throw new LastAdminToken();
      // Nor the last admin of an environment: production would have nobody left to promote to it.
      for (const environment of target.environments) {
        if (!others.some((token) => token.environments.includes(environment))) {
          throw new LastAdminToken(environment);
        }
      }
    });
    if (token === undefined) return undefined;
    const earlier = before as Date | null;
    return { token, changed: token.revokedAt?.getTime() !== earlier?.getTime() };
  }

  /**
   * Replaces a token by a new one with the same name, role and environments, an assistant's as
   * well, and retires the old one `graceHours` later: both work until then, so that a program takes
   * the new secret without a gap. Undefined when there is no such token for `by`. Refused
   * (TokenNotRotatable) for the bootstrap token of .env, and for a token revoked, expired or
   * already retiring.
   */
  async rotate(
    id: string,
    by: StoredToken | undefined,
    options: { readonly graceHours: number; readonly expiresInDays?: number | undefined },
  ): Promise<{ token: StoredToken; secret: string; retiring: StoredToken } | undefined> {
    if (options.graceHours < 0 || options.graceHours > MAX_GRACE_HOURS) {
      throw new RangeError(`graceHours is 0 to ${MAX_GRACE_HOURS}`);
    }
    const now = this.#now();
    const old = await this.#repository.findById(id);
    if (old === undefined || (by !== undefined && !coversEnvironments(by, old))) return undefined;
    if (old.bootstrap) {
      throw new TokenNotRotatable(
        "The bootstrap token of .env is not rotated: create a named admin token, which replaces it.",
      );
    }
    if (old.revokedAt !== null || !isActive(old, now.getTime())) {
      throw new TokenNotRotatable(
        "This token is revoked, expired or already replaced: create a new one instead.",
      );
    }
    const created = await this.create(
      {
        name: old.name,
        role: old.role,
        environments: [...old.environments],
        assistant: old.assistant,
        ...(options.expiresInDays === undefined ? {} : { expiresInDays: options.expiresInDays }),
      },
      by,
    );
    const retiresAt = new Date(now.getTime() + options.graceHours * 60 * 60 * 1000);
    // In one step with the retirement: of two rotations at the same moment, one only passes; the
    // other's new token is revoked.
    let retiring: StoredToken | undefined;
    try {
      retiring = await this.#repository.revoke(id, retiresAt, (target) => {
        if (target.revokedAt !== null) {
          throw new TokenNotRotatable(
            "This token is revoked, expired or already replaced: create a new one instead.",
          );
        }
      });
    } catch (error) {
      await this.#repository.revoke(
        created.token.id,
        new Date(now.getTime() - REVOCATION_MARGIN_MS),
      );
      throw error;
    }
    if (retiring === undefined) {
      await this.#repository.revoke(
        created.token.id,
        new Date(now.getTime() - REVOCATION_MARGIN_MS),
      );
      return undefined;
    }
    return { ...created, retiring };
  }

  /** True when an admin token that is neither revoked nor expired exists. */
  async hasActiveAdmin(): Promise<boolean> {
    const now = this.#now().getTime();
    return (await this.#repository.list()).some(
      (token) => isAdministrator(token) && isLasting(token, now),
    );
  }
}
