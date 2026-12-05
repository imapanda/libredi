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
  /** The message this one replays, when a person replayed it. */
  readonly replayOf: string | null;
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

/** The states a message is replayed from: it has ended, one way or the other. */
export const REPLAYABLE_STATES: readonly MessageState[] = ["failed", "delivered", "acknowledged"];

/**
 * A replay the rules refuse: no such message (404), a key used for another message or a state that
 * is not replayed (409), or versions that do not fit (422). On PostgreSQL, `api.replay_message`
 * raises them (foreign_key_violation, unique_violation, object_not_in_prerequisite_state,
 * invalid_parameter_value) and the adapter turns them into this.
 */
export class ReplayRefused extends Error {
  override readonly name = "ReplayRefused";
  readonly statusCode: 404 | 409 | 422;
  constructor(statusCode: 404 | 409 | 422, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** A mapping version a replay runs, as the configuration has it. */
export interface ReplayVersion {
  readonly mappingId: string;
  readonly version: number;
  readonly status: "draft" | "promoted" | "retired";
}

/** What `MessageRepository.replay` records: the arguments of `api.replay_message`. */
export interface ReplayRecord {
  /** The id of the new message, when this call makes it. */
  readonly id: string;
  readonly originalId: string;
  readonly environment: string;
  /** Whether the environment is production: a draft version is refused there. */
  readonly production: boolean;
  readonly versions: readonly ReplayVersion[];
  readonly actor: { readonly kind: "token"; readonly id: string };
  readonly reason: string | null;
  readonly idempotencyKey: string | null;
  readonly at: Date;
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
  /**
   * Records the replay of a message as a new message linked to it, with the rules of
   * `api.replay_message` (migration 0010): the same idempotency key gives back the replay it made
   * (`replayed`), and a key used for another message is refused; the original must be failed,
   * delivered or acknowledged; production replays with promoted versions only. The original keeps
   * its state and history. Throws ReplayRefused. On PostgreSQL it calls `api.replay_message`,
   * which also checks the versions against the mappings of the message's flow, in order, and
   * writes `message.replay` to the audit log.
   */
  replay(record: ReplayRecord): Promise<{ message: StoredMessage; replayed: boolean }>;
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

  async replay(record: ReplayRecord): Promise<{ message: StoredMessage; replayed: boolean }> {
    const original = this.#messages.get(record.originalId);
    if (original === undefined || original.environment !== record.environment) {
      throw new ReplayRefused(404, "There is no message with this id in this environment.");
    }
    if (record.idempotencyKey !== null) {
      const earlier = await this.findByIdempotencyKey(record.environment, record.idempotencyKey);
      if (earlier !== undefined) {
        if (earlier.replayOf !== original.id) {
          throw new ReplayRefused(
            409,
            `This Idempotency-Key was used for message ${earlier.id}. Use a new key for a new replay.`,
          );
        }
        return { message: earlier, replayed: true };
      }
    }
    if (!REPLAYABLE_STATES.includes(original.state)) {
      throw new ReplayRefused(
        409,
        `A message is replayed once failed, delivered or acknowledged; this one is ${original.state}.`,
      );
    }
    const draft = record.versions.find((version) => version.status === "draft");
    if (record.production && draft !== undefined) {
      throw new ReplayRefused(
        422,
        `Version ${draft.version} of mapping ${draft.mappingId} is a draft: production replays with promoted versions only.`,
      );
    }
    const message: StoredMessage = {
      ...original,
      id: record.id,
      state: "received",
      duplicateOf: null,
      replayOf: original.id,
      receivedAt: record.at,
    };
    try {
      await this.insert(message, record.idempotencyKey ?? undefined);
    } catch (error) {
      // Two requests with the same key at the same moment: the one that lost gives the winner's.
      if (!(error instanceof IdempotencyKeyTaken)) throw error;
      const winner = this.#messages.get(error.existingId);
      if (winner?.replayOf !== original.id) {
        throw new ReplayRefused(
          409,
          `This Idempotency-Key was used for message ${error.existingId}. Use a new key for a new replay.`,
        );
      }
      return { message: winner, replayed: true };
    }
    return { message, replayed: false };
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
