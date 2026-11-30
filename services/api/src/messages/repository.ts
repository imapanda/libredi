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
 * Where messages are recorded. In memory for now; the PostgreSQL implementation writes
 * api.messages of the data model (PR #237) and needs a unique idempotency key per environment.
 */
export interface MessageRepository {
  /**
   * Records a message, with the idempotency key of its intake if any. Atomic: when the key is
   * already held, nothing is recorded and IdempotencyKeyTaken is thrown.
   */
  insert(message: StoredMessage, idempotencyKey?: string): Promise<void>;
  findById(id: string): Promise<StoredMessage | undefined>;
  findByIdempotencyKey(environment: string, key: string): Promise<StoredMessage | undefined>;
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
}
