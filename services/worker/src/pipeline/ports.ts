import type {
  EnvelopeSettings,
  OverridesView,
  PartyExpectation,
  RegistryView,
  SentInterchange,
} from "@libredi/edifact";
import type { EInvoiceFormat } from "@libredi/einvoice";
import type { CsvFormat, FixedWidthFormat, JsonFormat, XmlFormat } from "@libredi/erp-formats";
import type { State, Transition } from "@libredi/lifecycle";
import type { Mapping } from "@libredi/mapping";
import { type SqlClient, UnavailableError } from "@libredi/queue";

/*
 * What the pipeline of the worker needs from the rest of Libredi, as ports. Until the data model
 * (#237), the archive (#229) and the translator (#254) are merged, `memory.ts` implements them in
 * memory; their real implementations will write through `client`, the connection of the job's
 * transaction, so that what a step records, the next job it sends and the removal of its own job
 * commit together.
 */

/** A message as the worker sees it. */
export interface StoredMessage {
  readonly id: string;
  readonly environment: "test" | "production";
  readonly flowId: string;
  readonly state: State;
  /**
   * The file as received, in the archive: the EDIFACT file of an inbound message, the ERP file of
   * an outbound one.
   */
  readonly fileSha256: string;
  /** The name of that file, which an ERP format of several files needs to tell them apart. */
  readonly fileName?: string;
  /** The ERP files written for it, once rendered. */
  readonly outputs?: readonly OutputFile[];
  /** When it entered its state. */
  readonly since?: Date;
  /** A failed message given by {@link MessageStore.sentTo}: the code of its error. */
  readonly errorCode?: string;
  /** Outbound: what was sent, to recognise its acknowledgement (CONTRL). */
  readonly sent?: SentInterchange;
  /** The partner the file came from (inbound) or goes to (outbound). */
  readonly partner?: string;
  /**
   * A replay (a message of its own): the mapping versions chosen when it was replayed, ids of
   * api.mapping_versions, which run instead of those of the flow.
   */
  readonly mappingVersionIds?: readonly string[];
  /** A replay: the message it repeats. It claims its interchanges when no message of its file did. */
  readonly replayOf?: string;
}

/** An inbound interchange as its UNB names it: the second duplicate key of ADR 5 (#556). */
export interface InterchangeKey {
  readonly sender: string;
  readonly senderQualifier: string;
  readonly recipient: string;
  readonly recipientQualifier: string;
  readonly reference: string;
}

/** An interchange that an original claimed already: its position in the file (from 1), and the original. */
export interface RepeatedInterchange {
  readonly position: number;
  readonly originalMessageId: string;
}

export interface OutputFile {
  readonly name: string;
  readonly sha256: string;
  /** In bytes: the database records it with the archived object. */
  readonly size?: number;
  /** The connectors delivered it (transport.result). */
  readonly delivered?: boolean;
  /** What the partner answered, when its transport has receipts. */
  readonly receipt?: DeliveryReceipt;
}

/** The receipt of a delivery (contracts/jobs/transport-result): what an AS2 partner answered. */
export interface DeliveryReceipt {
  readonly kind: "as2-mdn";
  readonly messageId: string;
  readonly disposition: string;
  readonly mic: string;
  readonly at: string;
}

/** One document of a message, as recorded for the console (#122). */
export interface DocumentRecord {
  readonly sha256: string;
  readonly size: number;
  readonly reference?: string;
  readonly messageType?: string;
  readonly messageVersion?: string;
}

/** An acknowledgement (CONTRL) written for an interchange received, as it goes to the connectors. */
export interface AcknowledgementSent {
  readonly sha256: string;
  readonly size: number;
  readonly name: string;
  /** The interchange answered: its place in the file, from 1, and its reference (UNB 0020). */
  readonly position: number;
  readonly interchange: string;
  readonly outcome: "accepted" | "partially_rejected" | "rejected";
  /** The control reference of the CONTRL itself. */
  readonly reference: string;
}

/** What a partner's CONTRL says of an outbound message it was matched with. */
export interface AcknowledgementReceived {
  readonly messageId: string;
  readonly outcome: "accepted" | "partially_rejected" | "rejected" | "received";
  /** False when it says the contrary of the answer the message has, which stays. */
  readonly applied: boolean;
}

