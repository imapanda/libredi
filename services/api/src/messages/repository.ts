export type MessageState =
  | "received"
  | "duplicate"
  | "parsed"
  | "validated"
  | "mapped"
  | "delivered"
  | "acknowledged"
  | "failed";

export interface StoredMessage {
  readonly id: string;
  readonly environment: string;
  readonly direction: "inbound" | "outbound";
  readonly partnerId: string | null;
  readonly endpointId: string | null;
  readonly fileSha256: string;
  readonly fileName: string | null;
  readonly size: number;
  readonly state: MessageState;
  readonly duplicateOf: string | null;
  readonly receivedAt: Date;
}

/** Thrown by insert when another message already holds the idempotency key. */
export class IdempotencyKeyTaken extends Error {
  override readonly name = "IdempotencyKeyTaken";
  readonly existingId: string;
  constructor(existingId: string) {
    super(`the idempotency key is already used by message ${existingId}`);
    this.existingId = existingId;
  }
}

/**
 * Thrown by insert when another original already holds the same content (environment, direction,
 * partner, SHA-256): a copy that arrived at the same moment as the original and passed the
 * duplicate check before the original was recorded. The intake records it as a duplicate.
 */
export class ContentTaken extends Error {
  override readonly name = "ContentTaken";
  readonly existingId: string;
  constructor(existingId: string) {
    super(`the same content is already the original message ${existingId}`);
    this.existingId = existingId;
  }
}

/** What a list of messages is filtered on. Messages come newest first (ids are UUID v7). */
export interface MessageFilter {
  readonly environment: string;
  readonly state?: MessageState | undefined;
  readonly partnerId?: string | undefined;
  readonly receivedFrom?: Date | undefined;
  readonly receivedTo?: Date | undefined;
  /** Text found in the file name or the id, ignoring case. */
  readonly text?: string | undefined;
  /** Only messages older than this id: where the previous page stopped. */
  readonly before?: string | undefined;
  readonly limit: number;
}

/**
 * Where messages are recorded. In memory for now; the PostgreSQL implementation writes
 * api.messages of the data model (PR #237) and needs a unique idempotency key per environment.
 */
export interface MessageRepository {
  /**
   * Records a message, with the idempotency key of its intake if any. Atomic: when the key is
   * already held, nothing is recorded and IdempotencyKeyTaken is thrown; when an original already
   * holds the content of an original, ContentTaken.
   */
  insert(message: StoredMessage, idempotencyKey?: string): Promise<void>;
  findById(id: string): Promise<StoredMessage | undefined>;
  findByIdempotencyKey(environment: string, key: string): Promise<StoredMessage | undefined>;
  /** At most `limit` messages that match, newest first. */
  list(filter: MessageFilter): Promise<StoredMessage[]>;
}

export class MemoryMessageRepository implements MessageRepository {
  readonly #messages = new Map<string, StoredMessage>();
  readonly #keys = new Map<string, string>();

  async insert(message: StoredMessage, idempotencyKey?: string): Promise<void> {
    if (this.#messages.has(message.id)) throw new Error(`message ${message.id} already exists`);
    if (idempotencyKey !== undefined) {
      const slot = JSON.stringify([message.environment, idempotencyKey]);
      const existing = this.#keys.get(slot);
      if (existing !== undefined) throw new IdempotencyKeyTaken(existing);
      this.#keys.set(slot, message.id);
    }
    this.#messages.set(message.id, message);
  }

  async findById(id: string): Promise<StoredMessage | undefined> {
    return this.#messages.get(id);
  }

  async findByIdempotencyKey(environment: string, key: string): Promise<StoredMessage | undefined> {
    const id = this.#keys.get(JSON.stringify([environment, key]));
    return id === undefined ? undefined : this.#messages.get(id);
  }

  /** Undoes an insert of the same unit of work that failed later (see MemoryIntakeUnitOfWork). */
  remove(id: string): void {
    this.#messages.delete(id);
    for (const [slot, owner] of this.#keys) if (owner === id) this.#keys.delete(slot);
  }

  async list(filter: MessageFilter): Promise<StoredMessage[]> {
    const text = filter.text?.toLowerCase();
    return [...this.#messages.values()]
      .filter(
        (message) =>
          message.environment === filter.environment &&
          (filter.state === undefined || message.state === filter.state) &&
          (filter.partnerId === undefined || message.partnerId === filter.partnerId) &&
          (filter.receivedFrom === undefined || message.receivedAt >= filter.receivedFrom) &&
          (filter.receivedTo === undefined || message.receivedAt < filter.receivedTo) &&
          (filter.before === undefined || message.id < filter.before) &&
          (text === undefined ||
            message.id.includes(text) ||
            (message.fileName?.toLowerCase().includes(text) ?? false)),
      )
      .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .slice(0, filter.limit);
  }
}
