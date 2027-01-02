import { createHash } from "node:crypto";
import type { JobEnvelope } from "@libredi/contracts/jobs";
import type { MessageRepository } from "./repository.ts";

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
  /**
   * Stores the bytes under their SHA-256, part by part as they come; storing the same bytes again
   * changes nothing, and a content that fails on the way leaves nothing.
   */
  put(
    content: Uint8Array | AsyncIterable<Uint8Array>,
    options?: { expectedSha256?: Sha256 },
  ): Promise<{ sha256: Sha256; size: number; created: boolean }>;
  /**
   * The bytes stored under this SHA-256, part by part. Throws when they are missing, and, before the
   * last part, when they are damaged.
   */
  read(sha256: Sha256): AsyncIterable<Uint8Array>;
  /** The size of the object, or undefined when the archive does not hold it. */
  stat(sha256: Sha256): Promise<{ size: number } | undefined>;
}

export class MemoryIntakeArchive implements IntakeArchive {
  readonly objects = new Map<Sha256, Uint8Array>();

  async put(
    content: Uint8Array | AsyncIterable<Uint8Array>,
    options: { expectedSha256?: Sha256 } = {},
  ) {
    const parts: Uint8Array[] = [];
    if (content instanceof Uint8Array) parts.push(content);
    else for await (const part of content) parts.push(part);
    const bytes = new Uint8Array(Buffer.concat(parts));
    const sha256 = sha256Of(bytes);
    if (options.expectedSha256 !== undefined && options.expectedSha256 !== sha256) {
      throw new Error(`the bytes hash to ${sha256}, not ${options.expectedSha256}`);
    }
    const created = !this.objects.has(sha256);
    if (created) this.objects.set(sha256, bytes);
    return { sha256, size: bytes.byteLength, created };
  }

  async stat(sha256: Sha256): Promise<{ size: number } | undefined> {
    const bytes = this.objects.get(sha256);
    return bytes === undefined ? undefined : { size: bytes.byteLength };
  }

  async *read(sha256: Sha256): AsyncIterable<Uint8Array> {
    const bytes = this.objects.get(sha256);
    if (bytes === undefined) throw new Error(`no object ${sha256} in the archive`);
    // As @libredi/archive does: bytes that no longer match their address are refused.
    if (sha256Of(bytes) !== sha256) throw new Error(`object ${sha256} is damaged`);
    yield new Uint8Array(bytes);
  }
}

/** The `Intake` of @libredi/duplicates. */
export interface DuplicateIntake {
  readonly messageId: string;
  readonly environment: string;
  readonly direction: "inbound" | "outbound";
  readonly partnerId: string | null;
  /**
   * The endpoint the file came through. A file of the ERP has no partner at intake, and is
   * recorded with the partner of its endpoint's flow (#427): the check must look for that one.
   */
  readonly endpointId?: string | null;
  readonly contentSha256: Sha256;
  /** Empty at intake: interchanges are claimed once the worker has read the file. */
  readonly interchanges: readonly never[];
}

/** The `Verdict` of @libredi/duplicates. */
export type DuplicateVerdict =
  { readonly duplicate: false } | { readonly duplicate: true; readonly duplicateOf: string };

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

/** The ports one unit of work of the intake writes through. */
export interface IntakePorts {
  readonly duplicates: DuplicateCheck;
  readonly messages: MessageRepository;
  readonly queue: ProcessingQueue;
}

/**
 * The claim of the duplicate keys, the record of the message and its `message.parse` job, together
 * or not at all (ADR 10: a job leaves with the state change that triggers it). On PostgreSQL, one
 * transaction on one connection; in memory, what was done is undone when `work` fails.
 */
export interface IntakeUnitOfWork {
  run<T>(work: (ports: IntakePorts) => Promise<T>): Promise<T>;
}

/**
 * The unit of work in memory: the ports as they are, and on failure the claims given back, the
 * message removed and its job taken off the queue. One request at a time touches them, as the
 * event loop runs it to the end of each await.
 */
export class MemoryIntakeUnitOfWork implements IntakeUnitOfWork {
  readonly #ports: IntakePorts;

  constructor(ports: IntakePorts) {
    this.#ports = ports;
  }

