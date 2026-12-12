import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";

/*
 * Secrets at rest, sealed to a public key (contracts/secrets/README.md describes the format, for
 * the Go connectors too):
 *
 *   sealed = "lsec2." keyId "." base64url(ephemeral public key) "." base64url(iv ‖ ciphertext ‖ tag)
 *
 * - The api seals with the PUBLIC key of a sealing key pair (`LIBREDI_SEAL_PUBLIC_KEY`): it cannot
 *   open what it seals. Only the holder of the private key, the connectors, opens.
 * - Each value has its own ephemeral X25519 key; the shared secret, through HKDF-SHA256, gives the
 *   AES-256-GCM key that encrypts it.
 * - The encryption authenticates the context, such as `endpoint:<environment>:<id>:password`, and
 *   the key id: a sealed value copied to another row or field does not open there.
 * - Rotation: the connectors seal every value again to the new public key (`rewrap-secrets`).
 */

const PREFIX = "lsec2";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** DER headers of a raw X25519 key: PKCS#8 for a private key, SPKI for a public one. */
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");

export type SecretErrorCode = "MALFORMED" | "UNKNOWN_KEY" | "TAMPERED" | "BAD_KEYRING";

/** A secret that cannot be sealed or opened. The message never contains the secret or a key. */
export class SecretError extends Error {
  override readonly name = "SecretError";
  readonly code: SecretErrorCode;

  constructor(code: SecretErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** The public key the api seals to: not a secret. */
export interface SealKey {
  readonly id: string;
  readonly publicKey: Uint8Array;
}

/** Private sealing keys by id, as the connectors hold them; `current` is the one sealed to. */
export interface Keyring {
  readonly current: string;
  readonly keys: ReadonlyMap<string, Uint8Array>;
}

/** One `id:base64key` entry: a 32-byte key that is not all the same byte. */
function keyEntry(entry: string, variable: string, what: string): [string, Buffer] {
  const at = entry.indexOf(":");
  const id = entry.slice(0, at).trim();
  const encoded = entry.slice(at + 1).trim();
  if (at < 1 || !KEY_ID.test(id)) {
    throw new SecretError(
      "BAD_KEYRING",
      `${variable} must be id:base64key${what === "private" ? " pairs separated by commas" : ""}; an id is lower case letters, digits and -`,
    );
  }
  const key = Buffer.from(encoded, "base64");
  // Only the canonical encoding, with or without its padding: no other text gives the same key.
  // Standard base64 without padding is base64url with + and / for - and _.
  const canonical = key.toString("base64");
  const unpadded = key.toString("base64url").replaceAll("-", "+").replaceAll("_", "/");
  if (key.length !== KEY_BYTES || (encoded !== canonical && encoded !== unpadded)) {
    throw new SecretError("BAD_KEYRING", `The ${what} sealing key ${id} is not 32 bytes in base64`);
  }
  if (key.every((byte) => byte === key[0])) {
    throw new SecretError(
      "BAD_KEYRING",
      `The ${what} sealing key ${id} is not a key: all its bytes are the same`,
    );
  }
  return [id, key];
}

/**
 * The key the api seals to, from `LIBREDI_SEAL_PUBLIC_KEY`: `id:base64key`, the public key of the
 * current sealing key pair, 32 bytes. The connectors print it (`connectors seal-public-key`).
 */
export function sealKeyFrom(value: string | undefined): SealKey {
  if (value === undefined || value.trim() === "") {
    throw new SecretError(
      "BAD_KEYRING",
      "LIBREDI_SEAL_PUBLIC_KEY is not set: secrets cannot be sealed",
    );
  }
  if (value.includes(",")) {
    throw new SecretError(
      "BAD_KEYRING",
      "LIBREDI_SEAL_PUBLIC_KEY is one id:base64key, the public key of the current sealing key",
    );
  }
  const [id, publicKey] = keyEntry(value, "LIBREDI_SEAL_PUBLIC_KEY", "public");
  const key = { id, publicKey: new Uint8Array(publicKey) };
  // A key of low order would make every value open with a known secret: refused at start-up.
  try {
    seal(key, "a check of the public sealing key", "");
  } catch {
    throw new SecretError("BAD_KEYRING", `The public sealing key ${id} cannot be sealed to`);
  }
  return key;
}

/**
 * Private sealing keys, as `LIBREDI_SEAL_PRIVATE_KEYS` holds them for the connectors: `id:base64key`
 * pairs separated by commas, the first being the current key. The api never has one; this is for
 * tests and for checking the format's vectors. Refuses malformed lists, keys that are not 32 bytes
 * or not random, ids given twice and the same key under two ids.
 */
export function keyringFrom(value: string | undefined): Keyring {
  if (value === undefined || value.trim() === "") {
    throw new SecretError(
      "BAD_KEYRING",
      "LIBREDI_SEAL_PRIVATE_KEYS is not set: secrets cannot be opened",
    );
  }
  const keys = new Map<string, Uint8Array>();
  const seen = new Set<string>();
  let current: string | undefined;
  for (const entry of value.split(",")) {
    const [id, key] = keyEntry(entry, "LIBREDI_SEAL_PRIVATE_KEYS", "private");
    if (keys.has(id))
      throw new SecretError("BAD_KEYRING", `The sealing key id ${id} is given twice`);
    const fingerprint = key.toString("hex");
    if (seen.has(fingerprint)) {
      throw new SecretError("BAD_KEYRING", `The sealing key ${id} is the same key as another id`);
    }
    seen.add(fingerprint);
    keys.set(id, new Uint8Array(key));
    current ??= id;
  }
  return { current: current as string, keys };
}

const privateKeyObject = (raw: Uint8Array): KeyObject =>
  createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: "der", type: "pkcs8" });
