import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  keyIdOf,
  keyringFrom,
  open,
  openBytes,
  Secret,
  SecretError,
  seal,
  sealKeyFrom,
  sealKeyOf,
} from "./secrets.ts";

const vectors = JSON.parse(
  readFileSync(new URL("../../../contracts/secrets/vectors.json", import.meta.url), "utf8"),
) as {
  privateKeys: string;
  publicKey: string;
  vectors: { context: string; secret: string; sealed: string; sealedBy: string }[];
};

/** Fictitious private keys, for tests only. */
const key = (seed: number) =>
  Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 31 + seed * 17 + 5) & 255)).toString(
    "base64",
  );
const ring = keyringFrom(`k2:${key(2)},k1:${key(1)}`);
const onlyOld = keyringFrom(`k1:${key(1)}`);
const to = sealKeyOf(ring);
const toOld = sealKeyOf(onlyOld);
const CONTEXT = "endpoint:test:12:password";

const code = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof SecretError) return error.code;
    throw error;
  }
  return "opened";
};

describe("sealing secrets to a public key", () => {
  it("opens with the private key what was sealed to its public key, for any secret and context", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: "binary", maxLength: 300 }),
        fc.string({ minLength: 1, maxLength: 80 }),
        (secret, context) => {
          expect(open(ring, context, seal(to, context, secret)).reveal()).toBe(secret);
        },
      ),
    );
  });

  it("needs the private key: the public key, which seals, cannot open", () => {
    const sealed = seal(to, CONTEXT, "s3cr3t");
    // A keyring made of the public key's bytes is another key: it opens nothing.
    const wrong = keyringFrom(`k2:${Buffer.from(to.publicKey).toString("base64")}`);
    expect(code(() => open(wrong, CONTEXT, sealed))).toBe("TAMPERED");
  });

  it("never shows the secret in the sealed value, and seals the same secret differently each time", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 6, maxLength: 100 }), (secret) => {
        const a = seal(to, CONTEXT, secret);
        const b = seal(to, CONTEXT, secret);
        expect(a).not.toBe(b);
        // A new ephemeral key each time.
        expect(a.split(".")[2]).not.toBe(b.split(".")[2]);
        for (const sealed of [a, b]) {
          expect(sealed).not.toContain(secret);
          expect(sealed).not.toContain(Buffer.from(secret).toString("base64url"));
          expect(sealed).toMatch(/^lsec2\.k2\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{38,}$/);
        }
      }),
    );
  });

  it("refuses a non-canonical encoding of the same bytes", () => {
    const sealed = seal(to, CONTEXT, "s3cr3t");
    const last = sealed.length - 1;
    // Changing the unused low bits of the last character keeps the decoded bytes the same.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const index = alphabet.indexOf(sealed[last] as string);
    const sibling = alphabet[index ^ 1] as string;
    const changed = sealed.slice(0, last) + sibling;
    expect(code(() => openBytes(ring, CONTEXT, changed))).toBe("MALFORMED");
  });

  it("refuses a sealed value changed anywhere", () => {
    const sealed = seal(to, CONTEXT, "s3cr3t");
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

  it("does not open in another place: another endpoint, another field or another environment", () => {
    const sealed = seal(to, CONTEXT, "s3cr3t");
    for (const other of [
      "endpoint:test:13:password",
      "endpoint:test:12:privateKey",
      "endpoint:production:12:password",
    ]) {
      expect(
        code(() => open(ring, other, sealed)),
        other,
      ).toBe("TAMPERED");
    }
  });

  it("says which sealing key is missing, and that a value is not one of its own", () => {
    const sealed = seal(to, CONTEXT, "s3cr3t");
    expect(keyIdOf(sealed)).toBe("k2");
    expect(code(() => open(onlyOld, CONTEXT, sealed))).toBe("UNKNOWN_KEY");
    expect(() => open(onlyOld, CONTEXT, sealed)).toThrow(
      "sealing key k2, which is not in LIBREDI_SEAL_PRIVATE_KEYS",
    );
    expect(open(ring, CONTEXT, seal(toOld, CONTEXT, "old")).reveal()).toBe("old");
    const ephemeral = "A".repeat(43);
    for (const bad of [
      "s3cr3t",
      "lsec2.k2.abc",
      "lsec1.k2.a.b",
      "lsec2.K2.a.b",
      "lsec2.k2.a.b",
      "lsec2.k2.a+b.c",
      `lsec2.k2.${ephemeral}.${"A".repeat(36)}`,
      `lsec2.k2.${"A".repeat(42)}.${"A".repeat(40)}`,
    ]) {
      expect(
        code(() => open(ring, CONTEXT, bad)),
        bad,
      ).toBe("MALFORMED");
    }
  });

  it("says to store again a value of the former format", () => {
    expect(() => open(ring, CONTEXT, `lsec1.k1.${"A".repeat(80)}.${"A".repeat(40)}`)).toThrow(
      /former format \(lsec1\), which no longer opens: store it again/,
    );
  });

  it("refuses a low-order ephemeral key, whose shared secret is all zeros", () => {
    const sealed = seal(to, CONTEXT, "s3cr3t").split(".");
    // The point of order one (u = 0) and a point of order eight.
    for (const point of [
      Buffer.alloc(32),
      Buffer.from("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", "hex"),
    ]) {
      const changed = [sealed[0], sealed[1], point.toString("base64url"), sealed[3]].join(".");
      expect(code(() => open(ring, CONTEXT, changed))).toBe("TAMPERED");
    }
  });

  it("opens the test vectors of contracts/secrets, sealed by this code and by the Go connectors", () => {
    const keys = keyringFrom(vectors.privateKeys);
    expect(sealKeyFrom(vectors.publicKey)).toEqual(sealKeyOf(keys));
    expect(vectors.vectors.length).toBeGreaterThanOrEqual(5);
    expect(new Set(vectors.vectors.map((vector) => vector.sealedBy))).toEqual(
      new Set(["typescript", "go"]),
    );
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

describe("the sealing keys", () => {
  it("reads the private keys as id:key pairs, the first being the current key", () => {
    const keys = keyringFrom(`2026-12:${key(3)}, 2026-06:${key(4)}`);
    expect(keys.current).toBe("2026-12");
    expect([...keys.keys.keys()]).toEqual(["2026-12", "2026-06"]);
  });

  it("reads the public key the api seals to, as id:key", () => {
    const line = `k2:${Buffer.from(to.publicKey).toString("base64")}`;
    expect(sealKeyFrom(line)).toEqual(to);
    expect(sealKeyFrom(` ${line} `)).toEqual(to);
  });

  it.each([
    ["nothing", undefined, "is not set"],
    ["an empty value", " ", "is not set"],
    ["a key without an id", key(1), "id:base64key pairs"],
    ["an id in upper case", `K1:${key(1)}`, "id:base64key pairs"],
    ["a short key", `k1:${Buffer.alloc(16, 7).toString("base64")}`, "is not 32 bytes"],
    ["a key that is not base64", `k1:${"!".repeat(44)}`, "is not 32 bytes"],
    ["a key of zeros", `k1:${Buffer.alloc(32).toString("base64")}`, "is not a key"],
    ["extra padding", `k1:${key(1)}==`, "is not 32 bytes"],
    ["an id given twice", `k1:${key(1)},k1:${key(2)}`, "given twice"],
    ["the same key under two ids", `k1:${key(1)},k2:${key(1)}`, "same key as another id"],
  ])("refuses private keys with %s", (_label, value, message) => {
    expect(() => keyringFrom(value)).toThrow(message);
    expect(code(() => keyringFrom(value))).toBe("BAD_KEYRING");
  });

  it.each([
    ["nothing", undefined, "is not set"],
    ["two keys", `k1:${key(1)},k2:${key(2)}`, "is one id:base64key"],
    ["a key without an id", key(1), "id:base64key"],
    ["a short key", `k1:${Buffer.alloc(16, 7).toString("base64")}`, "is not 32 bytes"],
    ["a key of zeros", `k1:${Buffer.alloc(32).toString("base64")}`, "is not a key"],
    [
      "a key of low order",
      `k1:${Buffer.from("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", "hex").toString("base64")}`,
      "cannot be sealed to",
    ],
  ])("refuses a public key with %s", (_label, value, message) => {
    expect(() => sealKeyFrom(value)).toThrow(message);
    expect(code(() => sealKeyFrom(value))).toBe("BAD_KEYRING");
  });

  it("refuses to seal to a public key of low order, which every ephemeral key would share", () => {
    const order8 = Buffer.from(
      "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
      "hex",
    );
    expect(code(() => seal({ id: "k1", publicKey: order8 }, CONTEXT, "s3cr3t"))).toBe(
      "BAD_KEYRING",
    );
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
