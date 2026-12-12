import { type SealKey, seal, sealKeyFrom } from "@libredi/secrets";
import type { ConfigurationService } from "./service.ts";

/*
 * The secrets of the endpoints (#397): passwords, private keys, webhook secrets. An admin enters
 * one; the api seals it at once (packages/secrets) to the public sealing key of
 * LIBREDI_SEAL_PUBLIC_KEY, for the context `endpoint:<environment>:<id>:<field>`, and stores the
 * sealed value. The api never reads a stored value back, sealed or not (the database does not let
 * it, migration 0018), and could not open one: only the connectors hold the private keys. It knows
 * which fields are set, to which sealing key and since when. The connectors open a value when they
 * connect, for the endpoint whose settings name it as `{"stored": "<field>"}`.
 */

/** The setting a secret fills, such as `password`, `privateKey` or `secret`. */
export const SECRET_FIELD = /^[a-z][a-zA-Z0-9-]{0,31}$/;
/** In bytes of UTF-8: long enough for a private key file. */
export const SECRET_MAX_BYTES = 16_384;

/** What is known of a stored secret: never its value. */
export interface EndpointSecretInfo {
  readonly field: string;
  readonly keyId: string;
  readonly updatedAt: Date;
}

/** Where sealed secrets are kept; a repository never gives a value back. */
export interface EndpointSecretRepository {
  list(endpointId: string): Promise<EndpointSecretInfo[]>;
  /** Stores a sealed value, replacing the one of the same field. */
  put(endpointId: string, field: string, sealed: string): Promise<EndpointSecretInfo>;
  /** False when there was none. */
  delete(endpointId: string, field: string): Promise<boolean>;
}

/**
 * The place a secret is sealed for: a sealed value copied to another field, endpoint or
 * environment does not open there.
 */
export const secretContext = (environment: string, endpointId: string, field: string): string =>
  `endpoint:${environment}:${endpointId}:${field}`;

const keyIdOf = (sealed: string): string => sealed.split(".")[1] ?? "";

/** In memory, for tests and the first releases, with the same contract as PostgreSQL's. */
export class InMemoryEndpointSecretRepository implements EndpointSecretRepository {
  readonly #rows = new Map<string, { sealed: string; info: EndpointSecretInfo }>();
  readonly #now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  async list(endpointId: string): Promise<EndpointSecretInfo[]> {
    return [...this.#rows.entries()]
      .filter(([key]) => key.startsWith(`${endpointId}\n`))
      .map(([, row]) => row.info)
      .sort((a, b) => a.field.localeCompare(b.field));
  }

  async put(endpointId: string, field: string, sealed: string): Promise<EndpointSecretInfo> {
    const info = { field, keyId: keyIdOf(sealed), updatedAt: this.#now() };
    this.#rows.set(`${endpointId}\n${field}`, { sealed, info });
    return info;
  }

  async delete(endpointId: string, field: string): Promise<boolean> {
    return this.#rows.delete(`${endpointId}\n${field}`);
  }

  /** What the connectors would read: for tests, which check what was sealed and for where. */
  sealedValue(endpointId: string, field: string): string | undefined {
    return this.#rows.get(`${endpointId}\n${field}`)?.sealed;
  }
}

/** The api has no public sealing key: it cannot seal (503). */
export class EndpointSecretsUnavailable extends Error {
  override readonly name = "EndpointSecretsUnavailable";
  readonly statusCode = 503;
  /** The message says what to set: it is for the caller. */
  readonly expose = true;
}

/** No such stored secret (404). */
export class EndpointSecretNotFound extends Error {
  override readonly name = "EndpointSecretNotFound";
  readonly statusCode = 404;
}

/**
 * The public sealing key of `LIBREDI_SEAL_PUBLIC_KEY`, or undefined when it is not set: the api
 * then refuses to store a secret (503) and works otherwise. A malformed value stops the start-up,
 * its message naming what is wrong. The api has no private key: it cannot open what it seals.
 */
export function sealKeyFromEnv(env: NodeJS.ProcessEnv): SealKey | undefined {
  const value = env["LIBREDI_SEAL_PUBLIC_KEY"];
  if (value === undefined || value.trim() === "") return undefined;
  return sealKeyFrom(value);
}

export class EndpointSecretService {
  readonly #configuration: ConfigurationService;
  readonly #repository: EndpointSecretRepository;
  readonly #sealKey: SealKey | undefined;

  constructor(options: {
    readonly configuration: ConfigurationService;
    readonly repository?: EndpointSecretRepository | undefined;
    readonly sealKey?: SealKey | undefined;
  }) {
    this.#configuration = options.configuration;
    this.#repository = options.repository ?? new InMemoryEndpointSecretRepository();
    this.#sealKey = options.sealKey;
  }

  /** The stored secrets of an endpoint of the environment (404 when there is no such endpoint). */
  async list(environment: string, endpointId: string): Promise<EndpointSecretInfo[]> {
    const endpoint = await this.#configuration.getEndpoint(environment, endpointId);
    return this.#repository.list(endpoint.id);
  }

  /** Seals `value` for the field of the endpoint and stores it; the value goes no further. */
  async set(
    environment: string,
    endpointId: string,
    field: string,
    value: string,
  ): Promise<{ endpointName: string; info: EndpointSecretInfo }> {
    if (!SECRET_FIELD.test(field)) throw new RangeError(`not a secret field: ${field}`);
    if (value.length === 0 || Buffer.byteLength(value, "utf8") > SECRET_MAX_BYTES) {
      throw new RangeError(`a secret is 1 to ${SECRET_MAX_BYTES} bytes in UTF-8`);
    }
    const endpoint = await this.#configuration.getEndpoint(environment, endpointId);
    if (this.#sealKey === undefined) {
      throw new EndpointSecretsUnavailable(
        "Secrets cannot be stored: set LIBREDI_SEAL_PRIVATE_KEYS for the connectors and LIBREDI_SEAL_PUBLIC_KEY for the api (docs/operations.md, the sealing keys of the secrets).",
      );
    }
    const sealed = seal(this.#sealKey, secretContext(environment, endpoint.id, field), value);
    return {
      endpointName: endpoint.name,
      info: await this.#repository.put(endpoint.id, field, sealed),
    };
  }

  /** Removes a stored secret (404 when the endpoint or the secret does not exist). */
  async remove(environment: string, endpointId: string, field: string): Promise<string> {
    const endpoint = await this.#configuration.getEndpoint(environment, endpointId);
    if (!(await this.#repository.delete(endpoint.id, field))) {
      throw new EndpointSecretNotFound(`The endpoint has no stored secret "${field}".`);
    }
    return endpoint.name;
  }
}
