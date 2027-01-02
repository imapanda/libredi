import { createHash } from "node:crypto";
import { ArchiveError } from "@libredi/archive";
import {
  CANONICAL_INVALID,
  canonicalProblemText,
  outputProblem,
} from "@libredi/contracts/canonical-check";
import type { SentInterchange } from "@libredi/edifact";
import type { Transition } from "@libredi/lifecycle";
import { type CompiledMapping, compileMapping, type Mapping, MappingError } from "@libredi/mapping";
import {
  type AcknowledgementReceived,
  type AcknowledgementResult,
  type AcknowledgementSent,
  type Archive,
  type DeliveryReceipt,
  type DocumentRecord,
  type EarlierReading,
  type Flow,
  type FlowMapping,
  FlowNotConfigured,
  type FlowRequest,
  type Flows,
  type InterchangeKey,
  MappingFailed,
  type MessageRead,
  type MessageStore,
  type OutputFile,
  type PartnerIdentifier,
  type References,
  type RepeatedInterchange,
  type StoredMessage,
  type Translator,
} from "./ports.ts";

/* The ports in memory: for the tests, and until the data model, archive and translator are merged. */

export class MemoryArchive implements Archive {
  readonly objects = new Map<string, Uint8Array>();

  async put(bytes: Uint8Array): Promise<string> {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    this.objects.set(sha256, bytes.slice());
    return sha256;
  }

  async get(sha256: string): Promise<Uint8Array> {
    const bytes = this.objects.get(sha256);
    if (bytes === undefined) {
      throw new ArchiveError("NOT_FOUND", `No object ${sha256} in the archive`, sha256);
    }
    return bytes;
  }

  async has(sha256: string): Promise<boolean> {
    return this.objects.has(sha256);
  }

  async size(sha256: string): Promise<number | undefined> {
    return this.objects.get(sha256)?.byteLength;
  }
}

export class MemoryMessageStore implements MessageStore {
  readonly messages = new Map<string, StoredMessage>();
  readonly transitions = new Map<string, Transition[]>();
  /** The documents recorded, by message: one entry per position, from 1, with each form's SHA-256. */
  readonly documents = new Map<
    string,
    {
      position: number;
      reference?: string;
      messageType?: string;
      messageVersion?: string;
      edifact?: string;
      canonical?: string;
      sizes: Record<string, number>;
    }[]
  >();

  /** The flow that reads a message, by its type, when it is not the one the message has (tests). */
  readonly routes = new Map<string, string>();

  async route(_client: unknown, id: string, { type }: MessageRead): Promise<string> {
    const message = this.messages.get(id);
    if (message === undefined) return "";
    const flowId = message.replayOf === undefined ? this.routes.get(type) : undefined;
    if (flowId !== undefined) this.messages.set(id, { ...message, flowId });
    return flowId ?? message.flowId;
  }

  async setDocuments(
    _client: unknown,
    id: string,
    form: "edifact" | "canonical",
    documents: readonly DocumentRecord[],
  ): Promise<void> {
    const rows = this.documents.get(id) ?? [];
    this.documents.set(id, rows);
    for (const [i, document] of documents.entries()) {
      const position = i + 1;
      let row = rows.find((r) => r.position === position);
      if (row === undefined) {
        row = { position, sizes: {} };
        rows.push(row);
        rows.sort((a, b) => a.position - b.position);
      }
      row[form] = document.sha256;
      row.sizes[form] = document.size;
      if (document.reference !== undefined) row.reference = document.reference;
      if (document.messageType !== undefined) row.messageType = document.messageType;
      if (document.messageVersion !== undefined) row.messageVersion = document.messageVersion;
    }
  }

  add(message: StoredMessage): void {
    this.messages.set(message.id, message);
    this.transitions.set(message.id, []);
  }

  /**
   * The message of the original of each interchange claimed, by environment and UNB key. Unlike
   * PostgreSQL (api.worker_claim_interchanges), a claim is not undone when the step that made it
   * throws later, an unknown or outbound message claims nothing instead of raising, and a replay
   * of a file whose interchanges are held records no row.
   */
  readonly interchanges = new Map<string, string>();

