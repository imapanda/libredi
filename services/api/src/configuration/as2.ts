import { createPrivateKey, type KeyObject, X509Certificate } from "node:crypto";
import { type SealKey, seal } from "@libredi/secrets";
import { EndpointSecretsUnavailable } from "./secrets.ts";
import { ConfigurationError, type ConfigurationService } from "./service.ts";

/*
 * AS2 (ADR 13): the certificates of the AS2 gateway, per AS2 identifier and per environment (#169).
 * An identifier is one of ours, and its certificate has a private key, or a partner's. The `as2`
 * endpoints name both (as2-settings.ts), and the connectors give the gateway what it needs of them.
 *
 * An identifier has two certificates at most: the current one, which signs and encrypts, and another
 * that is understood as well, before (`next`) or after (`previous`) it was the current one. So a
 * rotation needs no moment agreed with the partner: add the next one, make it the current one, remove
 * the previous one.
 *
 * A private key is in the request that adds its certificate and nowhere else: the api seals it at
 * once to the public sealing key, as the secrets of the endpoints (secrets.ts), and can neither read it
 * back nor open it. Only the connectors can.
 */

export type As2CertificateState = "next" | "current" | "previous";

/** What is known of a certificate: everything but its private key. */
export interface As2Certificate {
  readonly id: string;
  readonly environment: string;
  /** The AS2 identifier it is for. */
  readonly as2Id: string;
  /** One of our identifiers: the private key is stored, sealed. */
  readonly ours: boolean;
  readonly state: As2CertificateState;
  /** In PEM. */
  readonly certificate: string;
  /** SHA-256 of the certificate, in lower-case hexadecimal: what two people compare on the telephone. */
  readonly fingerprint: string;
  readonly subject: string;
  readonly issuer: string;
  readonly serialNumber: string;
  readonly notBefore: Date;
  readonly notAfter: Date;
  /** The sealing key the private key is sealed to; null for a partner's. */
  readonly keyId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type NewAs2Certificate = Omit<
  As2Certificate,
  "id" | "ours" | "state" | "keyId" | "createdAt" | "updatedAt"
> & {
  readonly sealedKey: string | null;
};

/** Why a certificate could not be added: each is a 409. */
export type As2Conflict = "same-certificate" | "two-already" | "other-owner" | "too-many";

/**
 * The most certificates an environment has: a thousand partners with two each. The connectors read them
 * all together, and hand them to the gateway through a folder in memory.
 */
export const MAX_AS2_CERTIFICATES = 2000;

/** Where the certificates are kept; a repository never gives a private key back, sealed or not. */
export interface As2CertificateRepository {
  list(environment: string): Promise<As2Certificate[]>;
  get(environment: string, id: string): Promise<As2Certificate | undefined>;
  /** Adds a certificate: the current one of its identifier when it is the first, else the next one. */
  add(input: NewAs2Certificate): Promise<As2Certificate | As2Conflict>;
  /** Makes it the current one, and the one that was the previous one. False when it is already, or is gone. */
  promote(environment: string, id: string): Promise<boolean>;
  /** `missing`: there was none. `current`: not removed, as another certificate of the identifier would stay without a current one. */
  delete(environment: string, id: string): Promise<As2Removal>;
}
export type As2Removal = "removed" | "missing" | "current";

/** In memory, for tests and a run without a database, with the same contract as PostgreSQL's. */
export class InMemoryAs2CertificateRepository implements As2CertificateRepository {
  readonly #rows = new Map<string, { info: As2Certificate; sealedKey: string | null }>();
  #lastId = 0;
  readonly #now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  async list(environment: string): Promise<As2Certificate[]> {
    return [...this.#rows.values()]
      .map((row) => row.info)
      .filter((info) => info.environment === environment)
      .sort((a, b) => a.as2Id.localeCompare(b.as2Id, "en") || Number(a.id) - Number(b.id));
  }

  async get(environment: string, id: string): Promise<As2Certificate | undefined> {
    const info = this.#rows.get(id)?.info;
    return info?.environment === environment ? info : undefined;
  }