const publicKeyObject = (raw: Uint8Array): KeyObject =>
  createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: "der", type: "spki" });
const rawPublic = (key: KeyObject): Buffer =>
  key.export({ format: "der", type: "spki" }).subarray(SPKI_X25519.length);

/** The sealing key of the current private key: what the api's LIBREDI_SEAL_PUBLIC_KEY holds. */
export function sealKeyOf(keyring: Keyring): SealKey {
  const raw = keyring.keys.get(keyring.current) as Uint8Array;
  return {
    id: keyring.current,
    publicKey: new Uint8Array(rawPublic(createPublicKey(privateKeyObject(raw)))),
  };
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** The key of one sealed value: HKDF-SHA256 of the shared secret, bound to both public keys. */
function dataKey(shared: Buffer, ephemeral: Uint8Array, recipient: Uint8Array, keyId: string) {
  if (shared.every((byte) => byte === 0)) {
    throw new SecretError("TAMPERED", "The sealed value does not open");
  }
  const salt = Buffer.concat([ephemeral, recipient]);
  return Buffer.from(hkdfSync("sha256", shared, salt, `${PREFIX}\nkey\n${keyId}`, KEY_BYTES));
}

/** The associated data: the format, the key id and the context. */
const dataAad = (keyId: string, context: string) => `${PREFIX}\ndata\n${keyId}\n${context}`;

function checkContext(context: string): void {
  // In characters (code points), as Go counts them.
  const characters = [...context].length;
  if (characters === 0 || characters > 512) {
    throw new RangeError(
      "The context names where the secret is stored, such as endpoint:<environment>:<id>:password",
    );
  }
}

interface Parsed {
  readonly keyId: string;
  readonly ephemeral: Uint8Array;
  readonly data: Uint8Array;
}

function parse(sealed: string): Parsed {
  const parts = sealed.split(".");
  const [prefix, keyId, ephemeral, data] = parts;
  if (prefix === "lsec1") {
    throw new SecretError(
      "MALFORMED",
      "This value was sealed in the former format (lsec1), which no longer opens: store it again",
    );
  }
  if (parts.length !== 4 || prefix !== PREFIX || keyId === undefined || !KEY_ID.test(keyId)) {
    throw new SecretError(
      "MALFORMED",
      "This is not a sealed secret of Libredi (lsec2.<key>.<ephemeral key>.<data>)",
    );
  }
  const base64url = /^[A-Za-z0-9_-]+$/;
  if (!base64url.test(ephemeral as string) || !base64url.test(data as string)) {
    throw new SecretError("MALFORMED", "A part of the sealed secret is not base64url");
  }
  // Only the canonical encoding is accepted: the last character of base64url can carry bits that
  // decoding ignores, so two texts would open the same secret, and a changed character could go
  // unnoticed.
  const canonical = (part: string) => Buffer.from(part, "base64url").toString("base64url") === part;
  if (!canonical(ephemeral as string) || !canonical(data as string)) {
    throw new SecretError("MALFORMED", "A part of the sealed secret is not canonical base64url");
  }
  const ephemeralBytes = Buffer.from(ephemeral as string, "base64url");
  if (ephemeralBytes.length !== KEY_BYTES) {
    throw new SecretError(
      "MALFORMED",
      "The ephemeral key of the sealed secret has the wrong length",
    );
  }
  const dataBytes = Buffer.from(data as string, "base64url");
  if (dataBytes.length < IV_BYTES + TAG_BYTES) {
    throw new SecretError("MALFORMED", "The sealed value is too short");
  }
  return { keyId, ephemeral: ephemeralBytes, data: dataBytes };
}

/** Seals a secret for the place `context` names, to the public sealing key. */
export function seal(key: SealKey, context: string, secret: string | Uint8Array): string {
  checkContext(context);
  if (!KEY_ID.test(key.id) || key.publicKey.length !== KEY_BYTES) {
    throw new SecretError("BAD_KEYRING", "A sealing key is an id and 32 bytes");
  }
  const plaintext = typeof secret === "string" ? Buffer.from(secret, "utf8") : secret;
  const ephemeral = generateKeyPairSync("x25519");
  const ephemeralPublic = rawPublic(ephemeral.publicKey);
  let shared: Buffer;
  try {
    shared = diffieHellman({
      privateKey: ephemeral.privateKey,
      publicKey: publicKeyObject(key.publicKey),
    });
  } catch {
    throw new SecretError("BAD_KEYRING", `The public sealing key ${key.id} cannot be sealed to`);
  }
  let aesKey: Buffer | undefined;
  try {
    aesKey = dataKey(shared, ephemeralPublic, key.publicKey, key.id);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
    cipher.setAAD(Buffer.from(dataAad(key.id, context), "utf8"));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const data = Buffer.concat([iv, body, cipher.getAuthTag()]);
    return `${PREFIX}.${key.id}.${b64(ephemeralPublic)}.${b64(data)}`;
  } catch (error) {
    if (error instanceof SecretError) {
      throw new SecretError("BAD_KEYRING", `The public sealing key ${key.id} cannot be sealed to`);
    }
    throw error;
  } finally {
    shared.fill(0);
    aesKey?.fill(0);
  }
}

const tampered = () =>
  new SecretError(
    "TAMPERED",
    "The sealed value does not open: it was changed, or belongs to another place than this context",
  );

/**
 * Opens a sealed secret, as bytes, with the private sealing keys: what the connectors do (in Go),
 * here for tests. Fails if it was changed or sealed for another context.
 */
export function openBytes(keyring: Keyring, context: string, sealed: string): Uint8Array {
  checkContext(context);
  const { keyId, ephemeral, data } = parse(sealed);
  const raw = keyring.keys.get(keyId);
  if (raw === undefined) {
    throw new SecretError(
      "UNKNOWN_KEY",
      `The secret was sealed to sealing key ${keyId}, which is not in LIBREDI_SEAL_PRIVATE_KEYS`,
    );
  }
  const privateKey = privateKeyObject(raw);
  let shared: Buffer;
  try {
    shared = diffieHellman({ privateKey, publicKey: publicKeyObject(ephemeral) });
  } catch {
    throw tampered();
  }
  let aesKey: Buffer | undefined;
  try {
    aesKey = dataKey(shared, ephemeral, rawPublic(createPublicKey(privateKey)), keyId);
    const decipher = createDecipheriv("aes-256-gcm", aesKey, data.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(dataAad(keyId, context), "utf8"));
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    return Buffer.concat([
      decipher.update(data.subarray(IV_BYTES, data.length - TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    throw tampered();
  } finally {
    shared.fill(0);
    aesKey?.fill(0);
  }
}

/** Opens a sealed secret, as a {@link Secret} that does not show itself in logs. */
export function open(keyring: Keyring, context: string, sealed: string): Secret {
  return new Secret(Buffer.from(openBytes(keyring, context, sealed)).toString("utf8"));
}

/** The id of the sealing key a value is sealed to. */
export function keyIdOf(sealed: string): string {
  return parse(sealed).keyId;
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
