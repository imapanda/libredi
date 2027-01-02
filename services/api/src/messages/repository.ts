import type { PartnerUsage } from "./partner-limits.ts";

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
  /** Why it failed, while it is failed (the worker records it); absent otherwise. */
  readonly error?: { readonly code: string; readonly message: string } | undefined;
}

/** The message that took another one over, by replaying it or a replay of it. */
export interface TakenOver {
  readonly id: string;
  readonly state: MessageState;
}

/** The code of a file that mixes interchanges received already with new ones (the worker's). */
export const RECEIVED_IN_PART = "INTERCHANGE_RECEIVED_ALREADY";

/** A message of a file, as the question "would this deliver it again?" reads it. */
export interface Delivering extends TakenOver {
  /**
   * It comes from a duplicate: a copy with other bytes, whose interchanges have the references of
   * the message. The partner may have corrected its orders in it.
   */
  readonly copy?: boolean | undefined;
  /** Whether some of its output files were delivered: the delivery of another failed it. */
  readonly inPart: boolean;
}

/**
 * Why a replay of a message would deliver orders that were delivered, or are on their way, a second
 * time (#665, #686): undefined when it would not. `others` are the messages of the same file, by
 * replays, the newest first. Those the message itself replays are left out, since somebody asked for
 * this one after them, unless they were delivered later (a dead letter sent again).
 */
export function deliversAgain(
  message: Delivering & { readonly errorCode: string | undefined },
  others: readonly Delivering[],
): string | undefined {
  // A duplicate was not processed: its replay may have been, and is among them.
  const other = others.find(
    ({ state, inPart }) => (state !== "failed" && state !== "duplicate") || inPart,
  );
  const which =
    other?.copy === true ? "whose interchanges have the same references" : "of the same file";
  if (message.state !== "failed" && message.state !== "duplicate") {
    return `The message was ${message.state}.`;
  }
  if (message.errorCode === "CONTRL_REJECTED") {
    return "Its file was delivered, and the partner refused it.";
  }
  if (message.errorCode === "UNCONFIRMED") {
    return "The server that took its file did not say whether it kept it: it may have arrived.";
  }
  if (message.inPart) return "Some of its files were delivered before it failed.";
  if (other !== undefined) {
    return other.state === "failed"
      ? `Some files of message ${other.id}, ${which}, were delivered before it failed.`
      : `Message ${other.id}, ${which}, is ${other.state}.`;
  }
  if (message.errorCode === RECEIVED_IN_PART) {
    return "Some interchanges of the file were received already, in another message or twice in this one.";
  }
  return undefined;
}

