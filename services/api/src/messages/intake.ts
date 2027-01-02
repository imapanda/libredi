import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { UsageMeter } from "../usage/meter.ts";
import {
  type DuplicateCheck,
  type DuplicateVerdict,
  type EndpointDirectory,
  type IntakeArchive,
  type IntakePorts,
  type IntakeUnitOfWork,
  MESSAGES_QUEUE,
  MemoryDuplicateCheck,
  MemoryIntakeArchive,
  MemoryIntakeUnitOfWork,
  MemoryProcessingQueue,
  NO_ENDPOINTS,
  type ProcessingQueue,
  processingGroup,
} from "./ports.ts";
import {
  ContentTaken,
  checkReplayable,
  IdempotencyKeyTaken,
  isUnreadAcknowledgement,
  MemoryMessageRepository,
  type MessageFilter,
  type MessageHistory,
  type MessageRepository,
  needsNoFlow,
  ReplayRefused,
  type ReplayVersion,
  type ResendOutcome,
  type StateCount,
  type StoredMessage,
  type TakenOver,
} from "./repository.ts";

export { ReplayRefused } from "./repository.ts";

import {
  checkPartnerLimits,
  DEFAULT_PARTNER_LIMITS,
  fileTooLarge,
  type PartnerLimits,
} from "./partner-limits.ts";
import { PartnerTurns, type WhileWaiting } from "./turns.ts";
import { uuidv7 } from "./uuid.ts";

/** Largest file the intake accepts. EDI files are small; a larger file is most likely an error. */
export const INTAKE_LIMIT_BYTES = 50 * 1024 * 1024;

export interface IntakeRequest {
  readonly environment: string;
  readonly partnerId?: string | undefined;
  readonly fileName?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  /** The file, as it comes: it goes to the archive part by part, never whole in memory. */
  readonly bytes: Uint8Array | AsyncIterable<Uint8Array>;
  /** Its size as its sender announces it, to refuse one too large before it is read. */
  readonly size?: number | undefined;
  /**
   * Runs the part of the work that waits for the sender, the reading of the file: the route gives
   * the place of the request back meanwhile (admission.ts).
   */
  readonly whileReading?: (<T>(read: () => Promise<T>) => Promise<T>) | undefined;
  /** Runs the wait for the partner's other files (turns.ts): without a place either. */
  readonly whileWaiting?: WhileWaiting | undefined;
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
  /** Runs the wait for the partner's other files (turns.ts), without a place (admission.ts). */
  readonly whileWaiting?: WhileWaiting | undefined;
  readonly traceparent?: string | undefined;
}

/** The environments contracts/jobs knows; a job of another one cannot be sent. */
function isJobEnvironment(environment: string): environment is "test" | "production" {
  return environment === "test" || environment === "production";
}

/** A reference that does not match what the archive or the configuration holds. */
/**
 * The bytes were removed from the archive by retention between their write and their record (the
 * archive had them, from a message past its retention): the caller writes them again and retries.
 */
export class ArchiveObjectGone extends Error {
  override readonly name = "ArchiveObjectGone";
  readonly statusCode = 503;
  readonly expose = true;
  readonly retryAfterSeconds = 5;
}

export class ArchiveMismatch extends Error {
  override readonly name = "ArchiveMismatch";
  readonly statusCode = 422;
  /** Which reference: programs tell them apart (#648). */
  readonly problemCode: "ARCHIVE_OBJECT_MISSING" | "ENDPOINT_MISMATCH" | "ENDPOINT_UNKNOWN";
  constructor(code: ArchiveMismatch["problemCode"], message: string) {
    super(message);
    this.problemCode = code;
  }
}

/**
 * A file that came through a disabled endpoint, or that is an inactive partner's: nothing of it is
 * recorded. 409, which is about the configuration and not about the file: the connectors leave the
 * file where it is and ask again at their next poll, so that it comes in once an administrator
 * enables the endpoint or the partner again.
 */
export class IntakeClosed extends Error {
  override readonly name = "IntakeClosed";
  readonly statusCode = 409;
  readonly problemCode: "ENDPOINT_DISABLED" | "PARTNER_INACTIVE";
  /** What is closed: the id of the endpoint or of the partner. */
  readonly targetId: string;
  /** The endpoint the file came through, when there is one. */
  readonly endpointId: string | undefined;
  constructor(
    code: IntakeClosed["problemCode"],
    targetId: string,
    environment: string,
    endpointId?: string,
  ) {
    super(
      code === "ENDPOINT_DISABLED"
        ? `Endpoint ${targetId} is disabled in ${environment}: it takes no file until it is enabled.`
        : `Partner ${targetId} is not active in ${environment}: no file of its is taken until it is.`,
    );
    this.problemCode = code;
    this.targetId = targetId;
    this.endpointId = endpointId;
  }
}

