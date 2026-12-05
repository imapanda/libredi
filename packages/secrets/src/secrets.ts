import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/*
 * Envelope encryption of secrets at rest (contracts/secrets/README.md describes the format, for
 * the Go connectors too):
 *
 *   sealed = "lsec1." keyId "." base64url(wrapIv ‖ wrappedKey ‖ wrapTag) "." base64url(iv ‖ ciphertext ‖ tag)
 *
 * - Each secret has its own data key (32 random bytes), which encrypts it with AES-256-GCM.
 * - The data key is encrypted (wrapped) with a master key of the keyring, also AES-256-GCM. The
 *   master keys never touch the database: they come from the environment.
 * - Both encryptions authenticate the context, such as `endpoint:<id>:password`, and the key id:
 *   a sealed value copied to another row or field does not open there.
 * - Rotation: `rewrap` seals a value again under the current master key; once every stored
 *   value is rewrapped, the old master key can leave the keyring.
 */

const PREFIX = "lsec1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

export type SecretErrorCode = "MALFORMED" | "UNKNOWN_KEY" | "TAMPERED" | "BAD_KEYRING";

/** A secret that cannot be opened. The message never contains the secret or a key. */
export class SecretError extends Error {
  override readonly name = "SecretError";
  readonly code: SecretErrorCode;

