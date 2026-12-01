import {
  type DuplicateCheck,
  type EndpointDirectory,
  type IntakeArchive,
  MESSAGES_QUEUE,
  MemoryDuplicateCheck,
  MemoryIntakeArchive,
  MemoryProcessingQueue,
  NO_ENDPOINTS,
  type ProcessingQueue,
  sha256Of,
} from "./ports.ts";
import {
  IdempotencyKeyTaken,
  MemoryMessageRepository,
  type MessageFilter,
  type MessageRepository,
  type StoredMessage,
} from "./repository.ts";
import { uuidv7 } from "./uuid.ts";

export interface IntakeRequest {
  readonly environment: string;
  readonly partnerId?: string | undefined;
  readonly fileName?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly bytes: Uint8Array;
  /** W3C trace context of the request, carried by the job of the worker. */
  readonly traceparent?: string | undefined;
}

export interface ArchivedIntakeRequest {
  readonly environment: string;
  readonly sha256: string;
  readonly size: number;
  readonly receivedAt: Date;
  readonly idempotencyKey: string;
  readonly endpointId?: string | undefined;
  readonly partnerId?: string | undefined;
  readonly fileName?: string | undefined;
  readonly traceparent?: string | undefined;
}

/** The environments contracts/jobs knows; a job of another one cannot be sent. */
function isJobEnvironment(environment: string): environment is "test" | "production" {
  return environment === "test" || environment === "production";
}

/** A reference that does not match what the archive or the configuration holds. */
export class ArchiveMismatch extends Error {
  override readonly name = "ArchiveMismatch";
  readonly statusCode = 422;
}

export interface IntakeResult {
  readonly message: StoredMessage;
  /** True when the request repeats an intake already recorded (same idempotency key). */
  readonly replayed: boolean;
}

/** A replay that cannot be made: no such message (404), not now (409), or a wrong version (422). */
export class ReplayRefused extends Error {
  override readonly name = "ReplayRefused";
  readonly statusCode: 404 | 409 | 422;
  constructor(statusCode: 404 | 409 | 422, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export interface ReplayRequest {
  readonly environment: string;
  readonly messageId: string;
  readonly mappings: readonly { readonly mappingId: string; readonly version: number }[];
  readonly reason?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly traceparent?: string | undefined;
}

/** What a replay needs from the configuration. */
export interface ReplayPolicy {
  isProduction(environment: string): boolean;
  versionExists(mappingId: string, version: number): Promise<boolean>;
}

/** The same idempotency key was sent with other bytes: a caller bug, never silently accepted. */
export class IdempotencyConflict extends Error {
  override readonly name = "IdempotencyConflict";
  readonly statusCode = 409;
  constructor(existingId: string) {
    super(
      `This Idempotency-Key was used for message ${existingId}, with other bytes. Use a new key for a new file.`,
    );
  }
}

export interface IntakeDependencies {
  readonly archive?: IntakeArchive;
  readonly duplicates?: DuplicateCheck;
  readonly messages?: MessageRepository;
  readonly queue?: ProcessingQueue;
  /** Where the direction of a file comes from: the endpoint it came through. */
  readonly endpoints?: EndpointDirectory;
  readonly now?: () => Date;
}

/**
 * Receives a file: archive first, then the record, then the answer (reliability rule 1). Every
 * step can be repeated safely: the archive is content-addressed, the idempotency key returns the
 * first record, and a file received again is recorded as a duplicate of the original.
 */
export class IntakeService {
  readonly #archive: IntakeArchive;
  readonly #duplicates: DuplicateCheck;
  readonly #messages: MessageRepository;
  readonly #queue: ProcessingQueue;
  readonly #endpoints: EndpointDirectory;
  readonly #now: () => Date;

  constructor(dependencies: IntakeDependencies = {}) {
    this.#archive = dependencies.archive ?? new MemoryIntakeArchive();
    this.#duplicates = dependencies.duplicates ?? new MemoryDuplicateCheck();
    this.#messages = dependencies.messages ?? new MemoryMessageRepository();
    this.#queue = dependencies.queue ?? new MemoryProcessingQueue();
    this.#endpoints = dependencies.endpoints ?? NO_ENDPOINTS;
    this.#now = dependencies.now ?? (() => new Date());
  }

  /** Receives the bytes of a file: archives them, then records the message. */
  async receive(request: IntakeRequest): Promise<IntakeResult> {
    const sha256 = sha256Of(request.bytes);
    const earlier = await this.#earlier(request.environment, request.idempotencyKey, sha256);
    if (earlier !== undefined) return earlier;
    // 1. The bytes, before anything refers to them.
    const stored = await this.#archive.put(request.bytes, { expectedSha256: sha256 });
    // 2. The record. Without an endpoint, a file sent to the api is a partner's: inbound.
    return this.#record({
      ...request,
      direction: "inbound",
      sha256: stored.sha256,
      size: stored.size,
      receivedAt: this.#now(),
    });
  }