/**
 * A file whose partner is not one of its environment, or that names no partner where one is
 * needed (#480): a partner's file is counted against what that partner may send, and checked
 * against its identifiers, so it must have one.
 */
export class UnknownPartner extends Error {
  override readonly name = "UnknownPartner";
  readonly statusCode = 422;
  readonly problemCode = "PARTNER_UNKNOWN";
}

/** A file without a byte: most likely an error of its sender. */
export class EmptyFile extends Error {
  override readonly name = "EmptyFile";
  readonly statusCode = 400;
  constructor() {
    super("The body must be the file: it is empty.");
  }
}

/** The sender went, or was cut off, before the end of the file: nothing of it is kept. */
export class IncompleteFile extends Error {
  override readonly name = "IncompleteFile";
  readonly statusCode = 400;
}

/** The parts of a file, as long as it stays within `most` bytes; `tooLarge` is thrown past them. */
async function* within(
  parts: AsyncIterable<Uint8Array>,
  most: number,
  tooLarge: () => Error,
): AsyncIterable<Uint8Array> {
  let size = 0;
  const source = parts[Symbol.asyncIterator]();
  try {
    for (;;) {
      const part = await source.next().catch((cause: unknown) => {
        throw new IncompleteFile("The file did not come whole.", { cause });
      });
      if (part.done === true) break;
      size += part.value.byteLength;
      if (size > most) throw tooLarge();
      yield part.value;
    }
  } finally {
    await source.return?.().catch(() => undefined);
  }
  if (size === 0) throw new EmptyFile();
}