/** What the connectors say of the delivery of an acknowledgement; `error` when it failed. */
export interface AcknowledgementResult {
  readonly sha256: string;
  readonly at: Date;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface MessageStore {
  get(client: SqlClient, id: string): Promise<StoredMessage | undefined>;
  /**
   * Records a transition of the message, if the message is still in `transition.from`: false when
   * it is not (another attempt moved it already), and then nothing is recorded.
   */
  record(client: SqlClient, id: string, transition: Transition): Promise<boolean>;
  /**
   * Records one form of the documents of a message, in order (the first is position 1): `edifact`,
   * the EDIFACT messages as trees, or `canonical`. Recording the same form again replaces it.
   */
  setDocuments(
    client: SqlClient,
    id: string,
    form: "edifact" | "canonical",
    documents: readonly DocumentRecord[],
  ): Promise<void>;
  /**
   * Records the ERP files of a mapped message, once, with the mapping versions that made them
   * (ids of api.mapping_versions): false when it has them already.
   */
  setOutputs(
    client: SqlClient,
    id: string,
    outputs: readonly OutputFile[],
    mappingVersionIds?: readonly string[],
  ): Promise<boolean>;
  /**
   * Marks a file of the message delivered: `unknown` when it is not one of its outputs (a CONTRL
   * sent back, for example), `already` when it was marked, else whether every output is delivered.
   */
  markDelivered(
    client: SqlClient,
    id: string,
    sha256: string,
  ): Promise<"unknown" | "already" | "some" | "all">;
  /**
   * Keeps what the partner answered to a file of the message (the MDN of AS2), with the file: the
   * first one stays. Nothing for a file that is not one of its outputs.
   */
  recordReceipt(
    client: SqlClient,
    id: string,
    sha256: string,
    receipt: DeliveryReceipt,
  ): Promise<void>;
  /**
   * Claims the interchanges of an inbound message, all or none, so that the same interchange is
   * processed once whatever file it comes in: empty when it claimed them (or had already), else
   * the interchanges an original claimed already, and then it claimed none. A replay claims none
   * when a message of its file holds them, or when it repeats a duplicate: it processes them again.
   */
  claimInterchanges(
    client: SqlClient,
    id: string,
    interchanges: readonly InterchangeKey[],
  ): Promise<RepeatedInterchange[]>;
  /**
   * Gives a received inbound message the flow that reads what its file holds, by the UNH of its
   * first message, and returns it: the intake, which does not read the files, gave it the first
   * flow of its endpoint (#679). What the message has already ("" for none) when no flow reads it,
   * for a replay, and for an outbound message.
   */
  route(client: SqlClient, id: string, message: MessageRead): Promise<string>;
  /**
   * Records what an outbound message sent, for the acknowledgement to come, and whether it asked
   * for one (UNB 0031): one that did not waits for none (#653).
   */
  setSent(
    client: SqlClient,
    id: string,
    sent: SentInterchange,
    acknowledgementRequested: boolean,
  ): Promise<void>;
  /**
   * Records the CONTRLs written for an inbound message, in the transaction that hands them to the
   * connectors: an interchange has one, and a second is refused.
   */
  recordAcknowledgementsSent(
    client: SqlClient,
    id: string,
    acknowledgements: readonly AcknowledgementSent[],
  ): Promise<void>;
  /**
   * Records what became of the delivery of a CONTRL of an inbound message: false when the file is
   * not one of them. Delivered, it stays so, whatever is told later.
   */
  acknowledgementResult(
    client: SqlClient,
    id: string,
    result: AcknowledgementResult,
  ): Promise<boolean>;
  /** Records what the CONTRL of the message `contrlId` says of the outbound messages it answers. */
  recordAcknowledgementsReceived(
    client: SqlClient,
    contrlId: string,
    acknowledgements: readonly AcknowledgementReceived[],
  ): Promise<void>;
  /** The delivered outbound messages of an environment, with what they sent. */
  awaitingAcknowledgement(
    client: SqlClient,
    environment: "test" | "production",
  ): Promise<StoredMessage[]>;
  /**
   * The outbound messages sent to `partner` whose interchange has one of `references`: what a
   * CONTRL of that partner may answer, whatever their state. An interchange is recorded with the
   * delivery job, so its partner may answer before the result of the delivery is applied (#607).
   * They stay as they are until the transaction ends.
   */
  sentTo(
    client: SqlClient,
    environment: "test" | "production",
    partner: string,
    references: readonly string[],
  ): Promise<StoredMessage[]>;
  /**
   * For a replay: how the other messages of the same file left `received` (those it repeats, and
   * their other replays), with the code of those that failed there (#606).
   */
  earlierReadings(client: SqlClient, id: string): Promise<readonly EarlierReading[]>;
  /** The identifiers of a partner, with their qualifier (empty when the scheme has none). */
  partnerIdentifiers(client: SqlClient, partner: string): Promise<readonly PartnerIdentifier[]>;
  /**
   * How many partners of the environment could own each of these senders, in their order: those
   * with an identifier of its value whose qualifier is the same or empty (which takes any). More
   * than one: the sender is ambiguous. Counts, never who they are, in one query.
   */
  senderPartners(
    client: SqlClient,
    environment: string,
    senders: readonly PartnerIdentifier[],
  ): Promise<number[]>;
}

/** What a message of a file is, by its UNH. */
export interface MessageRead {
  /** The type, such as `ORDERS`. */
  readonly type: string;
  /** The version and the release together, such as `D96A`. */
  readonly version: string;
  /** The association assigned code, such as `EAN008`; empty when there is none. */
  readonly association: string;
}

/** How another message of the same file as a replay left `received`. */
export interface EarlierReading {
  readonly to: State;
  readonly errorCode?: string;
}

/** An identifier of a partner, as its settings give it: what its interchanges say it is. */
export interface PartnerIdentifier {
  readonly value: string;
  readonly qualifier: string;
}

/** The content-addressed archive: bytes in, their SHA-256 out (#229). */
export interface Archive {
  put(bytes: Uint8Array): Promise<string>;
  get(sha256: string): Promise<Uint8Array>;
  /** Whether the archive holds the object, without reading it; optional. */
  has?(sha256: string): Promise<boolean>;
  /** The size of the object in bytes, without reading it, undefined without it; optional. */
  size?(sha256: string): Promise<number | undefined>;
}

/** A failure of the translator that a retry cannot fix: the mapping fails on this document (422). */
export class MappingFailed extends Error {
  override readonly name = "MappingFailed";
  readonly code: string;
  readonly field: string | null;

