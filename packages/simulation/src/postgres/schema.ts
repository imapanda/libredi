import type { State } from "@libredi/lifecycle";
import { type Table, table } from "./engine.ts";

/*
 * The tables of packages/db/migrations that the pipeline reads and writes, with the columns it
 * needs, under the names of the migrations.
 */

export type Environment = "test" | "production";
export type Direction = "inbound" | "outbound";

export interface MessageRow {
  readonly id: string;
  readonly environment: string;
  readonly direction: Direction;
  readonly partnerId: string | null;
  readonly endpointId: string | null;
  readonly flowId: string | null;
  readonly fileSha256: string;
  readonly fileName: string | null;
  readonly state: State;
  readonly duplicateOf: string | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly idempotencyKey: string | null;
  readonly receivedAt: Date;
  readonly recordedAt: number;
  readonly replayOf: string | null;
  readonly replayVersions: readonly string[] | null;
}

export interface TransitionRow {
  readonly id: number;
  readonly messageId: string;
  readonly from: State;
  readonly to: State;
  readonly at: number;
  readonly component: string;
  /** The mapping versions it ran with, for a move to `mapped`. */
  readonly versions: readonly string[] | null;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface InterchangeRow {
  readonly id: number;
  readonly messageId: string;
  readonly position: number;
  readonly environment: string;
  readonly direction: Direction;
  readonly senderId: string;
  readonly senderQualifier: string;
  readonly recipientId: string;
  readonly recipientQualifier: string;
  readonly reference: string;
  /** Of an inbound replay: left out of the unique index. */
  readonly replay: boolean;
}

/** A CONTRL, and the interchange it answers (0038). */
export interface AcknowledgementRow {
  readonly id: number;
  readonly messageId: string;
  readonly role: "acknowledgement-sent" | "acknowledgement-received";
  readonly sha256: string;
  readonly position: number;
  readonly outcome: string;
  /** Sent: what the connectors said of its delivery, if anything. */
  readonly delivered: boolean | null;
  /** Received: the message of the CONTRL, and whether the one it answers took it. */
  readonly contrlMessageId: string | null;
  readonly applied: boolean | null;
}

export interface OutputRow {
  readonly messageId: string;
  readonly versions: readonly string[];
  readonly files: readonly {
    readonly sha256: string;
    readonly fileName: string;
    readonly deliveredAt: number | null;
    /** What an AS2 partner answered: no endpoint of a run has one (0053). */
    readonly receipt: unknown;
  }[];
}

export interface DocumentRow {
  readonly messageId: string;
  readonly position: number;
  readonly edifact: string | null;
  readonly canonical: string | null;
}

export interface CounterRow {
  readonly next: number;
  readonly prefix: string;
  readonly width: number;
}

/** A job in the table of its queue (pgmq.q_<queue>). */
export interface JobRow {
  readonly queue: string;
  readonly id: number;
  readonly readCount: number;
  /** When it can be read (`vt`), in ms on the clock of the database. */
  readonly visibleAt: number;
  readonly enqueuedAt: number;
  /** When it was last taken; null for a job that no one has, or that was given back as it was. */
  readonly lastReadAt: number | null;
  readonly message: unknown;
  readonly headers: Readonly<Record<string, unknown>> | null;
}

// Configuration, as the api stores it.

export interface IdentifierRow {
  readonly partnerId: string;
  readonly environment: string;
  readonly value: string;
  readonly qualifier: string;
}

export interface EndpointRow {
  readonly id: string;
  readonly environment: string;
  readonly partnerId: string | null;
  readonly name: string;
  readonly kind: string;
  /** False: no file comes in through it. */
  readonly enabled: boolean;
}

export interface VersionRow {
  readonly id: string;
  readonly mappingId: string;
  readonly name: string;
  readonly version: number;
  readonly status: "draft" | "promoted" | "retired";
  readonly document: Readonly<Record<string, unknown>>;
}

export interface FlowRow {
  readonly id: string;
  readonly environment: string;
  readonly partnerId: string;
  readonly direction: Direction;
  readonly messageType: string;
  readonly messageVersion: string;
  readonly associationCode: string;
  readonly acknowledgement: string;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly sourceEndpointId: string;
  readonly destinationEndpointId: string;
  readonly versionIds: readonly string[];
}

/** What a partner sent on its last day: kept by a trigger on api.messages. */
export interface PartnerDayRow {
  readonly partnerId: string;
  /** In days since 1970, UTC. */
  readonly day: number;
  readonly files: number;
}

export const messages = table<MessageRow>("api.messages");
export const partnerDays = table<PartnerDayRow>("api.partner_days");
export const transitions = table<TransitionRow>("api.transitions");
export const interchanges = table<InterchangeRow>("api.interchanges");
export const acknowledgements = table<AcknowledgementRow>("api.acknowledgements");
export const outputs = table<OutputRow>("api.outputs");
export const documents = table<DocumentRow>("api.documents");
export const counters = table<CounterRow>("api.reference_counters");
export const partners = table<{ readonly id: string; readonly environment: string }>(
  "api.partners",
);
export const identifiers = table<IdentifierRow>("api.partner_identifiers");
export const endpoints = table<EndpointRow>("api.endpoints");
export const versions = table<VersionRow>("api.mapping_versions");
export const flows = table<FlowRow>("api.flows");
/** The queues that notify on each job sent, and how often at most (migration 0013). */
export const throttles = table<{
  readonly everyMs: number;
  readonly lastNotifiedAt: number;
}>("pgmq.notify_insert_throttle");

const queues = new Map<string, Table<JobRow>>();

/** The table of the jobs of a queue. */
export function jobsOf(queue: string): Table<JobRow> {
  let found = queues.get(queue);
  if (found === undefined) {
    found = table<JobRow>(`pgmq.q_${queue}`);
    queues.set(queue, found);
  }
  return found;
}

/** The names of the unique indexes that can refuse a row, as PostgreSQL gives them. */
export const UNIQUE = {
  archiveObject: "archive_objects_pkey",
  message: "messages_pkey",
  idempotencyKey: "messages_idempotency_key",
  content: "messages_same_content",
  interchange: "interchanges_same_reference",
  interchangePosition: "interchanges_message_id_position_key",
  messageFile: "message_files_pkey",
  acknowledgementSent: "acknowledgements_sent_once",
  acknowledgementReceived: "acknowledgements_contrl",
} as const;