  constructor(code: SecretErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Master keys by id; `current` seals, all of them open. */
export interface Keyring {
  readonly current: string;
  readonly keys: ReadonlyMap<string, Uint8Array>;
}

/**
 * The keyring from `LIBREDI_MASTER_KEYS`: `id:base64key` pairs separated by commas, the first
 * being the current key, such as `2026-12:...,2026-06:...`. Each key is 32 bytes (`openssl rand
 * -base64 32`). Refuses a malformed list, a key of another length, an id given twice, the same key
 * under two ids, and a key whose bytes are all the same.
 */
export function keyringFrom(value: string | undefined): Keyring {
  if (value === undefined || value.trim() === "") {
    throw new SecretError(
      "BAD_KEYRING",
      "LIBREDI_MASTER_KEYS is not set: secrets cannot be sealed or opened",
    );
  }
  const keys = new Map<string, Uint8Array>();
  const seen = new Set<string>();
  let current: string | undefined;
  for (const entry of value.split(",")) {
    const at = entry.indexOf(":");
    const id = entry.slice(0, at).trim();
    const encoded = entry.slice(at + 1).trim();
    if (at < 1 || !KEY_ID.test(id)) {
      throw new SecretError(
        "BAD_KEYRING",
        "LIBREDI_MASTER_KEYS must be id:base64key pairs separated by commas; an id is lower case letters, digits and -",
      );
    }
    const key = Buffer.from(encoded, "base64");
    const canonical = (text: string) => {
      let end = text.length;
      while (end > 0 && text[end - 1] === "=") end--;
      return text.slice(0, end);
    };
    if (key.length !== KEY_BYTES || canonical(key.toString("base64")) !== canonical(encoded)) {
      throw new SecretError("BAD_KEYRING", `The master key ${id} is not 32 bytes in base64`);
    }
    if (key.every((byte) => byte === key[0])) {
      throw new SecretError(
        "BAD_KEYRING",
        `The master key ${id} is not random: all its bytes are the same`,
      );
    }
    if (keys.has(id))
      throw new SecretError("BAD_KEYRING", `The master key id ${id} is given twice`);
    const fingerprint = key.toString("hex");
    if (seen.has(fingerprint)) {
      throw new SecretError("BAD_KEYRING", `The master key ${id} is the same key as another id`);
    }
    seen.add(fingerprint);
    keys.set(id, new Uint8Array(key));
    current ??= id;
  }
  return { current: current as string, keys };
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

function gcm(key: Uint8Array, aad: string, plaintext: Uint8Array): Uint8Array {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]);
}

function ungcm(key: Uint8Array, aad: string, sealed: Uint8Array): Uint8Array {
  if (sealed.length < IV_BYTES + TAG_BYTES)
    throw new SecretError("MALFORMED", "The sealed value is too short");
  const iv = sealed.subarray(0, IV_BYTES);
  const tag = sealed.subarray(sealed.length - TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([
      decipher.update(sealed.subarray(IV_BYTES, sealed.length - TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    throw new SecretError(
      "TAMPERED",
      "The sealed value does not open: it was changed, or belongs to another place than this context",
    );
  }
}

/** The associated data of each layer: the format, the key id and the context. */
const wrapAad = (keyId: string, context: string) => `${PREFIX}\nwrap\n${keyId}\n${context}`;
const dataAad = (keyId: string, context: string) => `${PREFIX}\ndata\n${keyId}\n${context}`;

function checkContext(context: string): void {
  if (context.length === 0 || context.length > 512) {
    throw new RangeError(
      "The context names where the secret is stored, such as endpoint:<id>:password",
    );
  }
}

interface Parsed {
  readonly keyId: string;
  readonly wrapped: Uint8Array;
  readonly data: Uint8Array;
}

function parse(sealed: string): Parsed {
  const parts = sealed.split(".");
  const [prefix, keyId, wrapped, data] = parts;
  if (parts.length !== 4 || prefix !== PREFIX || keyId === undefined || !KEY_ID.test(keyId)) {
    throw new SecretError(
      "MALFORMED",
      "This is not a sealed secret of Libredi (lsec1.<key>.<key data>.<data>)",
    );
  }
  const base64url = /^[A-Za-z0-9_-]+$/;
  if (!base64url.test(wrapped as string) || !base64url.test(data as string)) {
    throw new SecretError("MALFORMED", "A part of the sealed secret is not base64url");
  }
  // Only the canonical encoding is accepted: the last character of base64url can carry bits that
  // decoding ignores, so two texts would open the same secret, and a changed character could go
  // unnoticed.
  const canonical = (part: string) => Buffer.from(part, "base64url").toString("base64url") === part;
  if (!canonical(wrapped as string) || !canonical(data as string)) {
    throw new SecretError("MALFORMED", "A part of the sealed secret is not canonical base64url");
  }
  const wrappedBytes = Buffer.from(wrapped as string, "base64url");
  if (wrappedBytes.length !== IV_BYTES + KEY_BYTES + TAG_BYTES) {
    throw new SecretError(
      "MALFORMED",
      "The wrapped data key of the sealed secret has the wrong length",
    );
  }
  return { keyId, wrapped: wrappedBytes, data: Buffer.from(data as string, "base64url") };
}

function masterKey(keyring: Keyring, keyId: string): Uint8Array {
  const key = keyring.keys.get(keyId);
  if (key === undefined) {
    throw new SecretError(
      "UNKNOWN_KEY",
      `The secret was sealed with master key ${keyId}, which is not in LIBREDI_MASTER_KEYS`,
    );
  }
  return key;
}

/** Seals a secret for the place `context` names, under the current master key. */
export function seal(keyring: Keyring, context: string, secret: string | Uint8Array): string {
  checkContext(context);
  const plaintext = typeof secret === "string" ? Buffer.from(secret, "utf8") : secret;
  const dataKey = randomBytes(KEY_BYTES);
  try {
    const keyId = keyring.current;
    const data = gcm(dataKey, dataAad(keyId, context), plaintext);
    const wrapped = gcm(masterKey(keyring, keyId), wrapAad(keyId, context), dataKey);
    return `${PREFIX}.${keyId}.${b64(wrapped)}.${b64(data)}`;
  } finally {
    dataKey.fill(0);
  }
}

/** Opens a sealed secret, as bytes. Fails if it was changed or sealed for another context. */
export function openBytes(keyring: Keyring, context: string, sealed: string): Uint8Array {
  checkContext(context);
  const { keyId, wrapped, data } = parse(sealed);
  const dataKey = ungcm(masterKey(keyring, keyId), wrapAad(keyId, context), wrapped);
  try {
    return ungcm(dataKey, dataAad(keyId, context), data);
  } finally {
    dataKey.fill(0);
  }
}

/** Opens a sealed secret, as a {@link Secret} that does not show itself in logs. */
export function open(keyring: Keyring, context: string, sealed: string): Secret {
  return new Secret(Buffer.from(openBytes(keyring, context, sealed)).toString("utf8"));
}

/** Whether a sealed value is under another master key than the current one. */
export function needsRewrap(keyring: Keyring, sealed: string): boolean {
  return parse(sealed).keyId !== keyring.current;
}

/**
 * The same secret sealed under the current master key, for rotation: opened with its old master
 * key and sealed again (a new data key, a new nonce). A value already under the current key comes
 * back unchanged. Once every stored value is rewrapped, the old key can leave the keyring.
 */
export function rewrap(keyring: Keyring, context: string, sealed: string): string {
  if (!needsRewrap(keyring, sealed)) return sealed;
  const secret = openBytes(keyring, context, sealed);
  try {
    return seal(keyring, context, secret);
  } finally {
    secret.fill(0);
  }
}

const HIDDEN = "[secret]";

/**
 * A secret opened for use: `reveal()` gives the text; printing it, logging it or turning it into
 * JSON gives `[secret]`, so a password does not end up in a log by accident.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return HIDDEN;
  }

  toJSON(): string {
    return HIDDEN;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return HIDDEN;
  }
}