async function* inOnePart(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

async function hashOf(parts: AsyncIterable<Uint8Array>): Promise<string> {
  const hash = createHash("sha256");
  for await (const part of parts) hash.update(part);
  return hash.digest("hex");
}

export interface IntakeResult {
  readonly message: StoredMessage;
  /** True when the request repeats an intake already recorded (same idempotency key). */
  readonly replayed: boolean;
}

export interface ReplayRequest {
  readonly environment: string;
  readonly messageId: string;
  readonly mappings: readonly { readonly mappingId: string; readonly version: number }[];
  readonly reason?: string | undefined;
  /** Whether the file may be delivered again, when it was already (WouldDeliverAgain). */
  readonly deliverAgain?: boolean | undefined;
  /** Whether somebody looked at the orders of a duplicate, and they are new (#680). */
  readonly newOrders?: boolean | undefined;
  /** The flow that handles a message that had none, when several could (#680). */
  readonly flowId?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  /** The token that asks for the replay. */
  readonly tokenId: string;
  readonly traceparent?: string | undefined;
}

/** What a replay needs from the configuration. */
export interface ReplayPolicy {
  isProduction(environment: string): boolean;
  /** The version as the configuration has it, or undefined when there is none. */
  version(mappingId: string, version: number): Promise<ReplayVersion | undefined>;
  /** The mapping versions a flow runs now, in order, or undefined when there is no such flow. */
  flowMappings(environment: string, flowId: string): Promise<readonly FlowStep[] | undefined>;
  /**
   * The enabled flows that could handle a message that has none (#680): those of its partner, and
   * those that take the files of its endpoint.
   */
  flowsFor(message: StoredMessage): Promise<readonly CandidateFlow[]>;
}

/** A flow that could handle a message. */
export interface CandidateFlow {
  readonly id: string;
  readonly name: string;
  /** Whether it takes the files of the endpoint the message came through. */
  readonly ofEndpoint: boolean;
}

/** A mapping version to run, as a replay names it. */
export interface FlowStep {
  readonly mappingId: string;
  readonly version: number;
}

/**
 * The same idempotency key was sent with other bytes, or for another partner: a caller bug, never
 * silently accepted.
 */
export class IdempotencyConflict extends Error {
  override readonly name = "IdempotencyConflict";
  readonly statusCode = 409;
  readonly problemCode = "IDEMPOTENCY_KEY_REUSED";
  constructor(existingId: string) {
    super(
      `This Idempotency-Key was used for message ${existingId}, with other bytes or another partner. Use a new key for a new file.`,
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
  /** Counts what is received and archived (#177); none by default. */
  readonly usage?: UsageMeter;
  /** What one partner may send (#398); DEFAULT_PARTNER_LIMITS by default. */
  readonly partnerLimits?: PartnerLimits;
  /**
   * Claims, records and enqueues together. By default, the memory unit of work over the ports
   * above; the PostgreSQL one brings its own ports in one transaction.
   */
  readonly unitOfWork?: IntakeUnitOfWork;
  readonly now?: () => Date;
}

/** A file counted against what its partner may send (#398). */
interface LimitedFile {
  readonly partnerId: string;
  readonly endpointId?: string | undefined;
  readonly maxFileBytes?: number | undefined;
}

/** A file of the archive, opened to be sent: its body closes it when it ends or is destroyed. */
export interface OpenFile {
  readonly size: number;
  readonly body: Readable;
}

/** What #record writes: the archived bytes and where they came from. */
interface RecordedFile {
  /** Checked again in the unit of work, under the partner's lock, before the record. */
  readonly limited?: LimitedFile | undefined;
  readonly environment: string;
  readonly direction: "inbound" | "outbound";
  readonly partnerId?: string | undefined;
  readonly endpointId?: string | undefined;
  readonly fileName?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly traceparent?: string | undefined;
  readonly sha256: string;
  readonly size: number;
  readonly receivedAt: Date;
  readonly whileWaiting?: WhileWaiting | undefined;
  /**
   * Run in the unit of work, right after the record: from then on, the record holds back any
   * removal of the bytes by retention (packages/db 0021), so they must be in the archive now.
   */
  readonly ensureArchived?: () => Promise<void>;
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
  readonly #usage: UsageMeter | undefined;
  readonly #limits: PartnerLimits;
  readonly #unit: IntakeUnitOfWork;
  readonly #turns = new PartnerTurns();
  readonly #now: () => Date;

  constructor(dependencies: IntakeDependencies = {}) {
    this.#archive = dependencies.archive ?? new MemoryIntakeArchive();
    this.#duplicates = dependencies.duplicates ?? new MemoryDuplicateCheck();
    this.#messages = dependencies.messages ?? new MemoryMessageRepository();
    this.#queue = dependencies.queue ?? new MemoryProcessingQueue();
    this.#endpoints = dependencies.endpoints ?? NO_ENDPOINTS;
    this.#usage = dependencies.usage;
    this.#limits = dependencies.partnerLimits ?? DEFAULT_PARTNER_LIMITS;
    this.#unit =
      dependencies.unitOfWork ??
      new MemoryIntakeUnitOfWork({
        duplicates: this.#duplicates,
        messages: this.#messages,
        queue: this.#queue,
      });
    this.#now = dependencies.now ?? (() => new Date());
  }

  /**
   * Receives the bytes of a file: archives them as they come, then records the message. Refused
   * before they are read, when what is known already refuses them.
   */
  async receive(request: IntakeRequest): Promise<IntakeResult> {
    const { environment, partnerId } = request;
    const whileReading = request.whileReading ?? ((read) => read());
    const limited = { partnerId: partnerId ?? "" };
    const most = Math.min(INTAKE_LIMIT_BYTES, this.#limits.maxFileBytes);
    const parts = () =>
      within(
        request.bytes instanceof Uint8Array ? inOnePart(request.bytes) : request.bytes,
        most,
        () => fileTooLarge(undefined, most, limited),
      );
    // A retry of a file that has its message: read to know that it is the same, and not kept again.
    const earlier = await this.#earlier(request, () => whileReading(() => hashOf(parts())));
    if (earlier !== undefined) return earlier;
    // Without an endpoint, a file sent to the api is a partner's: inbound, and of a partner that
    // exists, whose limits it counts against.
    if (partnerId === undefined) {
      throw new UnknownPartner("A file sent to the api comes from a partner: name it (partnerId).");
    }
    await this.#knownPartner(environment, partnerId);
    // What the partner may send, before its bytes take room in the archive, and again once their
    // size is known, in the transaction that records them.
    const announced = request.bytes instanceof Uint8Array ? request.bytes.byteLength : request.size;
    await this.#limit(environment, limited, announced ?? 0);
    // 1. The bytes, before anything refers to them.
    const { sha256, size } = await whileReading(() => this.#archive.put(parts()));
    // 2. The record.
    return this.#record({
      ...request,
      direction: "inbound",
      sha256,
      size,
      receivedAt: this.#now(),
      limited,
      // The archive had these bytes, from a message past its retention, which removed them between
      // the write and the record: they are gone from here too, and come again with the retry.
      ensureArchived: async () => {
        if ((await this.#archive.stat(sha256)) === undefined) {
          throw new ArchiveObjectGone(
            "The file was removed from the archive while it was recorded: send the request again.",
          );
        }
      },
    });
  }

  /**
   * Records a file that a connector has already written to the archive (ADR 10: the bytes do
   * not travel twice). The archive must hold it with the size given.
   */
  async receiveArchived(request: ArchivedIntakeRequest): Promise<IntakeResult> {
    const earlier = await this.#earlier(request, async () => request.sha256);
    if (earlier !== undefined) return earlier;
    if (request.endpointId === undefined && request.partnerId === undefined) {
      throw new UnknownPartner(
        "Name the endpoint the file came through (endpointId), or its partner (partnerId).",
      );
    }
    // A partner the caller names (without an endpoint, or for a file of the ERP) must exist.
    if (request.partnerId !== undefined) {
      await this.#knownPartner(request.environment, request.partnerId);
    }
    const { maxFileBytes, ...origin } = await this.#origin(request);
    // The partner the message is recorded with: the endpoint's, or the caller's without one. Its
    // limits come first: the size given is the one the archive must hold.
    const partnerId = origin.partnerId ?? request.partnerId;
    const limited =
      origin.direction === "inbound" && partnerId !== undefined
        ? { partnerId, endpointId: origin.endpointId, maxFileBytes }
        : undefined;
    if (limited !== undefined) await this.#limit(request.environment, limited, request.size);
    // One answer whether the object is missing or of another size: the archive is shared by the
    // environments, and a caller must not learn whether another environment holds a file, nor
    // its size (#149).
    const stat = await this.#archive.stat(request.sha256);
    if (stat === undefined || stat.size !== request.size) {
      throw new ArchiveMismatch(
        "ARCHIVE_OBJECT_MISSING",
        `The archive holds no object ${request.sha256} of ${request.size} bytes: write the file first.`,
      );
    }
    // A time to come is the api's: a file cannot count in windows that have not started (#480).
    const receivedAt = new Date(Math.min(request.receivedAt.getTime(), this.#now().getTime()));
    return this.#record({
      ...request,
      ...origin,
      receivedAt,
      limited,
      // The connector wrote the bytes; if retention removed them before this record, it writes
      // them again and retries (503).
      ensureArchived: async () => {
        if ((await this.#archive.stat(request.sha256)) === undefined) {
          throw new ArchiveObjectGone(
            `The archive object ${request.sha256} was removed while it was recorded: write the file again, then send the request again.`,
          );
        }
      },
    });
  }

  /**
   * Refuses an inbound file of a partner that would go over what the partner may send (#398):
   * PartnerLimitReached. A file of the ERP is not limited here; an inbound one always has a
   * partner (#480). A retry of a file already recorded never reaches this: its idempotency key
   * gives back its message first. `usage` reads what the partner sent: by default outside any
   * transaction, as an early refusal; in the unit of work, under the partner's lock.
   */
  async #limit(
    environment: string,
    file: LimitedFile,
    size: number,
    usage: MessageRepository = this.#messages,
  ): Promise<void> {
    await checkPartnerLimits({
      limits: this.#limits,
      partnerId: file.partnerId,
      endpointId: file.endpointId,
      endpointMaxFileBytes: file.maxFileBytes,
      size,
      now: this.#now(),
      usage: (day, recent) => usage.partnerUsage(environment, file.partnerId, day, recent),
    });
  }

  /**
   * Refuses a partner that is not one of the environment (UnknownPartner), or is not active there
   * (IntakeClosed).
   */
  async #knownPartner(environment: string, partnerId: string, endpointId?: string): Promise<void> {
    const check = this.#endpoints.partner;
    if (check === undefined) return;
    const partner = await check.call(this.#endpoints, environment, partnerId);
    if (partner === undefined) {
      throw new UnknownPartner(`There is no partner ${partnerId} in ${environment}.`);
    }
    if (!partner.active) {
      throw new IntakeClosed("PARTNER_INACTIVE", partnerId, environment, endpointId);
    }
  }

  /**
   * The direction of a file and its partner, from the endpoint it came through: an endpoint of a
   * partner receives inbound messages, one of the ERP (no partner) outbound ones. Without an
   * endpoint, inbound.
   */
  async #origin(request: ArchivedIntakeRequest): Promise<{
    direction: "inbound" | "outbound";
    partnerId?: string | undefined;
    /** The id of the endpoint, also when the caller named it: what the record keeps. */
    endpointId?: string | undefined;
    /** The largest file the endpoint takes, when it says (#398). */
    maxFileBytes?: number | undefined;
  }> {
    if (request.endpointId === undefined) return { direction: "inbound" };
    const endpoint = await this.#endpoints.endpoint(request.environment, request.endpointId);
    if (endpoint === undefined) {
      throw new ArchiveMismatch(
        "ENDPOINT_UNKNOWN",
        `There is no endpoint ${request.endpointId} in ${request.environment}: its direction is unknown.`,
      );
    }
    if (!endpoint.enabled) {
      throw new IntakeClosed("ENDPOINT_DISABLED", endpoint.id, request.environment, endpoint.id);
    }
    // The ERP's endpoint: outbound, for the partner the caller names, if any. Not on the SFTP
    // gateway (sftp-folder): there a partner names the SFTPGo user of that partner, mapped to the
    // ERP's endpoint by mistake, whose files would be sent on to partners as the ERP's (#546).
    if (endpoint.partnerId === null) {
      if (request.partnerId !== undefined && endpoint.kind === "sftp-folder") {
        throw new ArchiveMismatch(
          "ENDPOINT_MISMATCH",
          `Endpoint ${request.endpointId} is the ERP's on the SFTP gateway: a file of partner ${request.partnerId} does not come through it.`,
        );
      }
      return { direction: "outbound", endpointId: endpoint.id };
    }
    // A partner's endpoint: the file is that partner's, whatever the caller says.
    if (request.partnerId !== undefined && request.partnerId !== endpoint.partnerId) {
      throw new ArchiveMismatch(
        "ENDPOINT_MISMATCH",
        `Endpoint ${request.endpointId} belongs to partner ${endpoint.partnerId}, not ${request.partnerId}.`,
      );
    }
    // Checked already when the caller named it too.
    if (request.partnerId === undefined) {
      await this.#knownPartner(request.environment, endpoint.partnerId, endpoint.id);
    }
    return {
      direction: "inbound",
      partnerId: endpoint.partnerId,
      endpointId: endpoint.id,
      maxFileBytes: endpoint.maxFileBytes,
    };
  }

  /**
   * The message an idempotency key already recorded, if any; 409 when its bytes differ, or the
   * partner that the caller names, which is said before the bytes are read.
   */
  async #earlier(
    request: Pick<IntakeRequest, "environment" | "idempotencyKey" | "partnerId">,
    sha256: () => Promise<string>,
  ) {
    if (request.idempotencyKey === undefined) return undefined;
    const earlier = await this.#messages.findByIdempotencyKey(
      request.environment,
      request.idempotencyKey,
    );
    if (earlier === undefined) return undefined;
    // A file of the ERP gets its partner from its flow: only a partner that was recorded is compared.
    const { partnerId } = request;
    if (
      earlier.direction === "inbound" &&
      partnerId !== undefined &&
      earlier.partnerId !== null &&
      earlier.partnerId !== partnerId
    ) {
      throw new IdempotencyConflict(earlier.id);
    }
    return this.#replay(earlier, await sha256());
  }

  /** Records the message of archived bytes, and counts it once recorded (#177). */
  async #record(file: RecordedFile): Promise<IntakeResult> {
    const result = await this.#recordOnce(file);
    if (!result.replayed) await this.#count(result.message);
    return result;
  }

  /**
   * Counts a message this request recorded, after its unit of work: never a replay of the same
   * key, and a duplicate archives no new bytes. Counters only, nothing about the partner or the
   * file.
   */
  async #count(message: StoredMessage): Promise<void> {
    await this.#usage?.add({
      environment: message.environment,
      direction: message.direction,
      at: message.receivedAt,
      ...(message.state === "duplicate"
        ? { duplicates: 1 }
        : { received: 1, archivedBytes: message.size }),
    });
  }

  /**
   * Records the message of archived bytes, as an original or as a duplicate of one: one file of a
   * partner at a time, those that wait holding no connection to the database (#776) and no place.
   */
  #recordOnce(file: RecordedFile): Promise<IntakeResult> {
    return file.limited === undefined
      ? this.#recordNow(file)
      : this.#turns.run(
          `${file.environment}/${file.limited.partnerId}`,
          () => this.#recordNow(file),
          file.whileWaiting,
        );
  }

  async #recordNow(file: RecordedFile): Promise<IntakeResult> {
    const id = uuidv7(this.#now().getTime());
    try {
      return await this.#unit.run((ports) => this.#claimAndRecord(ports, id, file));
    } catch (error) {
      // Two requests with the same key at the same moment: the other one recorded first. The unit
      // of work gave back what this one claimed.
      if (error instanceof IdempotencyKeyTaken) {
        const earlier = await this.#messages.findById(error.existingId);
        if (earlier === undefined) throw error;
        return this.#replay(earlier, file.sha256);
      }
      // The same content at the same moment: the other copy became the original between the check
      // and the record. This one is its duplicate, recorded as such, never a server error.
      if (error instanceof ContentTaken) {
        return this.#unit.run((ports) =>
          this.#claimAndRecord(ports, uuidv7(this.#now().getTime()), file, error.existingId),
        );
      }
      throw error;
    }
  }

  /**
   * Inside one unit of work: claims the duplicate keys, records the message and, for an original,
   * sends its `message.parse` job. `duplicateOf` records a known duplicate without a new claim.
   */
  async #claimAndRecord(
    ports: IntakePorts,
    id: string,
    file: RecordedFile,
    duplicateOf?: string,
  ): Promise<IntakeResult> {
    const partnerId = file.partnerId ?? null;
    // The partner's limits once more, now that files of the same partner wait for this one: two
    // files at the same moment cannot both take the last place (#480).
    if (file.limited !== undefined) {
      await ports.messages.lockPartner?.(file.environment, file.limited.partnerId);
      await this.#limit(file.environment, file.limited, file.size, ports.messages);
    }
    const verdict: DuplicateVerdict =
      duplicateOf !== undefined
        ? { duplicate: true, duplicateOf }
        : await ports.duplicates.check({
            messageId: id,
            environment: file.environment,
            direction: file.direction,
            partnerId,
            endpointId: file.endpointId ?? null,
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
    await ports.messages.insert(message, file.idempotencyKey);
    await file.ensureArchived?.();
    // A duplicate is recorded, never processed: only an original starts the pipeline.
    if (message.state === "received" && isJobEnvironment(message.environment)) {
      await ports.queue.send(
        MESSAGES_QUEUE,
        {
          type: "message.parse",
          version: 1,
          messageId: message.id,
          environment: message.environment,
          enqueuedAt: this.#now().toISOString(),
          ...(file.traceparent === undefined ? {} : { traceparent: file.traceparent }),
          payload: { fileSha256: message.fileSha256 },
        },
        processingGroup(message),
      );
    }
    return { message, replayed: false };
  }

  /**
   * The replay an Idempotency-Key already made of this message, if any: a retry gets it back even
   * when the versions it would resolve to have changed since.
   */
  async earlierReplay(
    environment: string,
    messageId: string,
    idempotencyKey: string | undefined,
  ): Promise<StoredMessage | undefined> {
    if (idempotencyKey === undefined) return undefined;
    const earlier = await this.#messages.findByIdempotencyKey(environment, idempotencyKey);
    if (earlier !== undefined && earlier.replayOf !== messageId) {
      throw new ReplayRefused(
        409,
        `This Idempotency-Key was used for message ${earlier.id}. Use a new key for a new replay.`,
      );
    }
    return earlier;
  }

  /**
   * The flow a replay of a message runs: the one it had, or for a message that had none (it came
   * before its flow, or while the flow was disabled) the one the caller names, else the one its file
   * would have today, by the rule of the intake. Null for an acknowledgement that could not be read,
   * which needs none. Refuses (ReplayRefused, 422) a message that no flow handles, or several.
   */
  async #flowOfReplay(
    message: StoredMessage,
    policy: ReplayPolicy,
    named: string | undefined,
  ): Promise<string | null> {
    checkReplayable(message);
    const own = await this.#messages.flowOf(message.id);
    if (own != null) {
      if (named === undefined || named === own) return own;
      throw new ReplayRefused(422, `The message is of flow ${own}, not of flow ${named}.`);
    }
    // Read before any flow is looked for, as when it arrived.
    if (named === undefined && isUnreadAcknowledgement(message)) return null;
    const flows = await policy.flowsFor(message);
    if (named !== undefined) {
      if (flows.some((flow) => flow.id === named)) return named;
      throw new ReplayRefused(
        422,
        `Flow ${named} cannot handle this message: name an enabled flow of its partner, in its environment and direction.`,
      );
    }
    // Those that take the files of its endpoint come first. Of several, the file says which one:
    // somebody reads it, no guess is made.
    const ofEndpoint = flows.filter((flow) => flow.ofEndpoint);
    const able = ofEndpoint.length > 0 ? ofEndpoint : flows;
    const [only, ...others] = able;
    if (only !== undefined && others.length === 0) return only.id;
    if (only === undefined && needsNoFlow(message)) return null;
    throw only === undefined
      ? new ReplayRefused(
          422,
          "No flow handles this message: create or enable the flow of its partner, then replay it.",
        )
      : new ReplayRefused(
          422,
          `Several flows could handle this message. Name one (flowId): ${able
            .slice(0, 20)
            .map(({ id, name }) => `${id} (${name})`)
            .join(", ")}.`,
          "FLOW_AMBIGUOUS",
        );
  }

  /**
   * The mapping versions the flow of a message runs now: what "send it back" replays with, when
   * the person does not choose, and that flow. Refuses (ReplayRefused) a message that is not there in this
   * environment (404), or that no flow handles, or whose flow runs no mapping (422). None for an
   * acknowledgement, which is read without a flow.
   */
  async flowVersions(
    environment: string,
    messageId: string,
    policy: ReplayPolicy,
    named?: string,
  ): Promise<{ readonly flowId: string | null; readonly mappings: readonly FlowStep[] }> {
    const message = await this.#messages.findById(messageId);
    if (message === undefined || message.environment !== environment) {
      throw new ReplayRefused(404, "There is no message with this id in this environment.");
    }
    const flowId = await this.#flowOfReplay(message, policy, named);
    if (flowId === null) return { flowId, mappings: [] };
    const steps = await policy.flowMappings(environment, flowId);
    if (steps === undefined || steps.length === 0) {
      throw new ReplayRefused(
        422,
        `The flow of the message (${flowId}) has no mapping in ${environment}: choose the mapping versions to replay it with.`,
      );
    }
    return { flowId, mappings: steps };
  }

  /**
   * Replays a message as a new one (#124, decided for #98 on 2026-12-04): the same archived file,
   * a new message linked to the original by `replayOf`, recorded with the mapping versions chosen,
   * and its `message.parse` job sent in the same unit of work. The original keeps its state and
   * history. The rules are the repository's (`api.replay_message` on PostgreSQL): a failed,
   * delivered or acknowledged message; promoted versions only in production; the same
   * Idempotency-Key gives back the same replay. The duplicate check is skipped: a replay is a
   * deliberate resend. The worker reads the versions of the replay with the message, so the job
   * carries none.
   */
  async replay(request: ReplayRequest, policy: ReplayPolicy): Promise<IntakeResult> {
    const versions: ReplayVersion[] = [];
    for (const step of request.mappings) {
      const found = await policy.version(step.mappingId, step.version);
      if (found === undefined) {
        throw new ReplayRefused(422, `Mapping ${step.mappingId} has no version ${step.version}.`);
      }
      versions.push(found);
    }
    // A retry of a replay made already gives it back, whatever handles the message now.
    const earlier = await this.earlierReplay(
      request.environment,
      request.messageId,
      request.idempotencyKey,
    );
    if (earlier !== undefined) return { message: earlier, replayed: true };
    const original = await this.#messages.findById(request.messageId);
    const flowId =
      original === undefined || original.environment !== request.environment
        ? null // not there: the repository says so
        : await this.#flowOfReplay(original, policy, request.flowId);
    const now = this.#now();
    return this.#unit.run(async (ports) => {
      const result = await ports.messages.replay({
        id: uuidv7(now.getTime()),
        originalId: request.messageId,
        environment: request.environment,
        production: policy.isProduction(request.environment),
        versions,
        actor: { kind: "token", id: request.tokenId },
        reason: request.reason ?? null,
        idempotencyKey: request.idempotencyKey ?? null,
        deliverAgain: request.deliverAgain ?? false,
        newOrders: request.newOrders ?? false,
        flowId,
        at: now,
      });
      const { message } = result;
      if (!result.replayed && isJobEnvironment(message.environment)) {
        await ports.queue.send(
          MESSAGES_QUEUE,
          {
            type: "message.parse",
            version: 1,
            messageId: message.id,
            environment: message.environment,
            enqueuedAt: now.toISOString(),
            ...(request.traceparent === undefined ? {} : { traceparent: request.traceparent }),
            payload: { fileSha256: message.fileSha256 },
          },
          processingGroup(message),
        );
      }
      return result;
    });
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

  /** The messages that took over the replayed ones among `messages`, by the id they replay. */
  takenOver(messages: readonly StoredMessage[]): Promise<ReadonlyMap<string, TakenOver>> {
    return this.#messages.takenOver(messages.map((message) => message.id));
  }

  /** The file of a message, from the archive: read only for a message the caller may see. */
  content(message: StoredMessage): Promise<OpenFile> {
    return this.#open(message.fileSha256);
  }

  /**
   * A file of the archive, to send as it is read. Its first part is read here: a file that is
   * missing, or damaged and small, is an error before the answer starts. A larger one that is
   * damaged never reads to its end: its answer is cut, short of its length.
   */
  async #open(sha256: string): Promise<OpenFile> {
    const parts = this.#archive.read(sha256)[Symbol.asyncIterator]();
    let first: IteratorResult<Uint8Array> | undefined = await parts.next();
    try {
      const object = await this.#archive.stat(sha256);
      // Removed by retention since its first part was read: as missing as a moment before.
      if (object === undefined) throw new Error(`object ${sha256} left the archive as it was read`);
      return {
        size: object.size,
        // An iterator of its own, not a generator: one never started would not close the file.
        body: Readable.from({
          [Symbol.asyncIterator]: () => ({
            next: () => {
              const part = first ?? parts.next();
              first = undefined;
              return Promise.resolve(part);
            },
            return: async () => {
              await parts.return?.();
              return { done: true as const, value: undefined };
            },
          }),
        }),
      };
    } catch (error) {
      await parts.return?.();
      throw error;
    }
  }

  get(id: string): Promise<StoredMessage | undefined> {
    return this.#messages.findById(id);
  }

  /** The messages of an environment received since a moment, per partner and state. */
  counts(environment: string, since: Date): Promise<StateCount[]> {
    return this.#messages.counts(environment, since);
  }

  /** What happened to a message since it was received (#122). */
  history(id: string): Promise<MessageHistory | undefined> {
    return this.#messages.history(id);
  }

  /** Sends again a CONTRL of ours whose delivery was given up: the same file, never a new one. */
  resendAcknowledgement(environment: string, id: string, sha256: string): Promise<ResendOutcome> {
    return this.#messages.resendAcknowledgement(environment, id, sha256);
  }

  /**
   * A file of a message, from the archive: a form of one of its documents, or a file of one of its
   * outputs, with the name it is downloaded under. Undefined when the message has no such file:
   * a SHA-256 alone never reads the archive.
   */
  async file(
    id: string,
    sha256: string,
  ): Promise<({ message: StoredMessage; name: string } & OpenFile) | undefined> {
    const message = await this.#messages.findById(id);
    const history = message === undefined ? undefined : await this.#messages.history(id);
    if (message === undefined || history === undefined) return undefined;
    const name = fileNameIn(history, id, sha256);
    if (name === undefined) return undefined;
    return { message, name, ...(await this.#open(sha256)) };
  }

  #replay(earlier: StoredMessage, sha256: string): IntakeResult {
    if (earlier.fileSha256 !== sha256) throw new IdempotencyConflict(earlier.id);
    return { message: earlier, replayed: true };
  }
}

/** The name a file of a message is downloaded under, or undefined when it is not one of its own. */
function fileNameIn(history: MessageHistory, id: string, sha256: string): string | undefined {
  for (const document of history.documents) {
    if (document.edifact?.sha256 === sha256) return `${id}-${document.position}.edifact.json`;
    if (document.canonical?.sha256 === sha256) return `${id}-${document.position}.canonical.json`;
  }
  for (const output of history.outputs) {
    const file = output.files.find((candidate) => candidate.sha256 === sha256);
    if (file !== undefined) return file.fileName;
  }
  for (const { direction, position, file } of history.acknowledgements.items) {
    if (file.sha256 === sha256) return file.fileName ?? `${id}-${position}.${direction}.contrl.edi`;
  }
  return undefined;
}