/** How many messages of a partner (null: none) are in a state. */
export interface StateCount {
  readonly partnerId: string | null;
  readonly state: MessageState;
  readonly count: number;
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
export const REPLAYABLE_STATES: readonly MessageState[] = [
  "failed",
  "delivered",
  "acknowledged",
  "duplicate",
];

/**
 * Whether a message is a partner's acknowledgement (CONTRL) that could not be read: the worker
 * reads one without a flow, so it is replayed without one (#680).
 */
export const isUnreadAcknowledgement = ({
  direction,
  error,
}: Pick<StoredMessage, "direction" | "error">): boolean =>
  // Outbound, CONTRL_REJECTED is an interchange of ours that the partner refused.
  direction === "inbound" && (error?.code.startsWith("CONTRL_") ?? false);

/**
 * A replay the rules refuse: no such message (404), a key used for another message or a state that
 * is not replayed (409), or versions that do not fit (422). On PostgreSQL, `api.replay_message`
 * raises them (foreign_key_violation, unique_violation, object_not_in_prerequisite_state,
 * invalid_parameter_value) and the adapter turns them into this.
 */
export class ReplayRefused extends Error {
  override readonly name = "ReplayRefused";
  readonly statusCode: 404 | 409 | 422;
  /** For programs, when they tell this refusal from the others of its status. */
  readonly problemCode: string | undefined;
  constructor(statusCode: 404 | 409 | 422, message: string, problemCode?: string) {
    super(message);
    this.statusCode = statusCode;
    this.problemCode = problemCode;
  }
}

/** Refuses the replay of a message that is still in progress. */
export function checkReplayable({ state }: Pick<StoredMessage, "state">): void {
  if (REPLAYABLE_STATES.includes(state)) return;
  throw new ReplayRefused(
    409,
    `A message is replayed once failed, delivered, acknowledged or found a duplicate; this one is ${state}.`,
  );
}

/** Codes of a message that the worker gave up, or refused, before it said what the file is. */
const NOT_READ: readonly string[] = ["PROCESSING_STOPPED", "TOO_MANY_SENDERS"];

/**
 * Whether a message may be replayed without a flow (#680), as it was received: an acknowledgement
 * that could not be read, or a file that the worker did not get to read, which may be one.
 */
export const needsNoFlow = (message: Pick<StoredMessage, "direction" | "error">): boolean =>
  isUnreadAcknowledgement(message) ||
  (message.direction === "inbound" && NOT_READ.includes(message.error?.code ?? ""));

/** A replay that would deliver again what was delivered, and does not say that it wants to. */
export class WouldDeliverAgain extends ReplayRefused {
  constructor(why: string) {
    super(
      409,
      `${why} Replaying this one delivers the same file again: ask for it with deliverAgain.`,
      "WOULD_DELIVER_AGAIN",
    );
  }
}

/**
 * A duplicate is replayed by somebody who looked at its orders (#680): the partner's references
 * started again, and it holds new ones. It is another decision than to deliver a file twice.
 */
export function checkDuplicate(
  message: Pick<StoredMessage, "state" | "duplicateOf">,
  record: Pick<ReplayRecord, "newOrders">,
): void {
  if (message.state !== "duplicate" || record.newOrders) return;
  throw new ReplayRefused(
    409,
    `The message is a duplicate: its interchanges have the references of message ${message.duplicateOf}, received before. Look at its orders, and replay it if they are new: say so with newOrders.`,
    "DUPLICATE_TO_CONFIRM",
  );
}

/** A replay of a duplicate with the bytes of its original: that one is the message to replay. */
export class SameFile extends ReplayRefused {
  constructor(originalId: string) {
    super(
      409,
      `The message is a copy of message ${originalId}, with the same bytes: replay that one.`,
    );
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
  /** Whether the caller wants the file delivered again, when it was already (WouldDeliverAgain). */
  readonly deliverAgain: boolean;
  /** Whether somebody looked at the orders of a duplicate, and they are new (checkDuplicate). */
  readonly newOrders: boolean;
  /** The flow of the message, or for one that had none the flow that handles it now (#680). */
  readonly flowId: string | null;
  readonly at: Date;
}

/** What a list of messages is filtered on. They come newest first by reception, then by id. */
export interface MessageFilter {
  readonly environment: string;
  readonly state?: MessageState | undefined;
  readonly partnerId?: string | undefined;
  readonly receivedFrom?: Date | undefined;
  readonly receivedTo?: Date | undefined;
  /** Text found in the file name, or the start of the id ({@link idsStartingWith}), ignoring case. */
  readonly text?: string | undefined;
  /** Only what comes after the message of this id: where the previous page stopped. */
  readonly before?: string | undefined;
  readonly limit: number;
}

const NIL_ID = "00000000-0000-0000-0000-000000000000";

/**
 * The first and the last id that start with `text`: undefined when it is not the start of an id, or
 * is shorter than its first group of 8 digits, which a part of a file name may look like.
 */
export function idsStartingWith(
  text: string,
): { readonly first: string; readonly last: string } | undefined {
  const start = text.toLowerCase();
  if (start.length < 8 || start.length > NIL_ID.length) return undefined;
  for (const [index, character] of [...start].entries()) {
    if (NIL_ID[index] === "-" ? character !== "-" : !/^[0-9a-f]$/.test(character)) {
      return undefined;
    }
  }
  const rest = NIL_ID.slice(start.length);
  return { first: start + rest, last: start + rest.replaceAll("0", "f") };
}

/** The time in an id, when it was made: undefined when it is not a UUID of version 7. */
export function timeOfId(id: string): Date | undefined {
  return id[14] === "7"
    ? new Date(Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16))
    : undefined;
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
   * The messages that took over those of `ids` that were replayed: the newest replay, or replay of
   * a replay, that did not fail, else the newest one.
   */
  takenOver(ids: readonly string[]): Promise<ReadonlyMap<string, TakenOver>>;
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
  /**
   * What happened to a message since it was received, as the worker recorded it: its moves, its
   * error, its documents, its outputs and its replays. Undefined when there is no such message.
   */
  history(id: string): Promise<MessageHistory | undefined>;
  /**
   * Sends again a CONTRL of ours whose delivery was given up: the same job, so the same file
   * (`api.resend_acknowledgement`).
   */
  resendAcknowledgement(environment: string, id: string, sha256: string): Promise<ResendOutcome>;
  /**
   * What a partner sent in an environment (#398): its inbound messages received since `day`, the
   * start of today (UTC), duplicates included, the bytes of the originals among them, and its
   * messages since `recent`, a moment ago. Replays are a person's doing, not the partner's, and are
   * left out. On PostgreSQL, "since" is by the time the database recorded a message, whatever time
   * its caller gave (#479), and today is the day of its clock; the repository in memory counts by
   * `receivedAt`, which the intake gives.
   */
  partnerUsage(
    environment: string,
    partnerId: string,
    day: Date,
    recent: Date,
  ): Promise<PartnerUsage>;
  /**
   * In a unit of work: waits until no other unit holds the partner, and holds it until this one
   * ends, so that reading its usage and recording a file are one step (#480). On PostgreSQL, an
   * advisory lock of the transaction. The repository in memory, for one process and the tests,
   * takes none.
   */
  lockPartner?(environment: string, partnerId: string): Promise<void>;
  /**
   * The flow a message belongs to: the one intake or the worker gave it, null when it has none,
   * undefined when there is no such message. A replay "with its flow's versions" reads it.
   */
  flowOf(id: string): Promise<string | null | undefined>;
  /** The messages of an environment received since a moment, counted per partner and state. */
  counts(environment: string, since: Date): Promise<StateCount[]>;
}

/** A problem the worker found in the file, where it is (`api.messages.error`, issues). */
export interface StoredIssue {
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly expected: string | null;
  readonly found: string | null;
  readonly tag: string | null;
  readonly element: number | null;
  readonly component: number | null;
  /** Offset in the file of the byte at fault, from 0. */
  readonly offset: number;
}

/**
 * A mapping version, by its id in api.mapping_versions, with the mapping it is a version of, the
 * mapping's name and the version's number (#452).
 */
export interface MappingVersionRef {
  readonly versionId: string;
  readonly mappingId: string;
  readonly name: string;
  readonly version: number;
}

/** The flow and the mapping versions that mapped a message: its last move to `mapped`. */
export interface Processing {
  readonly flow: { readonly id: string; readonly name: string | null } | null;
  readonly mappings: readonly MappingVersionRef[];
  readonly at: Date;
}

export interface StoredTransition {
  readonly from: MessageState;
  readonly to: MessageState;
  readonly at: Date;
  readonly component: string;
  readonly flowId: string | null;
  /** The mapping versions the move ran with, as the worker named them (`orders-in@3`). */
  readonly mappingVersions: readonly string[];
  /** Those versions, named, when they are versions of api.mapping_versions. */
  readonly mappings?: readonly MappingVersionRef[];
  /** The name of the flow, when it still exists. */
  readonly flowName?: string | null;
  /** For a move to `failed`: why, as it was then (a later move clears the message's error). */
  readonly error: { readonly code: string; readonly message: string } | null;
  /** For a move to `delivered` in shadow mode: the files went to its folder, and to nobody. */
  readonly shadow?: boolean;
}

export interface ArchivedObjectRef {
  readonly sha256: string;
  readonly size: number;
}

/** A document of a message, in its two forms: the EDIFACT message as a tree, and canonical. */
export interface StoredDocument {
  readonly position: number;
  readonly reference: string | null;
  readonly messageType: string | null;
  readonly messageVersion: string | null;
  readonly edifact: ArchivedObjectRef | null;
  readonly canonical: ArchivedObjectRef | null;
}

export interface StoredOutput {
  readonly version: number;
  readonly createdAt: Date;
  /** The mapping versions that made it. */
  readonly mappings?: readonly MappingVersionRef[];
  readonly files: readonly {
    readonly fileName: string;
    readonly sha256: string;
    readonly size: number;
    readonly deliveredAt: Date | null;
    /** What an AS2 partner answered, which proves that it has the file. */
    readonly receipt?: MessageReceipt | null;
  }[];
}

/** The receipt of a delivery, as the connectors report it (contracts/jobs/transport-result). */
export interface MessageReceipt {
  readonly kind: "as2-mdn";
  readonly messageId: string;
  readonly disposition: string;
  readonly mic: string;
  readonly at: string;
}

/** An acknowledgement (CONTRL) of a message, as the worker records it (migration 0038). */
export interface StoredAcknowledgement {
  /** `sent`: ours, for an interchange received. `received`: the partner's, for what was sent. */
  readonly direction: "sent" | "received";
  /** The interchange it answers: its place in the file, from 1, and its control reference. */
  readonly position: number;
  readonly interchange: string;
  readonly outcome: "accepted" | "partially_rejected" | "rejected" | "received";
  readonly at: Date;
  readonly file: ArchivedObjectRef & { readonly fileName: string | null };
  /** Ours: its own control reference, and what became of its delivery. */
  readonly reference: string | null;
  readonly deliveredAt: Date | null;
  readonly failedAt: Date | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  /** The partner's: the message of the CONTRL, null once retention removed it. */
  readonly messageId: string | null;
  /** The partner's: false when it says the contrary of an answer the message had already. */
  readonly applied: boolean | null;
}

/**
 * What became of a request to send a CONTRL again: `sent`; `not-failed`, its delivery is under way
 * or done; `no-job`, its dead letter is gone; `unknown`, the message has no such CONTRL.
 */
export type ResendOutcome = "sent" | "not-failed" | "no-job" | "unknown";

export interface StoredAcknowledgements {
  /** Whether the interchange sent asked for one: null for a message received, or when not known. */
  readonly requested: boolean | null;
  /** Since when the partner's is awaited; null when none is. */
  readonly awaitedSince: Date | null;
  /** How many it has: `items` holds the last of them. */
  readonly count: number;
  /** Oldest first, the last {@link HISTORY_LIMITS}.acknowledgements. */
  readonly items: readonly StoredAcknowledgement[];
}

/** What a message that has no acknowledgement gives. */
export const NO_ACKNOWLEDGEMENTS: StoredAcknowledgements = {
  requested: null,
  awaitedSince: null,
  count: 0,
  items: [],
};

export interface MessageHistory {
  readonly acknowledgements: StoredAcknowledgements;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly issues: readonly StoredIssue[];
    /** Every problem found, when the worker counted them; `issues` holds the first ones. */
    readonly issueCount: number | null;
  } | null;
  /** Oldest first, at most {@link HISTORY_LIMITS}.transitions. */
  readonly transitions: readonly StoredTransition[];
  readonly transitionsTruncated: boolean;
  readonly documents: readonly StoredDocument[];
  /** Oldest first: a replay of the mappings gives an output of a new version. */
  readonly outputs: readonly StoredOutput[];
  /** The messages that replay this one, newest first. */
  readonly replays: readonly Pick<StoredMessage, "id" | "state" | "receivedAt">[];
  /**
   * A replay: the mapping versions it was given when it was replayed, which it runs instead of
   * those of its flow. Absent (null) for a message that is not a replay.
   */
  readonly replayedWith?: readonly MappingVersionRef[] | null;
  /**
   * The flow and versions of the last move to `mapped`, when the repository read it on its own:
   * the moves of a long history are cut at {@link HISTORY_LIMITS}, and that move may be past the
   * cut. Otherwise it comes from `transitions`.
   */
  readonly processedWith?: Processing | null;
}

