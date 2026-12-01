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

  async receive(request: IntakeRequest): Promise<IntakeResult> {
    const sha256 = sha256Of(request.bytes);
    const key = request.idempotencyKey;
    if (key !== undefined) {
      const earlier = await this.#messages.findByIdempotencyKey(request.environment, key);
      if (earlier !== undefined) return this.#replay(earlier, sha256);
    }

    // 1. The bytes, before anything refers to them.
    const stored = await this.#archive.put(request.bytes, { expectedSha256: sha256 });

    // 2. The record, as an original or as a duplicate of one.
    const receivedAt = this.#now();
    const id = uuidv7(receivedAt.getTime());
    const partnerId = request.partnerId ?? null;
    const verdict = await this.#duplicates.check({
      messageId: id,
      environment: request.environment,
      direction: "inbound",
      partnerId,
      contentSha256: sha256,
      interchanges: [],
    });
    const message: StoredMessage = {
      id,
      environment: request.environment,
      direction: "inbound",
      partnerId,
      fileSha256: stored.sha256,
      fileName: request.fileName ?? null,
      size: stored.size,
      state: verdict.duplicate ? "duplicate" : "received",
      duplicateOf: verdict.duplicate ? verdict.duplicateOf : null,
      receivedAt,
    };
    try {
      await this.#messages.insert(message, key);
    } catch (error) {
      // Two requests with the same key at the same moment: the other one recorded first.
      if (!(error instanceof IdempotencyKeyTaken)) throw error;
      const earlier = await this.#messages.findById(error.existingId);
      if (earlier === undefined) throw error;
      return this.#replay(earlier, sha256);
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
