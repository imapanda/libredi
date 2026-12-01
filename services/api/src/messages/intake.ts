import {
  type DuplicateCheck,
  type IntakeArchive,
  MemoryDuplicateCheck,
  MemoryIntakeArchive,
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
}

/** A reference to the archive that does not match what it holds. */
export class ArchiveMismatch extends Error {
  override readonly name = "ArchiveMismatch";
  readonly statusCode = 422;
}

export interface IntakeResult {
  readonly message: StoredMessage;
  /** True when the request repeats an intake already recorded (same idempotency key). */
  readonly replayed: boolean;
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
  readonly #now: () => Date;

  constructor(dependencies: IntakeDependencies = {}) {
    this.#archive = dependencies.archive ?? new MemoryIntakeArchive();
    this.#duplicates = dependencies.duplicates ?? new MemoryDuplicateCheck();
    this.#messages = dependencies.messages ?? new MemoryMessageRepository();
    this.#now = dependencies.now ?? (() => new Date());
  }

  /** Receives the bytes of a file: archives them, then records the message. */
  async receive(request: IntakeRequest): Promise<IntakeResult> {
    const sha256 = sha256Of(request.bytes);
    const earlier = await this.#earlier(request.environment, request.idempotencyKey, sha256);
    if (earlier !== undefined) return earlier;
    // 1. The bytes, before anything refers to them.
    const stored = await this.#archive.put(request.bytes, { expectedSha256: sha256 });
    // 2. The record.
    return this.#record({
      ...request,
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
    return this.#record({ ...request, receivedAt: request.receivedAt });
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
    partnerId?: string | undefined;
    endpointId?: string | undefined;
    fileName?: string | undefined;
    idempotencyKey?: string | undefined;
    sha256: string;
    size: number;
    receivedAt: Date;
  }): Promise<IntakeResult> {
    const id = uuidv7(this.#now().getTime());
    const partnerId = file.partnerId ?? null;
    const verdict = await this.#duplicates.check({
      messageId: id,
      environment: file.environment,
      direction: "inbound",
      partnerId,
      contentSha256: file.sha256,
      interchanges: [],
    });
    const message: StoredMessage = {
      id,
      environment: file.environment,
      direction: "inbound",
      partnerId,
      endpointId: file.endpointId ?? null,
      fileSha256: file.sha256,
      fileName: file.fileName ?? null,
      size: file.size,
      state: verdict.duplicate ? "duplicate" : "received",
      duplicateOf: verdict.duplicate ? verdict.duplicateOf : null,
      receivedAt: file.receivedAt,
    };
    try {
      await this.#messages.insert(message, file.idempotencyKey);
    } catch (error) {
      // Two requests with the same key at the same moment: the other one recorded first.
      if (!(error instanceof IdempotencyKeyTaken)) throw error;
      const earlier = await this.#messages.findById(error.existingId);
      if (earlier === undefined) throw error;
      return this.#replay(earlier, file.sha256);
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