/** The flow and the mapping versions of the last move to `mapped` of a history; null before. */
export function processingOf(transitions: readonly StoredTransition[]): Processing | null {
  const mapped = transitions.findLast((transition) => transition.to === "mapped");
  if (mapped === undefined) return null;
  return {
    flow: mapped.flowId === null ? null : { id: mapped.flowId, name: mapped.flowName ?? null },
    mappings: mapped.mappings ?? [],
    at: mapped.at,
  };
}

/** The most a history holds: a message with more is one to look at in the database. */
export const HISTORY_LIMITS = {
  transitions: 500,
  documents: 1000,
  outputFiles: 1000,
  replays: 100,
  acknowledgements: 1000,
} as const;

/** What the worker would have recorded, for the in-memory repository (tests, no database). */
export type RecordedHistory = Partial<Omit<MessageHistory, "replays" | "transitionsTruncated">>;

export class MemoryMessageRepository implements MessageRepository {
  readonly #messages = new Map<string, StoredMessage>();
  readonly #keys = new Map<string, string>();
  readonly #histories = new Map<string, RecordedHistory>();
  readonly #flows = new Map<string, string>();

  /** Gives a message of this repository its flow, as intake or the worker would (tests). */
  setFlow(id: string, flowId: string): void {
    this.#flows.set(id, flowId);
  }

