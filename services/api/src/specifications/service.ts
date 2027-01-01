import { createHash } from "node:crypto";
import type { ConfigurationService } from "../configuration/service.ts";
import { uuidv7 } from "../messages/uuid.ts";

/*
 * A partner's specification and sample files, taken in to draft a flow in a test environment
 * (#143, ADR 8). They are tenant data, kept as the messages and files of the environment are: as
 * given (the api holds no key that opens what it seals, #509), per environment, refused in
 * production, read back only through the api by its operators for their own assistant, and
 * deleted for good on request (docs/threat-model.md). Nothing here sends them anywhere, and no log
 * or audit entry holds their content.
 */

export type SpecificationKind = "specification" | "sample";

/** The text of a specification, in bytes of UTF-8: what the local MCP server keeps too. */
export const MAX_SPECIFICATION_BYTES = 4 * 1024 * 1024;
/** A sample file, as for validateSample. */
export const MAX_SAMPLE_BYTES = 1024 * 1024;
/** Kept per environment: drafting needs a few, a flood is refused. */
export const MAX_SPECIFICATIONS_PER_ENVIRONMENT = 500;
/** Their bytes per environment: what 64 large guides take. */
export const MAX_SPECIFICATION_BYTES_PER_ENVIRONMENT = 256 * 1024 * 1024;

/** What an environment keeps at most, said when it is full. */
export const LIMITS_MESSAGE = `An environment keeps ${MAX_SPECIFICATIONS_PER_ENVIRONMENT} specifications and samples, ${MAX_SPECIFICATION_BYTES_PER_ENVIRONMENT / 1024 / 1024} MiB in all, at most: delete some first.`;

/** Whether one more file of `size` bytes would go over what an environment keeps. */
export const overLimits = (usage: { count: number; bytes: number }, size: number): boolean =>
  usage.count >= MAX_SPECIFICATIONS_PER_ENVIRONMENT ||
  usage.bytes + size > MAX_SPECIFICATION_BYTES_PER_ENVIRONMENT;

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

/** Where kept files live. */
export interface SpecificationRepository {
  list(environment: string, partnerId?: string): Promise<SpecificationInfo[]>;
  /** How many are kept in the environment, and their bytes. */
  usage(environment: string): Promise<{ count: number; bytes: number }>;
  find(
    environment: string,
    kind: SpecificationKind,
    name: string,
  ): Promise<SpecificationInfo | undefined>;
  /** The info and the content, or undefined. */
  get(
    environment: string,
    id: string,
  ): Promise<{ info: SpecificationInfo; content: Uint8Array } | undefined>;
  insert(info: SpecificationInfo, content: Uint8Array): Promise<void>;
  /** What was deleted, or undefined when there was none. */
  delete(environment: string, id: string): Promise<SpecificationInfo | undefined>;
}

export class SpecificationError extends Error {
  override readonly name = "SpecificationError";
  readonly statusCode: number;
  /** Its message is for the caller: it names no content. */
  readonly expose = true;
  constructor(statusCode: 404 | 409 | 422, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** In memory, for tests and the first releases, with the same contract as PostgreSQL's. */
export class InMemorySpecificationRepository implements SpecificationRepository {
  readonly #rows = new Map<string, { info: SpecificationInfo; content: Uint8Array }>();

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

  async insert(info: SpecificationInfo, content: Uint8Array): Promise<void> {
    if (await this.find(info.environment, info.kind, info.name)) {
      throw new SpecificationError(409, `A ${info.kind} named "${info.name}" is already kept.`);
    }
    if (overLimits(await this.usage(info.environment), info.size)) {
      throw new SpecificationError(409, LIMITS_MESSAGE);
    }
    // A copy: what the caller does with its buffer afterwards changes nothing kept.
    this.#rows.set(info.id, { info, content: Uint8Array.from(content) });
  }

  async delete(environment: string, id: string): Promise<SpecificationInfo | undefined> {
    const found = await this.get(environment, id);
    if (found !== undefined) this.#rows.delete(id);
    return found?.info;
  }
}

/** UTF-8 that decodes and encodes back to the same bytes: shown as text, else in base64. */
function asText(bytes: Uint8Array): string | undefined {
  try {
    // ignoreBOM: a leading byte order mark is part of the file, and is given back.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export class SpecificationService {
  readonly #configuration: ConfigurationService;
  readonly #repository: SpecificationRepository;
  readonly #now: () => Date;

  constructor(options: {
    readonly configuration: ConfigurationService;
    readonly repository?: SpecificationRepository | undefined;
    readonly now?: () => Date;
  }) {
    this.#configuration = options.configuration;
    this.#repository = options.repository ?? new InMemorySpecificationRepository();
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
   * Keeps the content. The same kind and name with the same content gives back the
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
        kept.sha256 === sha256
          ? `A ${input.kind} named "${input.name}" is already kept for another partner: delete it first, or take it in under another name.`
          : `A ${input.kind} named "${input.name}" is already kept, with another content: delete it first.`,
      );
    }
    // Said before anything is written; the store checks again as it inserts, for requests that
    // arrive together.
    if (overLimits(await this.#repository.usage(key), input.content.byteLength)) {
      throw new SpecificationError(409, LIMITS_MESSAGE);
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
      await this.#repository.insert(info, input.content);
    } catch (error) {
      // Another request kept the same name meanwhile: the same content is the same answer. Any
      // other failure is given as it is.
      if (!(error instanceof SpecificationError && error.statusCode === 409)) throw error;
      const now = await this.#repository.find(key, input.kind, input.name);
      if (now?.sha256 === sha256 && now.partnerId === info.partnerId) {
        return { info: now, created: false };
      }
      throw error;
    }
    return { info, created: true };
  }

  /** The content: as text when it is UTF-8, else in base64. */
  async read(
    environment: string,
    id: string,
  ): Promise<{ info: SpecificationInfo; encoding: "text" | "base64"; content: string }> {
    const found = await this.#repository.get(this.#configuration.environment(environment).key, id);
    if (found === undefined)
      throw new SpecificationError(404, "There is no such specification or sample.");
    const bytes = found.content;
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