  constructor(code: string, field: string | null, message: string) {
    super(message);
    this.code = code;
    this.field = field;
  }
}

/** The translator does not find the document in its archive, or finds it damaged. */
export class MappingInputUnreadable extends Error {
  override readonly name = "MappingInputUnreadable";
}

/**
 * The translator cannot read a file that the worker reads: they do not share one archive folder, or
 * the disk of the translator fails. No message can be mapped until they do: the jobs wait.
 */
export class ArchiveNotShared extends UnavailableError {
  override readonly name = "ArchiveNotShared";
}

/**
 * The translator service (#254): runs a mapping on a JSON document of the archive and answers the
 * reference of the output. Throws MappingFailed when the mapping fails on the document,
 * MappingInputUnreadable when it cannot read it, and an UnavailableError of @libredi/queue when it
 * does not answer or cannot work now: the job then waits for it. Any other error is retried.
 * `signal` ends the call, and any wait for a translator that is busy.
 */
export interface Translator {
  runMapping(mapping: Mapping, inputSha256: string, signal?: AbortSignal): Promise<string>;
}

export type ErpFormat = CsvFormat | FixedWidthFormat | JsonFormat | XmlFormat | EInvoiceFormat;

/** What the worker needs of an inbound flow (contracts/flow, #255). */
export interface InboundFlow {
  readonly direction: "inbound";
  readonly id: string;
  /** The message the flow reads: UNH 0065, 0052, 0054, 0051. */
  readonly message: {
    readonly type: string;
    readonly version: string;
    readonly release: string;
    readonly agency: string;
  };
  readonly registries: readonly RegistryView[];
  /**
   * What the partner changes in them (contracts/overrides), applied in order: to check what it
   * sends, in the CONTRL that answers it, and in the trees its messages are read into (#711).
   */
  readonly overrides?: readonly OverridesView[];
  /** Applied one after the other, each with its version for the record of the transition. */
  readonly mappings: readonly FlowMapping[];
  readonly format: ErpFormat;
  /** The file name for JSON and XML formats, which name none; an e-invoice format names its own. */
  readonly outputName: string;
  /**
   * How the ERP files of a message are named. `per-message` (the default, ADR 12): the name of
   * the format with the message's id before its extension, `orders-<id>.csv`, so that two messages
   * never write the same file and no delivery meets a `CONFLICT`. `as-configured`: the name of the
   * format as it is, for an ERP that reads one fixed name and removes the file once read.
   */
  readonly fileNames?: "per-message" | "as-configured";
  /** The outbound endpoint of the connectors that receives the ERP files. */
  readonly endpoint: string;
  /**
   * Where the CONTRL of an interchange that asks for one (UNB 0031) goes: an outbound endpoint of
   * the connectors, back to the partner. Without it, no CONTRL is written.
   */
  readonly acknowledgements?: {
    readonly endpoint: string;
    /** As {@link OutboundFlow.fileNames}, for the CONTRLs. */
    readonly fileNames?: "per-message";
  };
  /**
   * Whether production takes the interchanges marked as a test (UNB 0035) as real ones (#848): for a
   * partner that leaves the indicator on. By default their files fail there. Test takes them all.
   */
  readonly acceptTests?: boolean;
  /** The parties each message must name (NAD), for this environment; no check without them. */
  readonly parties?: readonly PartyExpectation[];
}

/** What the worker needs of an outbound flow: ERP files to one EDIFACT interchange. */
export interface OutboundFlow {
  readonly direction: "outbound";
  readonly id: string;
  /** The message it writes, with the association code of UNH. */
  readonly message: {
    readonly type: string;
    readonly version: string;
    readonly release: string;
    readonly agency: string;
    readonly associationCode?: string;
  };
  readonly registries: readonly RegistryView[];
  /** As {@link InboundFlow.overrides}, for the messages built for the partner. */
  readonly overrides?: readonly OverridesView[];
  /** The ERP mappings first, the partner's mapping last. */
  readonly mappings: readonly FlowMapping[];
  /** The ERP format it reads; an XML or JSON format describes its file (`fields`, `records`). */
  readonly format: CsvFormat | FixedWidthFormat | JsonFormat | XmlFormat;
  /**
   * The envelope of the interchanges, without the reference and the date of each, nor the test
   * indicator, which the environment of the message gives (#604).
   */
  readonly envelope: Omit<EnvelopeSettings, "reference" | "preparedAt" | "test">;
  /** The outbound endpoint of the connectors that sends the interchanges to the partner. */
  readonly endpoint: string;
  /**
   * How the interchanges are named: by their control reference, `<reference>.edi`, unless
   * `per-message`, which adds the id of the message. References are numbered per partner, so two
   * partners whose interchanges go to one folder would write the same names (#608).
   */
  readonly fileNames?: "per-message";
  /**
   * Whether production applies a CONTRL marked as a test (UNB 0035) to what this flow sent (#919):
   * for a partner that leaves the indicator on. By default it fails there: it answers a test.
   */
  readonly acceptTests?: boolean;
  /** The parties each message it writes must name (NAD), for this environment. */
  readonly parties?: readonly PartyExpectation[];
}

export type Flow = InboundFlow | OutboundFlow;

/**
 * A mapping of a flow: the document, the name and number of its version, and the id of that
 * version in api.mapping_versions, which the history of the message records (#452).
 */
export type FlowMapping = Mapping & {
  readonly name: string;
  readonly version: number;
  /** The id of the version in api.mapping_versions; absent for a flow that is not stored. */
  readonly versionId?: string;
};

/** What a step asks of the flow of its message. */
export interface FlowRequest {
  /** The connection of the job's transaction, which reads the flow. */
  readonly client: SqlClient;
  /**
   * A replay's mapping versions (ids of api.mapping_versions, in the order they run), recorded on
   * the message when it was replayed: they run instead of those of the flow.
   */
  readonly mappingVersionIds?: readonly string[];
}

/**
 * A flow that cannot run as it is configured: a mapping version missing, no ERP format, no
 * endpoint to deliver to, a draft in production. The message fails with `FLOW_NOT_CONFIGURED`
 * and the reason, for a person to fix the flow and replay it: retrying would change nothing.
 */
export class FlowNotConfigured extends Error {
  override readonly name = "FlowNotConfigured";
  readonly code = "FLOW_NOT_CONFIGURED";
}

export interface Flows {
  /**
   * The flow as it is to run now, with the replay's mapping versions when the request gives them;
   * undefined when there is no such flow. Throws FlowNotConfigured when it cannot run.
   */
  get(id: string, request?: FlowRequest): Promise<Flow | undefined>;
}

/**
 * Interchange control references (UNB 0020) of what the worker writes (interchanges of outbound
 * flows, CONTRLs of inbound ones), gap-free per partner and environment: the function
 * api.allocate_reference of the data model (#237), which locks the counter in the transaction of
 * `client`, so that a step that rolls back gives its number back.
 */
export interface References {
  allocate(client: SqlClient, flow: Flow, environment: "test" | "production"): Promise<string>;
}