  async flowOf(id: string): Promise<string | null | undefined> {
    if (!this.#messages.has(id)) return undefined;
    return this.#flows.get(id) ?? null;
  }

  async counts(environment: string, since: Date): Promise<StateCount[]> {
    const counts = new Map<string, StateCount>();
    for (const message of this.#messages.values()) {
      if (message.environment !== environment || message.receivedAt < since) continue;
      const slot = JSON.stringify([message.partnerId, message.state]);
      const count = counts.get(slot)?.count ?? 0;
      counts.set(slot, { partnerId: message.partnerId, state: message.state, count: count + 1 });
    }
    return [...counts.values()];
  }

  /** Records what the worker would have, for a message of this repository (tests). */
  recordHistory(id: string, history: RecordedHistory): void {
    this.#histories.set(id, { ...this.#histories.get(id), ...history });
  }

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

  /** The replays of a message and, in turn, theirs. */
  #after(id: string): StoredMessage[] {
    const direct = [...this.#messages.values()].filter((message) => message.replayOf === id);
    return direct.flatMap((message) => [message, ...this.#after(message.id)]);
  }

  async takenOver(ids: readonly string[]): Promise<ReadonlyMap<string, TakenOver>> {
    return new Map(
      ids.flatMap((id) => {
        const [first] = this.#after(id).sort(
          (a, b) =>
            Number(a.state === "failed") - Number(b.state === "failed") || (a.id < b.id ? 1 : -1),
        );
        return first === undefined ? [] : [[id, { id: first.id, state: first.state }] as const];
      }),
    );
  }

  /** The same, as it is delivered: some of its output files may be. */
  #delivering({ id, state }: StoredMessage): Delivering {
    const files = (this.#histories.get(id)?.outputs ?? []).flatMap((output) => output.files);
    return { id, state, inPart: files.some((file) => file.deliveredAt !== null) };
  }

  /** Why a replay of a message would deliver again: see {@link deliversAgain}. */
  #deliversAgain(message: StoredMessage): string | undefined {
    const before = new Set<string>();
    const copiesOf = (of: StoredMessage): Delivering[] =>
      [...this.#messages.values()]
        .filter((copy) => copy.duplicateOf === of.id)
        .flatMap((copy) => [copy, ...this.#after(copy.id)])
        .map((copy) => ({ ...this.#delivering(copy), copy: true }));
    let root = message;
    for (let up = root.replayOf; up !== null; up = root.replayOf) {
      const original = this.#messages.get(up);
      if (original === undefined) break;
      before.add(original.id);
      root = original;
    }
    const deliveredSince = ({ id }: StoredMessage) =>
      (this.#histories.get(id)?.transitions ?? []).some(
        ({ to, at }) => to === "delivered" && at > message.receivedAt,
      );
    const family = [root, ...this.#after(root.id)];
    const others = family
      .filter(
        (other) => other.id !== message.id && (!before.has(other.id) || deliveredSince(other)),
      )
      .map((other) => this.#delivering(other))
      .concat(family.flatMap(copiesOf));
    return deliversAgain(
      { ...this.#delivering(message), errorCode: message.error?.code },
      others.sort((a, b) => (a.id < b.id ? 1 : -1)),
    );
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
    checkReplayable(original);
    const first =
      original.duplicateOf === null ? undefined : this.#messages.get(original.duplicateOf);
    if (first?.fileSha256 === original.fileSha256) throw new SameFile(first.id);
    checkDuplicate(original, record);
    const again = this.#deliversAgain(original);
    if (again !== undefined && !record.deliverAgain) throw new WouldDeliverAgain(again);
    if (record.flowId === null && !needsNoFlow(original)) {
      throw new ReplayRefused(422, "The message has no flow: name the one that handles it.");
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
      error: undefined,
    };
    try {
      await this.insert(message, record.idempotencyKey ?? undefined);
      if (record.flowId !== null) this.setFlow(message.id, record.flowId);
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
    const ids = filter.text === undefined ? undefined : idsStartingWith(filter.text);
    /** Newest first by reception, then by id: negative when `a` comes before `b`. */
    const order = (
      a: Pick<StoredMessage, "id" | "receivedAt">,
      b: Pick<StoredMessage, "id" | "receivedAt">,
    ) =>
      b.receivedAt.getTime() - a.receivedAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    // As the one on PostgreSQL: the message of the cursor, or the time in its id.
    const id = filter.before;
    const reachedAt =
      id === undefined ? undefined : (this.#messages.get(id)?.receivedAt ?? timeOfId(id));
    const before =
      id === undefined || reachedAt === undefined ? undefined : { id, receivedAt: reachedAt };
    return [...this.#messages.values()]
      .filter(
        (message) =>
          message.environment === filter.environment &&
          (filter.state === undefined || message.state === filter.state) &&
          (filter.partnerId === undefined || message.partnerId === filter.partnerId) &&
          (filter.receivedFrom === undefined || message.receivedAt >= filter.receivedFrom) &&
          (filter.receivedTo === undefined || message.receivedAt < filter.receivedTo) &&
          (before === undefined || order(before, message) < 0) &&
          (text === undefined ||
            (ids !== undefined && message.id >= ids.first && message.id <= ids.last) ||
            (message.fileName?.toLowerCase().includes(text) ?? false)),
      )
      .sort(order)
      .slice(0, filter.limit);
  }

  async partnerUsage(
    environment: string,
    partnerId: string,
    day: Date,
    recent: Date,
  ): Promise<PartnerUsage> {
    let files = 0;
    let bytes = 0;
    let recentFiles = 0;
    for (const message of this.#messages.values()) {
      if (
        message.environment !== environment ||
        message.partnerId !== partnerId ||
        message.direction !== "inbound" ||
        message.replayOf !== null
      ) {
        continue;
      }
      if (message.receivedAt >= recent) recentFiles++;
      if (message.receivedAt < day) continue;
      files++;
      if (message.duplicateOf === null) bytes += message.size;
    }
    return { files, bytes, recentFiles };
  }

  /** As the function of the database, with a dead letter for each CONTRL that failed. */
  async resendAcknowledgement(
    environment: string,
    id: string,
    sha256: string,
  ): Promise<ResendOutcome> {
    const recorded = this.#histories.get(id);
    const given = recorded?.acknowledgements;
    const item = given?.items.find(
      (other) => other.direction === "sent" && other.file.sha256 === sha256,
    );
    if (this.#messages.get(id)?.environment !== environment || item === undefined) return "unknown";
    if (item.failedAt === null) return "not-failed";
    this.#histories.set(id, {
      ...recorded,
      acknowledgements: {
        ...(given as StoredAcknowledgements),
        items: (given as StoredAcknowledgements).items.map((other) =>
          other === item ? { ...item, failedAt: null, error: null } : other,
        ),
      },
    });
    return "sent";
  }

  async history(id: string): Promise<MessageHistory | undefined> {
    const message = this.#messages.get(id);
    if (message === undefined) return undefined;
    const recorded = this.#histories.get(id) ?? {};
    const transitions = recorded.transitions ?? [];
    return {
      acknowledgements: recorded.acknowledgements ?? NO_ACKNOWLEDGEMENTS,
      error: recorded.error ?? null,
      transitions: transitions.slice(0, HISTORY_LIMITS.transitions),
      transitionsTruncated: transitions.length > HISTORY_LIMITS.transitions,
      documents: (recorded.documents ?? []).slice(0, HISTORY_LIMITS.documents),
      outputs: recorded.outputs ?? [],
      replays: [...this.#messages.values()]
        .filter((message) => message.replayOf === id)
        .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .slice(0, HISTORY_LIMITS.replays)
        .map(({ id, state, receivedAt }) => ({ id, state, receivedAt })),
      replayedWith: message.replayOf === null ? null : (recorded.replayedWith ?? []),
    };
  }
}