  async add(input: NewAs2Certificate): Promise<As2Certificate | As2Conflict> {
    const { sealedKey, ...known } = input;
    const all = [...this.#rows.values()].filter((r) => r.info.environment === input.environment);
    const same = all.map((row) => row.info).filter((info) => info.as2Id === input.as2Id);
    if (same.some((c) => c.ours !== (sealedKey !== null))) return "other-owner";
    if (same.some((c) => c.fingerprint === input.fingerprint)) return "same-certificate";
    if (same.length > 1) return "two-already";
    if (all.length >= MAX_AS2_CERTIFICATES) return "too-many";
    this.#lastId += 1;
    const at = this.#now();
    const info: As2Certificate = {
      ...known,
      id: String(this.#lastId),
      ours: sealedKey !== null,
      state: same.some((c) => c.state === "current") ? "next" : "current",
      keyId: sealedKey?.split(".")[1] ?? null,
      createdAt: at,
      updatedAt: at,
    };
    this.#rows.set(info.id, { info, sealedKey });
    return info;
  }

  async promote(environment: string, id: string): Promise<boolean> {
    const chosen = await this.get(environment, id);
    if (chosen === undefined || chosen.state === "current") return false;
    for (const [key, row] of this.#rows) {
      const { info } = row;
      if (info.environment !== environment || info.as2Id !== chosen.as2Id) continue;
      const state = key === id ? "current" : "previous";
      this.#rows.set(key, { ...row, info: { ...info, state, updatedAt: this.#now() } });
    }
    return true;
  }

  async delete(environment: string, id: string): Promise<As2Removal> {
    const chosen = await this.get(environment, id);
    if (chosen === undefined) return "missing";
    const same = (await this.list(environment)).filter((c) => c.as2Id === chosen.as2Id);
    if (chosen.state === "current" && same.length > 1) return "current";
    this.#rows.delete(id);
    return "removed";
  }

  /** What the connectors would read: for tests, which check what was sealed and for where. */
  sealedKey(id: string): string | null | undefined {
    return this.#rows.get(id)?.sealedKey;
  }
}

/** The place a private key is sealed for (contracts/secrets): its certificate, in its environment. */
export const as2KeyContext = (environment: string, fingerprint: string): string =>
  `as2-certificate:${environment}:${fingerprint}:privateKey`;

const refused = (message: string) => new ConfigurationError(400, message);

/** AS2 encrypts to the key of the certificate: RSA, 2048 bits or more. */
const MIN_RSA_BITS = 2048;

/** Reads one certificate, in PEM or in DER written in base64 (the two forms partners send). */
export function readCertificate(text: string): X509Certificate {
  const trimmed = text.trim();
  const pem = /^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/.test(
    trimmed,
  );
  if (!pem && !/^[A-Za-z0-9+/=\s]+$/.test(trimmed)) {
    throw refused(
      trimmed.includes("PRIVATE KEY")
        ? "The certificate holds a private key: give the certificate alone, and our own private key in privateKey."
        : "The certificate must be one X.509 certificate, in PEM or in DER written in base64.",
    );
  }
  let certificate: X509Certificate;
  try {
    certificate = new X509Certificate(pem ? trimmed : Buffer.from(trimmed, "base64"));
  } catch {
    throw refused("The certificate cannot be read: it is not an X.509 certificate.");
  }
  const key = certificate.publicKey;
  if (
    key.asymmetricKeyType !== "rsa" ||
    (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS
  ) {
    throw refused(`The certificate must have an RSA key of ${MIN_RSA_BITS} bits or more.`);
  }
  return certificate;
}

/** Reads the private key of a certificate, and writes it in PKCS#8; no error ever quotes it. */
export function readPrivateKey(
  certificate: X509Certificate,
  text: string,
  passphrase: string | undefined,
): string {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: text, ...(passphrase === undefined ? {} : { passphrase }) });
  } catch {
    throw refused(
      "The private key cannot be read: it must be in PEM, with its passphrase when it has one.",
    );
  }
  if (!certificate.checkPrivateKey(key)) {
    throw refused("The private key is not the one of the certificate.");
  }
  return key.export({ type: "pkcs8", format: "pem" }).toString();
}

const CONFLICTS: Record<As2Conflict, string> = {
  "same-certificate": "The identifier has this certificate already.",
  "two-already":
    "The identifier has two certificates already: remove the one that is not in use, then add this one.",
  "other-owner":
    "An identifier is ours or a partner's: it has certificates with a private key, or without, not both.",
  "too-many": `The environment has ${MAX_AS2_CERTIFICATES} AS2 certificates, the most there can be: remove those of partners that are gone.`,
};

/** A name on one line: node writes a subject with a line for each of its parts. */
const oneLine = (name: string | undefined) => (name ?? "").split("\n").join(", ").slice(0, 1024);

export class As2CertificateService {
  readonly #configuration: ConfigurationService;
  readonly #repository: As2CertificateRepository;
  readonly #sealKey: SealKey | undefined;
  readonly #now: () => Date;