  /** A replay whose interchanges another message of its file holds, or that repeats a duplicate. */
  #heldByItsFile(replay: StoredMessage): boolean {
    if (replay.replayOf === undefined) return false;
    let repeated = this.messages.get(replay.replayOf);
    for (; repeated !== undefined; repeated = this.messages.get(repeated.replayOf ?? "")) {
      if (repeated.state === "duplicate") return true;
    }
    const holders = new Set(this.interchanges.values());
    return [...this.messages.values()].some(
      (other) =>
        other.id !== replay.id &&
        this.#firstOf(other) === this.#firstOf(replay) &&
        holders.has(other.id),
    );
  }

  /** The first message of a file, of which the others are replays. */
  #firstOf(message: StoredMessage): string {
    const repeated = this.messages.get(message.replayOf ?? "");
    return repeated === undefined ? message.id : this.#firstOf(repeated);
  }

  async claimInterchanges(
    _client: unknown,
    id: string,
    keys: readonly InterchangeKey[],
  ): Promise<RepeatedInterchange[]> {
    const message = this.messages.get(id);
    if (message === undefined || this.#heldByItsFile(message)) return [];
    const keyOf = (key: InterchangeKey) =>
      JSON.stringify([
        message.environment,
        key.sender,
        key.senderQualifier,
        key.recipient,
        key.recipientQualifier,
        key.reference,
      ]);
    // As the unique index does: a key claimed earlier in the same file repeats it too.
    const claimed = new Map<string, string>();
    const repeated: RepeatedInterchange[] = [];
    for (const [i, key] of keys.entries()) {
      const original = claimed.get(keyOf(key)) ?? this.interchanges.get(keyOf(key));
      if (original === undefined || (original === id && !claimed.has(keyOf(key)))) {
        claimed.set(keyOf(key), id);
      } else {
        repeated.push({ position: i + 1, originalMessageId: original });
      }
    }
    if (repeated.length === 0) for (const key of claimed.keys()) this.interchanges.set(key, id);
    return repeated;
  }

  async get(_client: unknown, id: string): Promise<StoredMessage | undefined> {
    return this.messages.get(id);
  }

  async record(_client: unknown, id: string, transition: Transition): Promise<boolean> {
    const message = this.messages.get(id);
    if (message === undefined || message.state !== transition.from) return false;
    this.messages.set(id, { ...message, state: transition.to, since: transition.at });
    this.transitions.get(id)?.push(transition);
    return true;
  }

  async markDelivered(_client: unknown, id: string, sha256: string) {
    const message = this.messages.get(id);
    const output = message?.outputs?.find((file) => file.sha256 === sha256);
    if (message === undefined || output === undefined) return "unknown" as const;
    if (output.delivered === true) return "already" as const;
    const outputs = (message.outputs ?? []).map((file) =>
      file.sha256 === sha256 ? { ...file, delivered: true } : file,
    );
    this.messages.set(id, { ...message, outputs });
    return outputs.every((file) => file.delivered === true) ? ("all" as const) : ("some" as const);
  }

  async recordReceipt(_client: unknown, id: string, sha256: string, receipt: DeliveryReceipt) {
    const message = this.messages.get(id);
    if (message?.outputs === undefined) return;
    const outputs = message.outputs.map((file) =>
      file.sha256 === sha256 && file.receipt === undefined ? { ...file, receipt } : file,
    );
    this.messages.set(id, { ...message, outputs });
  }

  /** Whether the interchange of an outbound message asked for a CONTRL, by message. */
  readonly acknowledgementRequested = new Map<string, boolean>();

  async setSent(
    _client: unknown,
    id: string,
    sent: SentInterchange,
    acknowledgementRequested: boolean,
  ): Promise<void> {
    const message = this.messages.get(id);
    if (message !== undefined) this.messages.set(id, { ...message, sent });
    this.acknowledgementRequested.set(id, acknowledgementRequested);
  }

  /** The CONTRLs written for each inbound message, with what became of their delivery. */
  readonly acknowledgementsSent = new Map<
    string,
    (AcknowledgementSent & { deliveredAt?: Date; error?: { code: string; message: string } })[]
  >();

  async recordAcknowledgementsSent(
    _client: unknown,
    id: string,
    acknowledgements: readonly AcknowledgementSent[],
  ): Promise<void> {
    const known = this.acknowledgementsSent.get(id) ?? [];
    for (const given of acknowledgements) {
      if (known.some((other) => other.position === given.position)) {
        throw new Error(`interchange ${given.position} of message ${id} has its CONTRL already`);
      }
      known.push({ ...given });
    }
    this.acknowledgementsSent.set(id, known);
  }

  async acknowledgementResult(
    _client: unknown,
    id: string,
    result: AcknowledgementResult,
  ): Promise<boolean> {
    const known = this.acknowledgementsSent.get(id) ?? [];
    const i = known.findIndex((given) => given.sha256 === result.sha256);
    const given = known[i];
    if (given === undefined) return false;
    if (given.deliveredAt !== undefined) return true;
    const { error: _, ...sent } = given;
    known[i] =
      result.error === undefined
        ? { ...sent, deliveredAt: result.at }
        : { ...sent, error: result.error };
    return true;
  }

  /** What the partners' CONTRLs said of each outbound message, in order. */
  readonly acknowledgementsReceived = new Map<
    string,
    { contrl: string; outcome: AcknowledgementReceived["outcome"]; applied: boolean }[]
  >();

  async recordAcknowledgementsReceived(
    _client: unknown,
    contrlId: string,
    acknowledgements: readonly AcknowledgementReceived[],
  ): Promise<void> {
    for (const { messageId, outcome, applied } of acknowledgements) {
      const known = this.acknowledgementsReceived.get(messageId) ?? [];
      this.acknowledgementsReceived.set(messageId, [
        ...known,
        { contrl: contrlId, outcome, applied },
      ]);
    }
  }

  async awaitingAcknowledgement(_client: unknown, environment: string): Promise<StoredMessage[]> {
    return [...this.messages.values()].filter(
      (message) =>
        message.environment === environment &&
        message.state === "delivered" &&
        message.sent !== undefined,
    );
  }

  async sentTo(
    _client: unknown,
    environment: string,
    partner: string,
    references: readonly string[],
  ): Promise<StoredMessage[]> {
    return [...this.messages.values()]
      .filter(
        (message) =>
          message.environment === environment &&
          message.partner === partner &&
          message.sent !== undefined &&
          references.includes(message.sent.reference),
      )
      .map((message) => {
        const code = this.transitions.get(message.id)?.at(-1)?.error?.code;
        return code === undefined ? message : { ...message, errorCode: code };
      });
  }

  async earlierReadings(_client: unknown, id: string): Promise<EarlierReading[]> {
    const replay = this.messages.get(id);
    if (replay === undefined) return [];
    return [...this.messages.values()]
      .filter((message) => message.id !== id && this.#firstOf(message) === this.#firstOf(replay))
      .flatMap((message) => this.transitions.get(message.id) ?? [])
      .filter((transition) => transition.from === "received")
      .map(({ to, error }) => ({ to, ...(error === undefined ? {} : { errorCode: error.code }) }));
  }

  /** The identifiers of each partner, as a test gives them. */
  readonly identifiers = new Map<string, PartnerIdentifier[]>();

  async partnerIdentifiers(_client: unknown, partner: string): Promise<PartnerIdentifier[]> {
    return this.identifiers.get(partner) ?? [];
  }

  /** The partners of `identifiers` that could own each sender: one environment, as in the tests. */
  async senderPartners(
    _client: unknown,
    _environment: string,
    senders: readonly PartnerIdentifier[],
  ): Promise<number[]> {
    return senders.map(
      ({ value, qualifier }) =>
        [...this.identifiers.values()].filter((identifiers) =>
          identifiers.some(
            (identifier) =>
              identifier.value === value &&
              (identifier.qualifier === "" || identifier.qualifier === qualifier),
          ),
        ).length,
    );
  }

  /** The mapping versions each output was recorded with. */
  readonly outputVersions = new Map<string, readonly string[] | undefined>();

  async setOutputs(
    _client: unknown,
    id: string,
    outputs: readonly OutputFile[],
    mappingVersionIds?: readonly string[],
  ): Promise<boolean> {
    const message = this.messages.get(id);
    if (message === undefined || message.outputs !== undefined) return false;
    this.messages.set(id, { ...message, outputs });
    this.outputVersions.set(id, mappingVersionIds);
    return true;
  }
}

/**
 * Flows in memory, and the mapping versions a replay may choose, by id: a replay's versions run
 * instead of the flow's, as api.worker_flow gives them.
 */
export class MemoryFlows implements Flows {
  readonly #flows: Map<string, Flow>;
  readonly #versions: ReadonlyMap<string, FlowMapping>;

  constructor(flows: readonly Flow[], versions: ReadonlyMap<string, FlowMapping> = new Map()) {
    this.#flows = new Map(flows.map((flow) => [flow.id, flow]));
    this.#versions = versions;
  }

  async get(id: string, request?: FlowRequest): Promise<Flow | undefined> {
    const flow = this.#flows.get(id);
    const chosen = request?.mappingVersionIds;
    if (flow === undefined || chosen === undefined) return flow;
    const mappings = chosen.map((versionId) => {
      const found = this.#versions.get(versionId);
      if (found === undefined)
        throw new FlowNotConfigured(`Mapping version ${versionId} does not exist.`);
      return found;
    });
    return { ...flow, mappings } as Flow;
  }
}

/** Counters in memory: `prefix` and the next number, padded to `width`, per flow and environment. */
export class MemoryReferences implements References {
  readonly #next = new Map<string, number>();
  readonly #prefix: string;
  readonly #width: number;
  readonly #first: number;

  constructor(options: { prefix?: string; width?: number; first?: number } = {}) {
    this.#prefix = options.prefix ?? "IC";
    this.#width = options.width ?? 6;
    this.#first = options.first ?? 1;
  }

  async allocate(_client: unknown, flow: Flow, environment: string): Promise<string> {
    const key = `${flow.id}:${environment}`;
    const number = this.#next.get(key) ?? this.#first;
    this.#next.set(key, number + 1);
    return `${this.#prefix}${String(number).padStart(this.#width, "0")}`;
  }
}

/**
 * The translator in the process, for the tests: the same evaluator and the same check of a canonical
 * output as the service runs, on the same archive, and without its limits. A worker without the
 * service uses `ProcessTranslator`.
 */
export class LocalTranslator implements Translator {
  readonly #archive: Archive;
  /** Each mapping compiled once: a file of 10,000 messages runs the same one 10,000 times. */
  readonly #compiled = new WeakMap<Mapping, CompiledMapping>();
  calls = 0;

  constructor(archive: Archive) {
    this.#archive = archive;
  }

  async runMapping(mapping: Mapping, inputSha256: string): Promise<string> {
    this.calls++;
    const input = JSON.parse(new TextDecoder().decode(await this.#archive.get(inputSha256)));
    try {
      let compiled = this.#compiled.get(mapping);
      if (compiled === undefined) {
        compiled = compileMapping(mapping);
        this.#compiled.set(mapping, compiled);
      }
      const output = await compiled.run(input);
      const invalid = outputProblem(mapping, output);
      if (invalid !== null) {
        throw new MappingFailed(
          CANONICAL_INVALID,
          invalid.path || null,
          canonicalProblemText(invalid),
        );
      }
      return await this.#archive.put(new TextEncoder().encode(JSON.stringify(output)));
    } catch (error) {
      if (error instanceof MappingError)
        throw new MappingFailed(error.code, error.field, error.message);
      throw error;
    }
  }
}
