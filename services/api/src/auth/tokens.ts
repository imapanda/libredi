import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * API tokens: `libredi_<id>_<secret>`.
 *
 * - `id`: 8 random bytes in hex, public. It identifies the token in lists, logs and revocation,
 *   and finds its record without scanning.
 * - `secret`: 32 random bytes (256 bits) in base64url. Only its SHA-256 hash is stored. A slow hash
 *   such as scrypt protects low-entropy passwords against guessing; 256 random bits cannot be
 *   guessed, so a fast hash is enough and keeps every request cheap.
 *
 * The `libredi_` prefix lets secret scanners and people recognise a leaked token.
 */

export const TOKEN_PREFIX = "libredi_";
const TOKEN = /^libredi_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;

export interface ParsedToken {
  readonly id: string;
  readonly secret: string;
}

export function generateToken(): ParsedToken & { readonly value: string } {
  const id = randomBytes(8).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  return { id, secret, value: `${TOKEN_PREFIX}${id}_${secret}` };
}

/** The id and secret of a token, or undefined when it does not have the token format. */
export function parseToken(value: string): ParsedToken | undefined {
  const match = TOKEN.exec(value);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { id: match[1], secret: match[2] };
}

/** SHA-256 of the secret, in hex: what the repository stores. */
export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** Compares a secret with a stored hash in constant time. */
export function secretMatches(secret: string, storedHash: string): boolean {
  const expected = Buffer.from(storedHash, "hex");
  const actual = createHash("sha256").update(secret, "utf8").digest();
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
