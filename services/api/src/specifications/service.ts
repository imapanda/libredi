import { createHash } from "node:crypto";
import { type Keyring, openBytes, SecretError, seal } from "@libredi/secrets";
import type { ConfigurationService } from "../configuration/service.ts";
import { uuidv7 } from "../messages/uuid.ts";

/*
 * A partner's specification and sample files, taken in to draft a flow in a test environment
 * (#143, ADR 8). They are tenant data: sealed at rest under the master keys of
 * LIBREDI_MASTER_KEYS (packages/secrets) for the context `specification:<id>`, kept per
 * environment, refused in production, read back only through the api for the caller's own
 * assistant, and deleted for good on request. Nothing here sends them anywhere, and no log or
 * audit entry holds their content.
 */

export type SpecificationKind = "specification" | "sample";

/** The text of a specification, in bytes of UTF-8: what the local MCP server keeps too. */
export const MAX_SPECIFICATION_BYTES = 4 * 1024 * 1024;
/** A sample file, as for validateSample. */
export const MAX_SAMPLE_BYTES = 1024 * 1024;
/** Kept per environment: drafting needs a few, a flood is refused. */
export const MAX_SPECIFICATIONS_PER_ENVIRONMENT = 500;
/** Their bytes per environment, before sealing: what 64 large guides take. */
export const MAX_SPECIFICATION_BYTES_PER_ENVIRONMENT = 256 * 1024 * 1024;

/** What is known of one kept file: never its content. */
export interface SpecificationInfo {
  readonly id: string;
  readonly environment: string;
  readonly name: string;
  readonly kind: SpecificationKind;
  readonly partnerId: string | null;
  readonly size: number;
  readonly sha256: string;
  readonly createdAt: Date;
}

/** Where kept files live, sealed. */
export interface SpecificationRepository {
  list(environment: string, partnerId?: string): Promise<SpecificationInfo[]>;
  /** How many are kept in the environment, and their bytes. */
  usage(environment: string): Promise<{ count: number; bytes: number }>;
  find(
    environment: string,
    kind: SpecificationKind,
    name: string,
  ): Promise<SpecificationInfo | undefined>;
  /** The info and the sealed content, or undefined. */
  get(
    environment: string,
    id: string,
  ): Promise<{ info: SpecificationInfo; sealed: string } | undefined>;
  insert(info: SpecificationInfo, sealed: string): Promise<void>;
  /** What was deleted, or undefined when there was none. */
  delete(environment: string, id: string): Promise<SpecificationInfo | undefined>;
}

/** The place a content is sealed for: a sealed value copied to another row does not open. */
export const specificationContext = (id: string): string => `specification:${id}`;

