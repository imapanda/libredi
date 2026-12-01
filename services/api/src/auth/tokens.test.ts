import { describe, expect, it } from "vitest";
import { generateToken, hashSecret, parseToken, secretMatches } from "./tokens.ts";

describe("API tokens", () => {
  it("have the libredi_<id>_<secret> format, with a 256-bit secret", () => {
    const token = generateToken();
    expect(token.value).toMatch(/^libredi_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token.secret, "base64url")).toHaveLength(32);
    expect(parseToken(token.value)).toEqual({ id: token.id, secret: token.secret });
  });

  it("are different every time", () => {
    const values = new Set(Array.from({ length: 100 }, () => generateToken().value));
    expect(values.size).toBe(100);
  });

  it.each([
    ["empty", ""],
    ["without prefix", "0123456789abcdef_".padEnd(60, "a")],
    ["with a short secret", "libredi_0123456789abcdef_abc"],
    ["with an upper-case id", `libredi_0123456789ABCDEF_${"a".repeat(43)}`],
    ["with a trailing space", `libredi_0123456789abcdef_${"a".repeat(43)} `],
  ])("refuse a value %s", (_label, value) => {
    expect(parseToken(value)).toBeUndefined();
  });

  it("store only a hash of the secret, and compare it", () => {
    const { secret } = generateToken();
    const hash = hashSecret(secret);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(secret);
    expect(secretMatches(secret, hash)).toBe(true);
    expect(secretMatches(`${secret.slice(0, -1)}x`, hash)).toBe(secret.endsWith("x"));
    expect(secretMatches(secret, "abcd")).toBe(false);
  });
});
