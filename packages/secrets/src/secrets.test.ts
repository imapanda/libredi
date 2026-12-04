import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  keyringFrom,
  needsRewrap,
  open,
  openBytes,
  rewrap,
  Secret,
  SecretError,
  seal,
} from "./secrets.ts";

const vectors = JSON.parse(
  readFileSync(new URL("../../../contracts/secrets/vectors.json", import.meta.url), "utf8"),
) as { masterKeys: string; vectors: { context: string; secret: string; sealed: string }[] };

const key = (seed: number) =>
  Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 31 + seed * 17 + 5) & 255)).toString(
    "base64",
  );
const ring = keyringFrom(`k2:${key(2)},k1:${key(1)}`);
const onlyOld = keyringFrom(`k1:${key(1)}`);
const CONTEXT = "endpoint:0193a5f0-7c2e-7a41-9d52-4a3f0d9d7a11:password";

const code = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof SecretError) return error.code;
    throw error;
  }
  return "opened";
};

describe("sealing secrets", () => {
  it("opens what it sealed, for any secret and context", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: "binary", maxLength: 300 }),
        fc.string({ minLength: 1, maxLength: 80 }),
        (secret, context) => {
          expect(open(ring, context, seal(ring, context, secret)).reveal()).toBe(secret);
        },
      ),
    );
  });

  it("never shows the secret in the sealed value, and seals the same secret differently each time", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 6, maxLength: 100 }), (secret) => {
        const a = seal(ring, CONTEXT, secret);
        const b = seal(ring, CONTEXT, secret);
        expect(a).not.toBe(b);
        for (const sealed of [a, b]) {
          expect(sealed).not.toContain(secret);
          expect(sealed).not.toContain(Buffer.from(secret).toString("base64url"));
          expect(sealed).toMatch(/^lsec1\.k2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
        }
      }),
    );
  });

  it("refuses a non-canonical encoding of the same bytes", () => {
    const sealed = seal(ring, CONTEXT, "s3cr3t");
    const last = sealed.length - 1;
    // Changing the unused low bits of the last character keeps the decoded bytes the same.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const index = alphabet.indexOf(sealed[last] as string);
    const sibling = alphabet[index ^ 1] as string;
    const changed = sealed.slice(0, last) + sibling;
    expect(code(() => openBytes(ring, CONTEXT, changed))).toBe("MALFORMED");
  });

  it("refuses a sealed value changed anywhere", () => {
    const sealed = seal(ring, CONTEXT, "s3cr3t");
    fc.assert(
      fc.property(
        fc.nat({ max: sealed.length - 1 }),
        fc.constantFrom(..."ABCDEFabcdef0123456789-_."),
        (at, by) => {
          fc.pre(sealed[at] !== by);
          const changed = sealed.slice(0, at) + by + sealed.slice(at + 1);
          expect(["MALFORMED", "TAMPERED", "UNKNOWN_KEY"]).toContain(
            code(() => openBytes(ring, CONTEXT, changed)),
          );
        },
      ),
    );
  });

  it("does not open in another place: a value copied to another row or field is refused", () => {
    const sealed = seal(ring, CONTEXT, "s3cr3t");
    expect(
      code(() => open(ring, "endpoint:0193a5f0-7c2e-7a41-9d52-4a3f0d9d7a12:password", sealed)),
    ).toBe("TAMPERED");
    expect(
      code(() => open(ring, "endpoint:0193a5f0-7c2e-7a41-9d52-4a3f0d9d7a11:username", sealed)),
    ).toBe("TAMPERED");
  });

  it("says which master key is missing, and that a value is not one of its own", () => {
    const sealed = seal(ring, CONTEXT, "s3cr3t");
    expect(code(() => open(onlyOld, CONTEXT, sealed))).toBe("UNKNOWN_KEY");
    expect(() => open(onlyOld, CONTEXT, sealed)).toThrow(
      "master key k2, which is not in LIBREDI_MASTER_KEYS",
    );
    for (const bad of [
      "s3cr3t",
      "lsec1.k2.abc",
      "lsec2.k2.a.b",
      "lsec1.K2.a.b",
      "lsec1.k2.a.b",
      "lsec1.k2.a+b.c",
    ]) {
      expect(
        code(() => open(ring, CONTEXT, bad)),
        bad,
      ).toBe("MALFORMED");
    }
  });

  it("rotates: a value under an old key is sealed again under the current one, then the old key can go", () => {
    const old = seal(onlyOld, CONTEXT, "rotate me");
    expect(needsRewrap(ring, old)).toBe(true);
    const renewed = rewrap(ring, CONTEXT, old);
    expect(renewed.startsWith("lsec1.k2.")).toBe(true);
    expect(needsRewrap(ring, renewed)).toBe(false);
    expect(rewrap(ring, CONTEXT, renewed)).toBe(renewed);
    expect(open(keyringFrom(`k2:${key(2)}`), CONTEXT, renewed).reveal()).toBe("rotate me");
    // Rewrapping for the wrong place is refused like opening.
    expect(code(() => rewrap(ring, "other:place", old))).toBe("TAMPERED");
  });

  it("opens the test vectors of contracts/secrets, which another language checks its code against", () => {
    const keys = keyringFrom(vectors.masterKeys);
    expect(vectors.vectors.length).toBeGreaterThanOrEqual(5);
    for (const vector of vectors.vectors) {
      expect(open(keys, vector.context, vector.sealed).reveal()).toBe(vector.secret);
    }
  });

  it("keeps an opened secret out of logs, JSON and strings", () => {
    const secret = new Secret("hunter2");
    expect(String(secret)).toBe("[secret]");
    expect(`${secret}`).toBe("[secret]");
    expect(JSON.stringify({ password: secret })).toBe('{"password":"[secret]"}');
    expect(inspect({ password: secret })).not.toContain("hunter2");
    expect(secret.reveal()).toBe("hunter2");
  });
});

describe("the keyring", () => {
  it("reads id:key pairs, the first being the current key", () => {
    const keys = keyringFrom(`2026-12:${key(3)}, 2026-06:${key(4)}`);
    expect(keys.current).toBe("2026-12");
    expect([...keys.keys.keys()]).toEqual(["2026-12", "2026-06"]);
  });

  it.each([
    ["nothing", undefined, "is not set"],
    ["an empty value", " ", "is not set"],
    ["a key without an id", key(1), "id:base64key pairs"],
    ["an id in upper case", `K1:${key(1)}`, "id:base64key pairs"],
    ["a short key", `k1:${Buffer.alloc(16, 7).toString("base64")}`, "is not 32 bytes"],
    ["a key that is not base64", `k1:${"!".repeat(44)}`, "is not 32 bytes"],
    ["a key of zeros", `k1:${Buffer.alloc(32).toString("base64")}`, "is not random"],
    ["an id given twice", `k1:${key(1)},k1:${key(2)}`, "given twice"],
    ["the same key under two ids", `k1:${key(1)},k2:${key(1)}`, "same key as another id"],
  ])("refuses %s", (_label, value, message) => {
    expect(() => keyringFrom(value)).toThrow(message);
    expect(code(() => keyringFrom(value))).toBe("BAD_KEYRING");
  });

  it("never puts a key in an error message", () => {
    for (const value of [`k1:${key(1)},k1:${key(1)}`, `k1:${key(1)},k2:${key(1)}`]) {
      try {
        keyringFrom(value);
      } catch (error) {
        expect((error as Error).message).not.toContain(key(1));
      }
    }
  });
});