  constructor(options: {
    readonly configuration: ConfigurationService;
    readonly repository?: As2CertificateRepository | undefined;
    readonly sealKey?: SealKey | undefined;
    readonly now?: () => Date;
  }) {
    this.#configuration = options.configuration;
    this.#repository = options.repository ?? new InMemoryAs2CertificateRepository();
    this.#sealKey = options.sealKey;
    this.#now = options.now ?? (() => new Date());
  }

  list(environment: string): Promise<As2Certificate[]> {
    return this.#repository.list(this.#configuration.environment(environment).key);
  }

  async get(environment: string, id: string): Promise<As2Certificate> {
    const found = /^[1-9][0-9]{0,18}$/.test(id)
      ? await this.#repository.get(this.#configuration.environment(environment).key, id)
      : undefined;
    if (found === undefined) {
      throw new ConfigurationError(404, "There is no AS2 certificate with this id.");
    }
    return found;
  }

  /**
   * Adds a certificate to an identifier: with its private key for one of ours, sealed here and kept
   * nowhere else, without for a partner's.
   */
  async add(
    environment: string,
    input: {
      readonly as2Id: string;
      readonly certificate: string;
      readonly privateKey?: string | undefined;
      readonly passphrase?: string | undefined;
    },
  ): Promise<As2Certificate> {
    const key = this.#configuration.environment(environment).key;
    const certificate = readCertificate(input.certificate);
    const notBefore = new Date(certificate.validFrom);
    const notAfter = new Date(certificate.validTo);
    if (notAfter <= notBefore) throw refused("The certificate ends before it begins.");
    if (notAfter <= this.#now()) {
      throw refused(
        `The certificate expired on ${notAfter.toISOString().slice(0, 10)}: ask for the one in use.`,
      );
    }
    const fingerprint = certificate.fingerprint256.replaceAll(":", "").toLowerCase();
    let sealedKey: string | null = null;
    if (input.privateKey !== undefined) {
      const privateKey = readPrivateKey(certificate, input.privateKey, input.passphrase);
      if (this.#sealKey === undefined) {
        throw new EndpointSecretsUnavailable(
          "Private keys cannot be stored: set LIBREDI_SEAL_PRIVATE_KEYS for the connectors and LIBREDI_SEAL_PUBLIC_KEY for the api (docs/operations.md, the sealing keys of the secrets).",
        );
      }
      sealedKey = seal(this.#sealKey, as2KeyContext(key, fingerprint), privateKey);
    }
    const added = await this.#repository.add({
      environment: key,
      as2Id: input.as2Id,
      certificate: certificate.toString().trim(),
      fingerprint,
      subject: oneLine(certificate.subject),
      issuer: oneLine(certificate.issuer),
      serialNumber: certificate.serialNumber,
      notBefore,
      notAfter,
      sealedKey,
    });
    if (typeof added === "string") throw new ConfigurationError(409, CONFLICTS[added]);
    return added;
  }

  /** Makes a certificate the current one of its identifier; the one that was stays understood. */
  async promote(environment: string, id: string): Promise<As2Certificate> {
    const chosen = await this.get(environment, id);
    const now = this.#now();
    if (chosen.notAfter <= now || chosen.notBefore > now) {
      throw new ConfigurationError(
        409,
        chosen.notAfter <= now
          ? "The certificate has expired."
          : "The certificate is not valid yet.",
      );
    }
    if (!(await this.#repository.promote(chosen.environment, id))) {
      await this.get(environment, id); // 404 when it was removed meanwhile
      throw new ConfigurationError(409, "The certificate is the current one already.");
    }
    return this.get(environment, id);
  }

  /**
   * Removes a certificate, and its private key. The current one of an identifier that an endpoint in
   * use names stays: without it the endpoint stops.
   */
  async remove(environment: string, id: string): Promise<As2Certificate> {
    const chosen = await this.get(environment, id);
    if (chosen.state === "current") {
      const used = (await this.#configuration.listEndpoints(environment)).find(
        (endpoint) =>
          endpoint.kind === "as2" &&
          endpoint.enabled &&
          endpoint.settings[chosen.ours ? "as2From" : "as2To"] === chosen.as2Id,
      );
      if (used !== undefined) {
        throw new ConfigurationError(
          409,
          `The endpoint "${used.name}" uses this certificate: make another one current first, or disable the endpoint.`,
        );
      }
    }
    const done = await this.#repository.delete(chosen.environment, id);
    if (done === "current") {
      throw new ConfigurationError(
        409,
        "It is the current certificate of the identifier, which has another one: make that one the current one first.",
      );
    }
    if (done === "missing") {
      throw new ConfigurationError(404, "There is no AS2 certificate with this id.");
    }
    return chosen;
  }
}