  async run<T>(work: (ports: IntakePorts) => Promise<T>): Promise<T> {
    const claimed: string[] = [];
    const inserted: string[] = [];
    const queued: number[] = [];
    const ports: IntakePorts = {
      duplicates: {
        check: async (intake) => {
          claimed.push(intake.messageId);
          return this.#ports.duplicates.check(intake);
        },
        release: (id) => this.#ports.duplicates.release(id),
      },
      messages: {
        insert: async (message, key) => {
          await this.#ports.messages.insert(message, key);
          inserted.push(message.id);
        },
        replay: async (record) => {
          const result = await this.#ports.messages.replay(record);
          if (!result.replayed) inserted.push(result.message.id);
          return result;
        },
        findById: (id) => this.#ports.messages.findById(id),
        takenOver: (ids) => this.#ports.messages.takenOver(ids),
        findByIdempotencyKey: (environment, key) =>
          this.#ports.messages.findByIdempotencyKey(environment, key),
        list: (filter) => this.#ports.messages.list(filter),
        history: (id) => this.#ports.messages.history(id),
        resendAcknowledgement: (environment, id, sha256) =>
          this.#ports.messages.resendAcknowledgement(environment, id, sha256),
        flowOf: (id) => this.#ports.messages.flowOf(id),
        counts: (environment, since) => this.#ports.messages.counts(environment, since),
        partnerUsage: (environment, partnerId, day, recent) =>
          this.#ports.messages.partnerUsage(environment, partnerId, day, recent),
      },
      queue: {
        send: async (queue, job, group) => {
          await this.#ports.queue.send(queue, job, group);
          const sent = (this.#ports.queue as Partial<MemoryProcessingQueue>).sent;
          if (sent !== undefined) queued.push(sent.length - 1);
        },
      },
    };
    try {
      return await work(ports);
    } catch (error) {
      const sent = (this.#ports.queue as Partial<MemoryProcessingQueue>).sent;
      for (const index of queued.reverse()) sent?.splice(index, 1);
      const messages = this.#ports.messages as { remove?: (id: string) => void };
      for (const id of inserted) messages.remove?.(id);
      for (const id of claimed) await this.#ports.duplicates.release(id);
      throw error;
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
  /** `group`: whose job it is (processingGroup); the groups of a queue are served in turn. */
  send(queue: string, job: JobEnvelope, group?: string): Promise<void>;
}

/**
 * The group of a message's job (#811): its partner, as the worker names it for the steps that
 * follow, or its endpoint for a file of the ERP, whose partner is not known yet. One partner's
 * 100,000 files then take turns with the others' instead of going first.
 */
export const processingGroup = (message: {
  readonly environment: string;
  readonly partnerId: string | null;
  readonly endpointId: string | null;
}): string =>
  `${message.environment}/${message.partnerId ?? (message.endpointId === null ? "" : `endpoint/${message.endpointId}`)}`;

export class MemoryProcessingQueue implements ProcessingQueue {
  readonly sent: { queue: string; job: JobEnvelope }[] = [];
  /** The group of each job sent, in the same order. */
  readonly groups: (string | undefined)[] = [];

  async send(queue: string, job: JobEnvelope, group?: string): Promise<void> {
    this.sent.push({ queue, job });
    this.groups.push(group);
  }
}

/**
 * The endpoints of the configuration, as the intake needs them: a file that came through an
 * endpoint of a partner is inbound; through an endpoint of the ERP (no partner), outbound.
 */
export interface EndpointDirectory {
  /**
   * The endpoint named by its id or, as the connectors name endpoints, by its name: its id, its
   * partner (null for the ERP), its kind, and the largest file it takes when its settings say
   * (`maxFileBytes`, #398). Undefined when it does not exist in that environment.
   */
  endpoint(environment: string, idOrName: string): Promise<KnownEndpoint | undefined>;
  /**
   * The partner of that id, when it is one of the environment (#480). A directory without it checks
   * no partner: the configuration has it, so the api does.
   */
  partner?(environment: string, id: string): Promise<KnownPartner | undefined>;
}

/** An endpoint as the intake needs it. */
export interface KnownEndpoint {
  readonly id: string;
  readonly partnerId: string | null;
  readonly kind?: string | undefined;
  readonly maxFileBytes?: number | undefined;
  /** False: no file comes in through it. */
  readonly enabled: boolean;
}

/** A partner as the intake needs it. */
export interface KnownPartner {
  /** False: no file of its comes in. */
  readonly active: boolean;
}

/** No configuration: every endpoint is unknown. */
export const NO_ENDPOINTS: EndpointDirectory = { endpoint: async () => undefined };