export class SpecificationError extends Error {
  override readonly name = "SpecificationError";
  readonly statusCode: number;
  /** Its message is for the caller: it names no content. */
  readonly expose = true;
  constructor(statusCode: 404 | 409 | 422 | 503, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** In memory, for tests and the first releases, with the same contract as PostgreSQL's. */
export class InMemorySpecificationRepository implements SpecificationRepository {
  readonly #rows = new Map<string, { info: SpecificationInfo; sealed: string }>();

  async list(environment: string, partnerId?: string): Promise<SpecificationInfo[]> {
    return [...this.#rows.values()]
      .map((row) => row.info)
      .filter((info) => info.environment === environment)
      .filter((info) => partnerId === undefined || info.partnerId === partnerId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
  }

  async usage(environment: string) {
    const items = await this.list(environment);
    return { count: items.length, bytes: items.reduce((sum, item) => sum + item.size, 0) };
  }

  async find(environment: string, kind: SpecificationKind, name: string) {
    return (await this.list(environment)).find((i) => i.kind === kind && i.name === name);
  }

  async get(environment: string, id: string) {
    const row = this.#rows.get(id);
    return row?.info.environment === environment ? row : undefined;
  }

  async insert(info: SpecificationInfo, sealed: string): Promise<void> {
    if (await this.find(info.environment, info.kind, info.name)) {
      throw new SpecificationError(409, `A ${info.kind} named "${info.name}" is already kept.`);
    }
    this.#rows.set(info.id, { info, sealed });
  }

  async delete(environment: string, id: string): Promise<SpecificationInfo | undefined> {
    const found = await this.get(environment, id);
    if (found !== undefined) this.#rows.delete(id);
    return found?.info;
  }

  /** What the database would hold: for tests, which check that the content is sealed. */
  sealedValue(id: string): string | undefined {
    return this.#rows.get(id)?.sealed;
  }
}

/** UTF-8 that decodes and encodes back to the same bytes: shown as text, else in base64. */
function asText(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export class SpecificationService {
  readonly #configuration: ConfigurationService;
  readonly #repository: SpecificationRepository;
  readonly #keyring: Keyring | undefined;
  readonly #now: () => Date;

  constructor(options: {
    readonly configuration: ConfigurationService;
    readonly repository?: SpecificationRepository | undefined;
    readonly keyring?: Keyring | undefined;
    readonly now?: () => Date;
  }) {
    this.#configuration = options.configuration;
    this.#repository = options.repository ?? new InMemorySpecificationRepository();
    this.#keyring = options.keyring;
    this.#now = options.now ?? (() => new Date());
  }

  /** Whether the environment may keep them: a test environment (404 for an unknown one). */
  isTestEnvironment(environment: string): boolean {
    return !this.#configuration.environment(environment).isProduction;
  }

  list(environment: string, partnerId?: string): Promise<SpecificationInfo[]> {
    return this.#repository.list(this.#configuration.environment(environment).key, partnerId);
  }

  /**
   * Seals the content and keeps it. The same kind and name with the same content gives back the
   * one kept (`created` false); with another content, 409.
   */
  async ingest(
    environment: string,
    input: {
      readonly name: string;
      readonly kind: SpecificationKind;
      readonly partnerId?: string | undefined;
      readonly content: Uint8Array;
    },
  ): Promise<{ info: SpecificationInfo; created: boolean }> {
    const key = this.#configuration.environment(environment).key;
    const limit = input.kind === "specification" ? MAX_SPECIFICATION_BYTES : MAX_SAMPLE_BYTES;
    if (input.content.byteLength === 0 || input.content.byteLength > limit) {
      throw new SpecificationError(
        422,
        `A ${input.kind} is 1 to ${limit} bytes; this one is ${input.content.byteLength}.`,
      );
    }
    if (input.partnerId !== undefined) {
      const partners = await this.#configuration.listPartners(environment);
      if (!partners.some((partner) => partner.id === input.partnerId)) {
        throw new SpecificationError(404, "There is no such partner in this environment.");
      }
    }
    const sha256 = createHash("sha256").update(input.content).digest("hex");
    const kept = await this.#repository.find(key, input.kind, input.name);
    if (kept !== undefined) {
      if (kept.sha256 === sha256 && kept.partnerId === (input.partnerId ?? null)) {
        return { info: kept, created: false };
      }
      throw new SpecificationError(
        409,
        `A ${input.kind} named "${input.name}" is already kept, with another content: delete it first.`,
      );
    }
    const usage = await this.#repository.usage(key);
    if (
      usage.count >= MAX_SPECIFICATIONS_PER_ENVIRONMENT ||
      usage.bytes + input.content.byteLength > MAX_SPECIFICATION_BYTES_PER_ENVIRONMENT
    ) {
      throw new SpecificationError(
        409,
        `An environment keeps ${MAX_SPECIFICATIONS_PER_ENVIRONMENT} specifications and samples, ${MAX_SPECIFICATION_BYTES_PER_ENVIRONMENT / 1024 / 1024} MiB in all, at most: delete some first.`,
      );
    }
    if (this.#keyring === undefined) {
      throw new SpecificationError(
        503,
        "Specifications cannot be kept: set LIBREDI_MASTER_KEYS for the api (docs/operations.md, the master key of the secrets).",
      );
    }
    const info: SpecificationInfo = {
      id: uuidv7(),
      environment: key,
      name: input.name,
      kind: input.kind,
      partnerId: input.partnerId ?? null,
      size: input.content.byteLength,
      sha256,
      createdAt: this.#now(),
    };
    try {
      await this.#repository.insert(
        info,
        seal(this.#keyring, specificationContext(info.id), input.content),
      );
    } catch (error) {
      // Another request kept the same name meanwhile: the same content is the same answer.
      const now = await this.#repository.find(key, input.kind, input.name);
      if (
        error instanceof SpecificationError &&
        error.statusCode === 409 &&
        now?.sha256 === sha256 &&
        now.partnerId === info.partnerId
      ) {
        return { info: now, created: false };
      }
      throw error;
    }
    return { info, created: true };
  }

  /** The content, opened: as text when it is UTF-8, else in base64. */
  async read(
    environment: string,
    id: string,
  ): Promise<{ info: SpecificationInfo; encoding: "text" | "base64"; content: string }> {
    const found = await this.#repository.get(this.#configuration.environment(environment).key, id);
    if (found === undefined)
      throw new SpecificationError(404, "There is no such specification or sample.");
    if (this.#keyring === undefined) {
      throw new SpecificationError(
        503,
        "Specifications cannot be opened: set LIBREDI_MASTER_KEYS for the api.",
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = openBytes(this.#keyring, specificationContext(found.info.id), found.sealed);
    } catch (error) {
      // Sealed under a master key the api no longer has: it was removed before a rewrap.
      if (error instanceof SecretError && error.code === "UNKNOWN_KEY") {
        throw new SpecificationError(
          503,
          "It is sealed under a master key that LIBREDI_MASTER_KEYS no longer lists: add that key back, or delete it and take it in again.",
        );
      }
      throw error;
    }
    const text = asText(bytes);
    return text === undefined
      ? { info: found.info, encoding: "base64", content: Buffer.from(bytes).toString("base64") }
      : { info: found.info, encoding: "text", content: text };
  }

  /** Deletes it for good (404 when there is none). */
  async remove(environment: string, id: string): Promise<SpecificationInfo> {
    const key = this.#configuration.environment(environment).key;
    const deleted = await this.#repository.delete(key, id);
    if (deleted === undefined) {
      throw new SpecificationError(404, "There is no such specification or sample.");
    }
    return deleted;
  }
}
