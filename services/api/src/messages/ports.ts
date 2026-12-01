import { createHash } from "node:crypto";
import type { JobEnvelope } from "@libredi/contracts/jobs";

/**
 * What the intake needs from the archive and from duplicate detection. The shapes are those of
 * `@libredi/archive` (`Archive.put`, PR #229) and `@libredi/duplicates` (`checkIntake`, PR #249),
 * so that their implementations plug in unchanged once they are merged. Until then, the in-memory
 * implementations below serve the tests and a service running without storage.
 */

export type Sha256 = string;

export function sha256Of(bytes: Uint8Array): Sha256 {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface IntakeArchive {
  /** Stores the bytes under their SHA-256; storing the same bytes again changes nothing. */
  put(
    content: Uint8Array,
    options?: { expectedSha256?: Sha256 },
  ): Promise<{ sha256: Sha256; size: number; created: boolean }>;
  /** The bytes stored under this SHA-256; throws when they are missing or damaged. */
  get(sha256: Sha256): Promise<Uint8Array>;
  /** The size of the object, or undefined when the archive does not hold it. */
  stat(sha256: Sha256): Promise<{ size: number } | undefined>;
}

export class MemoryIntakeArchive implements IntakeArchive {
  readonly objects = new Map<Sha256, Uint8Array>();

  async put(content: Uint8Array, options: { expectedSha256?: Sha256 } = {}) {
    const sha256 = sha256Of(content);
    if (options.expectedSha256 !== undefined && options.expectedSha256 !== sha256) {
      throw new Error(`the bytes hash to ${sha256}, not ${options.expectedSha256}`);
    }
    const created = !this.objects.has(sha256);
    if (created) this.objects.set(sha256, new Uint8Array(content));
    return { sha256, size: content.byteLength, created };
  }

  async stat(sha256: Sha256): Promise<{ size: number } | undefined> {
    const bytes = this.objects.get(sha256);
    return bytes === undefined ? undefined : { size: bytes.byteLength };
  }

  async get(sha256: Sha256): Promise<Uint8Array> {
    const bytes = this.objects.get(sha256);
    if (bytes === undefined) throw new Error(`no object ${sha256} in the archive`);
    // As @libredi/archive does: bytes that no longer match their address are refused.
    if (sha256Of(bytes) !== sha256) throw new Error(`object ${sha256} is damaged`);
    return new Uint8Array(bytes);
  }
}

/** The `Intake` of @libredi/duplicates. */
export interface DuplicateIntake {
  readonly messageId: string;
  readonly environment: string;
  readonly direction: "inbound" | "outbound";
  readonly partnerId: string | null;
  readonly contentSha256: Sha256;
  /** Empty at intake: interchanges are claimed once the worker has read the file. */
  readonly interchanges: readonly never[];
}

/** The `Verdict` of @libredi/duplicates. */
export type DuplicateVerdict =
  | { readonly duplicate: false }
  | { readonly duplicate: true; readonly duplicateOf: string };

export interface DuplicateCheck {
  /** Claims the keys of the message, atomically: the first message to claim a key is the original. */
  check(intake: DuplicateIntake): Promise<DuplicateVerdict>;
  /**
   * Gives back the keys a message claimed, when it could not be recorded after all. In
   * PostgreSQL the claim and the record are one transaction, and a rollback does this.
   */
  release(messageId: string): Promise<void>;
}

/** The content key of @libredi/duplicates: environment, direction, partner, SHA-256. */
export class MemoryDuplicateCheck implements DuplicateCheck {
  readonly #owners = new Map<string, string>();

  async check(intake: DuplicateIntake): Promise<DuplicateVerdict> {
    const key = JSON.stringify([
      intake.environment,
      intake.direction,
      intake.partnerId,
      intake.contentSha256,
    ]);
    const owner = this.#owners.get(key);
    if (owner !== undefined && owner !== intake.messageId) {
      return { duplicate: true, duplicateOf: owner };
    }
    this.#owners.set(key, intake.messageId);
    return { duplicate: false };
  }

  async release(messageId: string): Promise<void> {
    for (const [key, owner] of this.#owners) {
      if (owner === messageId) this.#owners.delete(key);
    }
  }
}

/** The queue of the steps of the worker (#316). */
export const MESSAGES_QUEUE = "messages";

/**
 * Where jobs for the worker go. The PostgreSQL implementation sends them with pgmq in the
 * transaction that records the message (ADR 10: a job leaves with the state change that
 * triggers it); in memory, they are kept for the tests and a service without a database.
 */
export interface ProcessingQueue {
  send(queue: string, job: JobEnvelope): Promise<void>;
}

export class MemoryProcessingQueue implements ProcessingQueue {
  readonly sent: { queue: string; job: JobEnvelope }[] = [];

  async send(queue: string, job: JobEnvelope): Promise<void> {
    this.sent.push({ queue, job });
  }
}

/**
 * The endpoints of the configuration, as the intake needs them: a file that came through an
 * endpoint of a partner is inbound; through an endpoint of the ERP (no partner), outbound.
 */
export interface EndpointDirectory {
  /** The partner of the endpoint (null for the ERP), or undefined when it does not exist there. */
  endpoint(
    environment: string,
    endpointId: string,
  ): Promise<{ partnerId: string | null } | undefined>;
}

/** No configuration: every endpoint is unknown. */
export const NO_ENDPOINTS: EndpointDirectory = { endpoint: async () => undefined };