  /**
   * Records a file that a connector has already written to the archive (ADR 10: the bytes do
   * not travel twice). The archive must hold it with the size given.
   */
  async receiveArchived(request: ArchivedIntakeRequest): Promise<IntakeResult> {
    const earlier = await this.#earlier(
      request.environment,
      request.idempotencyKey,
      request.sha256,
    );
    if (earlier !== undefined) return earlier;
    const stat = await this.#archive.stat(request.sha256);
    if (stat === undefined) {
      throw new ArchiveMismatch(
        `The archive holds no object ${request.sha256}: write the file first.`,
      );
    }
    if (stat.size !== request.size) {
      throw new ArchiveMismatch(
        `The archive object ${request.sha256} has ${stat.size} bytes, not ${request.size}.`,
      );
    }
    return this.#record({ ...request, ...(await this.#origin(request)) });
  }

  /**
   * The direction of a file and its partner, from the endpoint it came through: an endpoint of a
   * partner receives inbound messages, one of the ERP (no partner) outbound ones. Without an
   * endpoint, inbound.
   */
  async #origin(request: ArchivedIntakeRequest): Promise<{
    direction: "inbound" | "outbound";
    partnerId?: string | undefined;
  }> {
    if (request.endpointId === undefined) return { direction: "inbound" };
    const endpoint = await this.#endpoints.endpoint(request.environment, request.endpointId);
    if (endpoint === undefined) {
      throw new ArchiveMismatch(
        `There is no endpoint ${request.endpointId} in ${request.environment}: its direction is unknown.`,
      );
    }
    // The ERP's endpoint: outbound, for the partner the caller names, if any.
    if (endpoint.partnerId === null) return { direction: "outbound" };
    // A partner's endpoint: the file is that partner's, whatever the caller says.
    if (request.partnerId !== undefined && request.partnerId !== endpoint.partnerId) {
      throw new ArchiveMismatch(
        `Endpoint ${request.endpointId} belongs to partner ${endpoint.partnerId}, not ${request.partnerId}.`,
      );
    }
    return { direction: "inbound", partnerId: endpoint.partnerId };
  }

  /** The message an idempotency key already recorded, if any; 409 when its bytes differ. */
  async #earlier(environment: string, key: string | undefined, sha256: string) {
    if (key === undefined) return undefined;
    const earlier = await this.#messages.findByIdempotencyKey(environment, key);
    return earlier === undefined ? undefined : this.#replay(earlier, sha256);
  }

  /** Records the message of archived bytes, as an original or as a duplicate of one. */
  async #record(file: {
    environment: string;
    direction: "inbound" | "outbound";
    partnerId?: string | undefined;
    endpointId?: string | undefined;
    fileName?: string | undefined;
    idempotencyKey?: string | undefined;
    traceparent?: string | undefined;
    sha256: string;
    size: number;
    receivedAt: Date;
  }): Promise<IntakeResult> {
    const id = uuidv7(this.#now().getTime());
    const partnerId = file.partnerId ?? null;
    const verdict = await this.#duplicates.check({
      messageId: id,
      environment: file.environment,
      direction: file.direction,
      partnerId,
      contentSha256: file.sha256,
      interchanges: [],
    });
    const message: StoredMessage = {
      id,
      environment: file.environment,
      direction: file.direction,
      partnerId,
      endpointId: file.endpointId ?? null,
      fileSha256: file.sha256,
      fileName: file.fileName ?? null,
      size: file.size,
      state: verdict.duplicate ? "duplicate" : "received",
      duplicateOf: verdict.duplicate ? verdict.duplicateOf : null,
      replayOf: null,
      receivedAt: file.receivedAt,
    };
    try {
      await this.#messages.insert(message, file.idempotencyKey);
    } catch (error) {
      // Not recorded: the keys this message claimed go back, or a resend of the same file would be
      // the duplicate of a message that does not exist.
      await this.#duplicates.release(id);
      // Two requests with the same key at the same moment: the other one recorded first.
      if (!(error instanceof IdempotencyKeyTaken)) throw error;
      const earlier = await this.#messages.findById(error.existingId);
      if (earlier === undefined) throw error;
      return this.#replay(earlier, file.sha256);
    }
    // A duplicate is recorded, never processed: only an original starts the pipeline.
    if (message.state === "received" && isJobEnvironment(message.environment)) {
      await this.#queue.send(MESSAGES_QUEUE, {
        type: "message.parse",
        version: 1,
        messageId: message.id,
        environment: message.environment,
        enqueuedAt: this.#now().toISOString(),
        ...(file.traceparent === undefined ? {} : { traceparent: file.traceparent }),
        payload: { fileSha256: message.fileSha256 },
      });
    }
    return { message, replayed: false };
  }

  /**
   * Replays a failed message as a new one (#124; ADR 12's recommendation for #98): the same
   * archived file, a new message linked to the original by `replayOf`, and its processing started
   * with the mapping versions chosen. The original keeps its state and history. Refused in
   * production until the founder decides #98, and for any state but `failed`. The duplicate check
   * is skipped: a replay is a deliberate resend. An idempotency key makes a repeated request
   * return the same replay.
   */
  async replay(request: ReplayRequest, policy: ReplayPolicy): Promise<IntakeResult> {
    if (request.idempotencyKey !== undefined) {
      const earlier = await this.#messages.findByIdempotencyKey(
        request.environment,
        request.idempotencyKey,
      );
      if (earlier !== undefined) {
        if (earlier.replayOf !== request.messageId) {
          throw new ReplayRefused(
            409,
            `This Idempotency-Key was used for message ${earlier.id}. Use a new key for a new replay.`,
          );
        }
        return { message: earlier, replayed: true };
      }
    }
    const original = await this.#messages.findById(request.messageId);
    if (original === undefined || original.environment !== request.environment) {
      throw new ReplayRefused(404, "There is no message with this id in this environment.");
    }
    if (policy.isProduction(request.environment)) {
      throw new ReplayRefused(
        409,
        "Messages are replayed in a test environment only, until replay in production is decided (#98).",
      );
    }
    if (original.state !== "failed") {
      throw new ReplayRefused(
        409,
        `Only a failed message is replayed; this one is ${original.state}.`,
      );
    }
    for (const step of request.mappings) {
      if (!(await policy.versionExists(step.mappingId, step.version))) {
        throw new ReplayRefused(422, `Mapping ${step.mappingId} has no version ${step.version}.`);
      }
    }
    const now = this.#now();
    const message: StoredMessage = {
      ...original,
      id: uuidv7(now.getTime()),
      state: "received",
      duplicateOf: null,
      replayOf: original.id,
      receivedAt: now,
    };
    try {
      await this.#messages.insert(message, request.idempotencyKey);
    } catch (error) {
      if (!(error instanceof IdempotencyKeyTaken)) throw error;
      const earlier = await this.#messages.findById(error.existingId);
      if (earlier === undefined || earlier.replayOf !== request.messageId) throw error;
      return { message: earlier, replayed: true };
    }
    if (isJobEnvironment(message.environment)) {
      await this.#queue.send(MESSAGES_QUEUE, {
        type: "message.parse",
        version: 1,
        messageId: message.id,
        environment: message.environment,
        enqueuedAt: now.toISOString(),
        ...(request.traceparent === undefined ? {} : { traceparent: request.traceparent }),
        payload: {
          fileSha256: message.fileSha256,
          replayOf: original.id,
          mappings: request.mappings.map(({ mappingId, version }) => ({ mappingId, version })),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
        },
      });
    }
    return { message, replayed: false };
  }

  /** A page of messages, and the cursor of the next page when there is one. */
  async list(
    filter: MessageFilter,
  ): Promise<{ items: StoredMessage[]; nextCursor: string | null }> {
    const items = await this.#messages.list({ ...filter, limit: filter.limit + 1 });
    const page = items.slice(0, filter.limit);
    const last = page.at(-1);
    return {
      items: page,
      nextCursor: items.length > filter.limit && last !== undefined ? last.id : null,
    };
  }

  /** The message and its bytes, read back from the archive. */
  async content(id: string): Promise<{ message: StoredMessage; bytes: Uint8Array } | undefined> {
    const message = await this.#messages.findById(id);
    if (message === undefined) return undefined;
    return { message, bytes: await this.#archive.get(message.fileSha256) };
  }

  get(id: string): Promise<StoredMessage | undefined> {
    return this.#messages.findById(id);
  }

  #replay(earlier: StoredMessage, sha256: string): IntakeResult {
    if (earlier.fileSha256 !== sha256) throw new IdempotencyConflict(earlier.id);
    return { message: earlier, replayed: true };
  }
}
