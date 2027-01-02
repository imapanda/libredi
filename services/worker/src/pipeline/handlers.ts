import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Acknowledged,
  acknowledge,
  type Correlation,
  type CorrelationProblem,
  checkParties,
  correlate,
  DocumentError,
  type InterchangeAcknowledgement,
  type InterchangeSummary,
  ParseError,
  parseMessages,
  partyError,
  type RegistryView,
  readContrl,
  readingRegistry,
  readMessage,
  type SentInterchange,
  SerializeError,
  TokenizeError,
  type ValidationIssue,
  validate,
  writeInterchange,
} from "@libredi/edifact";
import { describeProblems, EInvoiceError, writeEInvoices } from "@libredi/einvoice";
import {
  FormatError,
  readFiles,
  renderCsv,
  renderFixedWidth,
  renderJson,
  renderXml,
  TooLargeError,
} from "@libredi/erp-formats";
import { type ErrorIssue, move, type State } from "@libredi/lifecycle";
import { MAPPING_ENGINE } from "@libredi/mapping";
import {
  type Delivery,
  type Job,
  PermanentError,
  type SqlClient,
  sendJob,
  UnavailableError,
} from "@libredi/queue";
import { refusal } from "./acknowledgements.ts";
import { isAlertDelivery } from "./alerts.ts";
import { guardArchive } from "./archive-guard.ts";
import { documentsOfErpFile, whichDocument } from "./canonical.ts";
import { advance, inParallel, places, withinTime } from "./in-parallel.ts";
import { afterTries, jobArchive } from "./job-archive.ts";
import {
  DELIVER_QUEUE,
  deliverJobs,
  deliveryNameProblem,
  endpointGroup,
  MESSAGES_QUEUE,
  partnerGroup,
  perMessage,
  pipelineJobs,
} from "./jobs.ts";
import { packedDocuments } from "./packed-documents.ts";
import {
  type AcknowledgementReceived,
  type AcknowledgementSent,
  type Archive,
  ArchiveNotShared,
  type DeliveryReceipt,
  type DocumentRecord,
  type Flow,
  FlowNotConfigured,
  type Flows,
  type InboundFlow,
  MappingFailed,
  MappingInputUnreadable,
  type MessageRead,
  type MessageStore,
  type OutboundFlow,
  type OutputFile,
  type PartnerIdentifier,
  type References,
  type StoredMessage,
  type Translator,
} from "./ports.ts";
import { createRoom, type Room } from "./room.ts";

/**
 * The name of what goes to a partner (#608): `<reference>.edi` for an interchange and
 * `<reference>.contrl.edi` for a CONTRL. References are numbered per partner and environment, so
 * the name says what they do not: `.test` in the test environment, whose endpoint may be the
 * folder of production's, and the id of the message (`per-message`) where the files of other
 * partners go too.
 */
export function partnerFileName(
  reference: string,
  kind: "interchange" | "contrl",
  message: Pick<StoredMessage, "id" | "environment">,
  fileNames?: "per-message",
): string {
  const base = fileNames === "per-message" ? perMessage(reference, message.id) : reference;
  const test = isTest(message) ? ".test" : "";
  return `${base}${test}${kind === "contrl" ? ".contrl" : ""}.edi`;
}

/**
 * Whether what a message sends is a test (UNB 0035): all of the test environment is, and nothing
 * of production, whatever the flow's settings say (#604). Flows reach production by promotion,
 * with the settings they had in test.
 */
const isTest = (message: Pick<StoredMessage, "environment">): boolean =>
  message.environment !== "production";

/**
 * The message a job is about. Every job of the pipeline is (its job types keep the default
 * `messageId: "required"`, so the queue refuses one without it); a job without one is never retried.
 */
function messageIdOf(job: Job): string {
  if (job.messageId === undefined) {
    throw new PermanentError(`${job.type} is about a message, and this one names none`);
  }
  return job.messageId;
}

/*
 * The steps of a message, one job each, as `libredi convert` does them in one go:
 *
 *   message.parse   received -> parsed -> validated   inbound: the EDIFACT file, checked with the
 *                                                     registries; outbound: the ERP file, read
 *   message.map     validated -> mapped                the translator, document by document
 *   message.render  mapped                             inbound: the ERP files; outbound: the EDIFACT
 *                                                     interchange, numbered and checked; then
 *                                                     transport.deliver to the connectors
 *
 * Every step is idempotent: a job delivered again (a retry, or a lease that ended) finds the
 * message past its step and does nothing; the store records a move only from the state it
 * expects. The next job is sent with the client of the job's transaction, so it exists if and
 * only if the step committed (the queue removes the job in the same transaction, fenced by its
 * attempt).
 */

export interface PipelineDependencies {
  readonly store: MessageStore;
  readonly archive: Archive;
  readonly translator: Translator;
  readonly flows: Flows;
  /** Numbers the interchanges of outbound flows. */
  readonly references?: References;
  /** The time an interchange is prepared at (UNB 0017/0019). Default: now. */
  readonly now?: () => Date;
  /** The component recorded on each transition. Default "worker". */
  readonly component?: string;
  /**
   * Whether a step goes on with the next one in the same job and transaction (true, the default),
   * or sends it as a job of its own (false). Both record one transition per change of state; going
   * on saves, per message, two jobs sent, read and deleted, and four transactions.
   */
  readonly chainSteps?: boolean;
  /**
   * Most interchanges, groups and messages of an inbound file: {@link MOST_MESSAGES_PER_FILE},
   * unless a test says less.
   */
  readonly mostMessagesPerFile?: number;
  /** The room for the large files in hand ({@link createRoom}), for a test to say less. */
  readonly room?: Room;
  /**
   * Calls to the translator that the jobs of this replica have in hand together: as many as it runs
   * jobs, so that a file of many documents takes the places the others leave, and the replica never
   * asks more of the translator, which refuses what is past its capacity, than a call a job.
   * Default {@link MAPPINGS_AT_ONCE}.
   */
  readonly mappingsAtOnce?: number;
  /** How long a job maps documents: {@link MAPPING_SLICE_MS}, unless a test says less. */
  readonly mappingSliceMs?: number;
  /** How long a job asks the translator at most: {@link TRANSLATING_MS}, unless a test says less. */
  readonly translatingMs?: number;
}

/**
 * Most interchanges, groups and messages of one inbound file, counted together. Every message of
 * a file is a document that the jobs of the file map, render and record one after the other
 * within their time limit; the validation keeps a record of each interchange and each message for
 * the CONTRL, and each interchange that asks gets a CONTRL of its own. A file of more fails with
 * `TOO_MANY_MESSAGES` before any of that, and the partner is asked to split it. Files are read
 * message by message, so the size of a file of fewer does not matter, up to what the intake takes.
 */
export const MOST_MESSAGES_PER_FILE = 10_000;

/**
 * The most interchanges of a file that the worker answers, each with a CONTRL of its own: a number
 * of the partner's counter, a file in the archive and a delivery. Like the limit above, it keeps the
 * job within its time, on a slow archive too; a file that asks for more is refused before any is
 * written.
 */
export const MOST_ACKNOWLEDGEMENTS_PER_FILE = 500;

/**
 * A message of more documents than this does each of its steps in a job of its own: the work of a
 * few thousand documents does not fit with the rest of the message in the time limit of one job,
 * and a failure would redo all of it.
 */
const MOST_DOCUMENTS_CHAINED = 100;

/** Trees and documents of a file written to the archive at the same time. */
const WRITES_AT_ONCE = 8;
/** Documents of a message that the translator maps at the same time, when no other needs it. */
const MAPPINGS_AT_ONCE = 4;

/**
 * How long a `message.map` job goes on with the documents of its message before it commits what it
 * has done and leaves the rest to another job: the time limit of a job then bounds no file, a
 * crash redoes the documents of one job, the messages of other partners are taken in between, and a
 * replica told to stop is done soon.
 */
export const MAPPING_SLICE_MS = 10_000;
/**
 * The jobs that the documents of a message may take, when the translator is slow: a job does its
 * share of them even past {@link MAPPING_SLICE_MS}. Each job carries the addresses of every
 * document, so without it their number, and what is written to the queue for a file, would grow
 * with the square of its size.
 */
const MAPPING_JOBS = 64;
/** The longest a job goes on for its share: far from the time limit of a job (5 minutes). */
const LONGEST_SLICE_MS = 60_000;
/**
 * The longest a job asks the translator for anything, its waits for a place and for a translator
 * that is busy included: what it did is then kept, or the job is retried. Without a limit for the
 * whole job, the waits of its calls add up when the translator is busy for long, past the time limit
 * of a job, which ends the replica and the other jobs it runs.
 */
export const TRANSLATING_MS = 120_000;
/** Before a call to the translator that failed is made again, in a message of many documents. */
const SECOND_CALL_MS = 500;
/** Seconds before the documents that follow such a failure are tried again. */
const AFTER_FAILURE_SECONDS = 5;
/** Seconds before a job that found no room for its file comes back. */
const WITHOUT_ROOM_SECONDS = 10;

/** A mapping that fails on a document: its name, and the hash of the document. */
class DocumentNotMapped extends Error {
  readonly mapping: string;
  readonly document: string;
  readonly reason: MappingFailed;

  constructor(mapping: string, document: string, reason: MappingFailed) {
    super(reason.message);
    this.mapping = mapping;
    this.document = document;
    this.reason = reason;
  }
}

/** The size of a file of the archive, without reading it when the archive can tell. */
const sizeOf = async (archive: Archive, sha256: string): Promise<number | undefined> =>
  archive.size === undefined ? (await archive.get(sha256)).byteLength : await archive.size(sha256);

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, i) => item === b[i]);

/**
 * The codes of a file that failed at `received` and whose sender got no CONTRL, though it may have
 * asked for one: refused before it was answered, or not read at all. A replay of it answers, once.
 * After any other outcome the partner has its answer (#606).
 */
const UNANSWERED: ReadonlySet<string> = new Set([
  "ARCHIVE_FILE_DAMAGED",
  "ARCHIVE_FILE_MISSING",
  "FLOW_NOT_CONFIGURED",
  "PROCESSING_STOPPED",
  "SENDER_AMBIGUOUS",
  "SENDER_NOT_PARTNER",
  "TOO_MANY_INTERCHANGES",
  "TOO_MANY_MESSAGES",
  "TOO_MANY_SENDERS",
]);

/**
 * Most distinct senders (UNB, identification and qualifier) of one file. A file comes from one
 * partner, which sends under one identifier, or a few: past this it is not one partner's, and it is
 * refused with `TOO_MANY_SENDERS` before the database is asked about any of them.
 */
export const MOST_SENDERS_PER_FILE = 50;

/**
 * The reference of a message (UNH 0062) as its document records it: an..14. The validation refuses
 * a longer one (`VALUE_TOO_LONG`), and so would the database: should one pass, its document is
 * recorded without it.
 */
function documentReference(reference: string | undefined): { reference?: string } {
  const valid = reference !== undefined && reference.length >= 1 && reference.length <= 14;
  return valid ? { reference } : {};
}

/**
 * A text as the key of an interchange holds it: itself, or, longer than the `most` characters the
 * database takes, a hash of it after a `#`, so that a key too long is claimed all the same (#847). The
 * validation refuses one (`VALUE_TOO_LONG`), whatever the partner's rules: this is for one that would
 * pass. A reference the partner may send is an..14, and none is a `#` and 13 such characters by chance.
 */
function claimKey(text: string, most: number): string {
  if (text.length <= most) return text;
  const hash = createHash("sha256").update(text).digest("hex");
  return `#${BigInt(`0x${hash}`).toString(36).toUpperCase().slice(0, 13)}`;
}

/** The key of an interchange that names no recipient: no identifier, whose first character is not #. */
const NO_RECIPIENT = "#";

/** At most 20 characters of a value of a file, to quote it in an error among other words. */
const quoted = (text: string): string => (text.length > 20 ? `${text.slice(0, 20)}\u2026` : text);

/**
 * The error of a file that holds acknowledgements and other messages (#651). A file is one message
 * of the lifecycle, which ends acknowledged, as a CONTRL does, or delivered, as an order: reading
 * one kind would leave the other behind without a word. Undefined for a file of one kind.
 */
function mixed(start: Survey): { code: string; message: string } | undefined {
  if (start.contrl === null || start.business === null) return undefined;
  const where =
    start.contrl === start.business
      ? `interchange ${start.contrl + 1} of the file holds both`
      : `interchange ${start.contrl + 1} of the file is an acknowledgement (CONTRL) and interchange ${start.business + 1} is not`;
  return {
    code: "CONTRL_MIXED",
    message: `The file holds acknowledgements and other messages: ${where}. None of it is processed: no acknowledgement is applied, and its other messages are rejected. Ask the partner to send its acknowledgements in files of their own, and to send both again.`,
  };
}

/** Whether an interchange holds only CONTRL messages, which no CONTRL answers. */
const isAcknowledgement = (interchange: InterchangeSummary): boolean =>
  interchange.messages.length > 0 &&
  interchange.messages.every((message) => message.identifier[0] === "CONTRL");

/** What the messages of a flow are checked against: the directories, as the partner changes them. */
const rulesOf = (flow: Flow) => ({
  registries: [...flow.registries],
  overrides: [...(flow.overrides ?? [])],
});

/** The registries the messages of a flow are read into trees and built from trees with. */
const readingRegistries = (flow: Flow): RegistryView[] =>
  flow.registries.map((registry) => readingRegistry(registry, flow.overrides ?? []));

/** A qualifier is an..4. The table of the claims takes a longer one, but not its unique index. */
const QUALIFIER = 4;

/**
 * The error of a file that is valid with the partner's rules, and of which the tree of the directory
 * has no place for a part: a rule that only lowers a severity hides what would be lost. Undefined
 * for a file that is read whole, as any is without such rules, which are then not looked for.
 */
function unreadMessage(
  bytes: Uint8Array,
  flow: InboundFlow,
): { code: string; message: string } | undefined {
  if ((flow.overrides ?? []).length === 0) return undefined;
  const { type, version, release, agency } = flow.message;
  const registries = readingRegistries(flow);
  try {
    for (const unit of parseMessages(bytes)) {
      const id = [1, 2, 3, 4].map((c) => unit.unh.text(2, c) ?? "");
      // Of another type: refused for that, after.
      if (id.join() !== [type, version, release, agency].join()) return undefined;
      readMessage(unit, registries);
    }
  } catch (error) {
    if (!(error instanceof DocumentError)) {
      if (cannotBeRead(error)) return undefined;
      throw error;
    }
    return {
      code: "MESSAGE_NOT_READ",
      message: `The file is valid with the partner's rules, but a message of it has what the directory gives no place to: ${error.message}. Change the rules of the flow (settings.overrides) to allow it, rather than to hide the error.`,
    };
  }
  return undefined;
}

/** The id of a row of api.mapping_versions. */
const VERSION_ID = /^[1-9][0-9]{0,18}$/;

/**
 * The mapping versions of a flow as a message's history records them: the ids of
 * api.mapping_versions, or `name@version` for a flow that is not stored (the tests' flows).
 */
const versionsOf = (flow: Flow): string[] =>
  flow.mappings.map((m) => m.versionId ?? `${m.name}@${m.version}`);

/** The versions the map step gave the render job: those that made the output. */
const mappedWith = (job: Job): readonly string[] | undefined =>
  job.payload["mappingVersionIds"] as string[] | undefined;

const TOO_MANY_SENDERS = `The interchanges of the file name more than ${MOST_SENDERS_PER_FILE} senders (UNB), the most one partner may send under in one file: it is not processed, and gets no acknowledgement. Ask the partner to send each of its senders' interchanges in files of their own.`;

/** A date and time as the envelope settings take it: `2030-10-16T09:00`, in UTC. */
const preparedAt = (date: Date) => date.toISOString().slice(0, 16);

/** Why an answer of a CONTRL matches nothing that was sent, in plain words. */
const UNMATCHED: Readonly<Record<CorrelationProblem, string>> = {
  UNKNOWN_INTERCHANGE:
    "no interchange sent to this partner has this reference (or retention removed it since)",
  PARTIES_DIFFER: "the interchange of this reference was sent between other parties",
  DUPLICATE_ACKNOWLEDGEMENT: "the CONTRL answers it twice",
  // Of a matched interchange: the messages of what was sent are not kept, so this never comes.
  UNKNOWN_MESSAGE: "it names a message the interchange did not have",
};

/** The code of a message whose interchange the partner rejected, by CONTRL. */
const CONTRL_REJECTED = "CONTRL_REJECTED";

const encoder = new TextEncoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));
const decoder = new TextDecoder();
const parsed = async (archive: Archive, sha256: string): Promise<unknown> =>
  JSON.parse(decoder.decode(await archive.get(sha256)));

/** Whether an error is the engine's, for a file that cannot be read (as opposed to a fault of ours). */
const cannotBeRead = (error: unknown): error is TokenizeError | ParseError =>
  error instanceof TokenizeError || error instanceof ParseError;

/** The start of a file, read up to the most parts the worker processes in one. */
interface Survey {
  /** It holds more interchanges, groups and messages than that: it is read no further. */
  readonly tooMany: boolean;
  /** The first interchange that holds a CONTRL, from 0; null when none was read. */
  readonly contrl: number | null;
  /** The first interchange that holds a message of another type; null when none was read. */
  readonly business: number | null;
  /** The first message of another type than CONTRL (UNH); null when none was read. */
  readonly firstMessage: MessageRead | null;
  /** The sender (UNB) of each interchange read that names one, those without messages too. */
  readonly senders: readonly { readonly index: number; readonly sender: readonly string[] }[];
}

/** Whether a code of a UNH could be one of a flow: any text of 35 characters, such as `2.8e`. */
const couldBe = (code: string): boolean => code.length <= 35 && !code.includes("\u0000");

/**
 * Reads the start of a file, its interchanges, groups and messages counted together (UNB, UNG and
 * UNH), in the memory of one message, or of the segments between two, at a time. Past `most` of
 * them the rest is not read, so that the cost of a file to refuse does not grow with its size. A
 * file that cannot be read to its end gives what came before the damage; its validation says what
 * is wrong.
 */
function survey(bytes: Uint8Array, most: number): Survey {
  let parts = 0;
  let contrl: number | null = null;
  let business: number | null = null;
  let firstMessage: MessageRead | null = null;
  let last = -1;
  const senders: { index: number; sender: string[] }[] = [];
  try {
    for (const item of parseMessages(bytes).items()) {
      const { index, unb } = item.interchange;
      if (index !== last && unb !== null) {
        last = index;
        senders.push({ index, sender: [unb.text(2, 1) ?? "", unb.text(2, 2) ?? ""] });
      }
      if (item.kind === "message") {
        parts += 1;
        const text = (component: number) => item.unh.text(2, component) ?? "";
        if (text(1) === "CONTRL") contrl ??= index;
        else {
          business ??= index;
          firstMessage ??= { type: text(1), version: `${text(2)}${text(3)}`, association: text(5) };
        }
      } else {
        for (const segment of item.segments) {
          if (segment.tag === "UNB" || segment.tag === "UNG") parts += 1;
        }
      }
      if (parts > most) return { tooMany: true, contrl, business, firstMessage, senders };
    }
  } catch (error) {
    if (!cannotBeRead(error)) throw error;
  }
  return { tooMany: false, contrl, business, firstMessage, senders };
}

/**
 * The senders (UNB, identification and qualifier) of the CONTRL messages of a file, read as
 * readContrl reads them: a damaged file does not throw, and gives the senders read before the
 * damage. A CONTRL outside any interchange has an empty sender.
 */
function contrlSenders(bytes: Uint8Array): PartnerIdentifier[] {
  const senders: PartnerIdentifier[] = [];
  try {
    for (const message of parseMessages(bytes)) {
      if (message.unh.text(2, 1) !== "CONTRL") continue;
      const unb = message.interchange.unb;
      senders.push({ value: unb?.text(2, 1) ?? "", qualifier: unb?.text(2, 2) ?? "" });
    }
  } catch (error) {
    if (!cannotBeRead(error)) throw error;
  }
  return senders;
}

/**
 * Whether a sender could be an identifier of a partner at all: of a length one can have, without a
 * control character, which the database may not even take in a query. An identifier recorded without
 * a qualifier takes any, but not that.
 */
const couldIdentify = ({ value, qualifier }: PartnerIdentifier): boolean =>
  value.length <= 35 && qualifier.length <= 35 && !/\p{Cc}/u.test(`${value}${qualifier}`);

/** Whether a sender is one of a partner's identifiers, where one without a qualifier takes any. */
const isOneOf = (sender: PartnerIdentifier, identifiers: readonly PartnerIdentifier[]): boolean =>
  couldIdentify(sender) &&
  identifiers.some(
    (known) =>
      known.value === sender.value &&
      (known.qualifier === "" || known.qualifier === sender.qualifier),
  );

/** The distinct senders of a file, in the order it names them, up to MOST_SENDERS_PER_FILE. */
class DistinctSenders {
  readonly #seen = new Map<string, { sender: PartnerIdentifier; index: number }>();

  /** Adds the sender of the interchange `index`: false past the most, and then it is not added. */
  add(sender: PartnerIdentifier, index: number): boolean {
    const key = JSON.stringify([sender.value, sender.qualifier]);
    if (this.#seen.has(key)) return true;
    if (this.#seen.size === MOST_SENDERS_PER_FILE) return false;
    this.#seen.set(key, { sender, index });
    return true;
  }

  /**
   * The first interchange whose sender more than one partner of the environment could own, asked in
   * one query for the whole file.
   */
  async ambiguous(
    store: MessageStore,
    client: SqlClient,
    environment: string,
  ): Promise<number | undefined> {
    const seen = [...this.#seen.values()];
    if (seen.length === 0) return undefined;
    const partners = await store.senderPartners(
      client,
      environment,
      seen.map(({ sender }) => sender),
    );
    return seen.find((_, i) => (partners[i] ?? 0) > 1)?.index;
  }
}

/** A sender as the console shows it: `value:qualifier`, or `(missing)`. */
const senderText = (sender: PartnerIdentifier): string =>
  sender.value === ""
    ? "(missing)"
    : `${sender.value}${sender.qualifier === "" ? "" : `:${sender.qualifier}`}`;

/**
 * Issues an error keeps, for the console to point at them. api.messages.error holds at most 16384
 * bytes of JSON: the issues are cut to fit {@link MOST_ERROR_BYTES}, a margin under it, since the
 * values they quote from the file can grow when written as JSON (a control character takes six
 * bytes, \u0001) or as UTF-8.
 */
const MOST_ISSUES_KEPT = 10;
const MOST_ERROR_BYTES = 12_000;

const encoder8 = new TextEncoder();
const bytesOf = (value: unknown) => encoder8.encode(JSON.stringify(value)).length;

/** The error of a failed message, from the first issues of a validation. */
export function validationError(issues: readonly ValidationIssue[], count: number) {
  const [first] = issues;
  const more = count > 1 ? ` (and ${count - 1} more)` : "";
  const error = {
    code: first?.code ?? "INVALID",
    message: `${first?.message ?? "The file is not valid."}${more}`.slice(0, 2000),
    issues: issues.slice(0, MOST_ISSUES_KEPT).map(
      (issue): ErrorIssue => ({
        code: issue.code,
        severity: issue.severity,
        message: issue.message.slice(0, 300),
        expected: issue.expected?.slice(0, 100) ?? null,
        found: issue.found?.slice(0, 100) ?? null,
        tag: issue.position.tag,
        element: issue.position.element,
        component: issue.position.component,
        offset: issue.offset,
      }),
    ),
    issueCount: count,
  };
  while (error.issues.length > 0 && bytesOf(error) > MOST_ERROR_BYTES) error.issues.pop();
  return error;
}

export function createPipeline(dependencies: PipelineDependencies) {
  const { store, translator, flows } = dependencies;
  // The signal of the job in hand, which its steps pass to what can take long.
  const stopping = new AsyncLocalStorage<{ signal?: AbortSignal | undefined }>();
  // Each job's files are stored again before it commits if retention removed them meanwhile.
  const guard = guardArchive(jobArchive(dependencies.archive, () => stopping.getStore()?.signal));
  const archive = guard.archive;
  const component = dependencies.component ?? "worker";
  const room = dependencies.room ?? createRoom();
  const calling = places(dependencies.mappingsAtOnce ?? MAPPINGS_AT_ONCE);

  const chainSteps = dependencies.chainSteps ?? true;
  const mappingSliceMs = dependencies.mappingSliceMs ?? MAPPING_SLICE_MS;

  /** A job about the message of another, which leads to it. */
  const jobAfter = (
    from: Job,
    type: string,
    payload: Record<string, unknown>,
    version = 1,
  ): Job => ({
    type,
    version,
    messageId: messageIdOf(from),
    environment: from.environment,
    ...(from.correlationId === undefined ? {} : { correlationId: from.correlationId }),
    ...(from.traceparent === undefined ? {} : { traceparent: from.traceparent }),
    enqueuedAt: new Date().toISOString(),
    payload,
  });

  /**
   * Waits for room for the file of a message, before the file or what came of it is read. False
   * when other files have it for longer than a job waits: the job is then sent again, for later. A
   * job sent again has all its attempts before it, so one that was tried already fails instead: a
   * file that ends the process each time must be given up in the end.
   */
  const hasRoomFor = async (
    client: SqlClient,
    job: Job,
    attempt: number,
    message: StoredMessage,
  ): Promise<boolean> => {
    if (await room.take((await archive.size?.(message.fileSha256)) ?? 0)) return true;
    if (attempt > 1) throw new Error("no room for the file yet: others of its size are in hand");
    const again = jobAfter(job, job.type, job.payload, job.version);
    await sendJob(client, pipelineJobs, MESSAGES_QUEUE, again, {
      delaySeconds: WITHOUT_ROOM_SECONDS,
      group: partnerGroup(message),
    });
    return false;
  };

  /**
   * The next step of a message: run here, in the transaction of the job that leads to it, or sent
   * as a job of its own. Run here, it is inside a savepoint: if it fails, what it did is undone and
   * it is sent as a job of its own after all, with its own retries and dead-letter queue, while
   * the step before keeps what it did (its transitions, the CONTRL it sent). A crash retries the
   * whole job: nothing of it was committed, and each step starts from the state it finds. A message
   * of many `documents` is never run here (see {@link MOST_DOCUMENTS_CHAINED}).
   *
   * The savepoint is released once rolled back to. The savepoints of two steps, one in the other,
   * have the same name, and PostgreSQL goes back to the latest: left there, that of the inner step
   * would be the one the outer goes back to when sending the inner step's job fails too. What the
   * outer step did would then commit, with a job for that same step, which finds it done: the
   * message would stay where it is, with no job to move it on.
   */
  const next = async (
    client: SqlClient,
    from: Job,
    message: StoredMessage,
    type: string,
    payload: Record<string, unknown>,
    documents: number,
  ): Promise<void> => {
    const job = jobAfter(from, type, payload);
    pipelineJobs.check(job);
    const step = chainSteps && documents <= MOST_DOCUMENTS_CHAINED ? steps[type] : undefined;
    if (step !== undefined) {
      await client.query("SAVEPOINT next_step");
      try {
        await step(job, client);
        await client.query("RELEASE SAVEPOINT next_step");
        return;
      } catch {
        await client.query("ROLLBACK TO SAVEPOINT next_step");
        await client.query("RELEASE SAVEPOINT next_step");
        // What took too long has a job of its own from here: what is left of this one is short (the
        // CONTRL of a file), and must commit with it, or the file would be read again each time.
        const job = stopping.getStore();
        if (job !== undefined) job.signal = undefined;
      }
    }
    await sendJob(client, pipelineJobs, MESSAGES_QUEUE, job, { group: partnerGroup(message) });
  };

  async function messageOf(client: SqlClient, job: Job): Promise<StoredMessage> {
    const message = await store.get(client, messageIdOf(job));
    if (message === undefined) throw new PermanentError(`message ${job.messageId} is not known`);
    return message;
  }

  /**
   * The flow of a message as it is stored now, with a replay's mapping versions (#452). A flow
   * that is missing or cannot run fails the message, from the state the step found it in, with
   * `FLOW_NOT_CONFIGURED` and the reason: a person fixes the flow and replays the message.
   * Undefined then; any other error (the database) is thrown, and the job retried.
   */
  async function flowOf(client: SqlClient, message: StoredMessage): Promise<Flow | undefined> {
    let reason: string;
    try {
      const flow =
        message.flowId === ""
          ? undefined
          : await flows.get(message.flowId, {
              client,
              ...(message.mappingVersionIds === undefined
                ? {}
                : { mappingVersionIds: message.mappingVersionIds }),
            });
      if (flow !== undefined) return flow;
      reason =
        message.flowId === ""
          ? "The message has no flow: no flow of its partner handles it."
          : `Flow ${message.flowId} does not exist.`;
    } catch (error) {
      if (!(error instanceof FlowNotConfigured)) throw error;
      reason = error.message;
    }
    await moved(client, message.id, message.state, "failed", {
      component,
      error: { code: "FLOW_NOT_CONFIGURED", message: reason.slice(0, 2000) },
    });
    return undefined;
  }

  /** Moves a message and fails the job if another attempt moved it first. */
  async function moved(
    client: SqlClient,
    id: string,
    from: State,
    to: State,
    details: Parameters<typeof move>[2],
  ) {
    const transition = move(from as never, to as never, details);
    if (!(await store.record(client, id, transition))) {
      // Another attempt moved it: a retry would find the same, so the job is given up at once (its
      // dead letter leaves the message as the other attempt left it, #439).
      throw new PermanentError(`message ${id} is no longer ${from}: another attempt moved it`);
    }
  }

  /** Outbound: the ERP file read into documents, each archived for the mappings. */
  async function parseErpFile(
    job: Job,
    client: SqlClient,
    message: StoredMessage,
    flow: OutboundFlow,
  ): Promise<void> {
    const bytes = await archive.get(message.fileSha256);
    // A format of one file reads it whatever the name it was received under (a connector names
    // files as the remote side does); a format of several tells them apart by name. XML and JSON
    // formats name no file: the name received is the one an error gives.
    const { format } = flow;
    const files = "files" in format ? format.files : [];
    const name =
      files.length === 1
        ? (files[0]?.name as string)
        : (message.fileName ?? files[0]?.name ?? "file");
    let read: unknown[];
    try {
      read = readFiles(format, { [name]: bytes }, { maxDocuments: mostMessages });
    } catch (error) {
      // Read no further than the first document too many: an object of each is what takes memory.
      if (error instanceof TooLargeError && error.limit === "maxDocuments") {
        await moved(client, message.id, "received", "parsed", { component });
        await moved(client, message.id, "parsed", "failed", {
          component,
          error: {
            code: "TOO_MANY_DOCUMENTS",
            message: `The ERP file holds more than ${mostMessages} documents, the most the worker processes in one file: it is not processed. Write them in several files.`,
          },
        });
        return;
      }
      if (!(error instanceof FormatError)) throw error;
      await moved(client, message.id, "received", "failed", {
        component,
        error: {
          code: "ERP_FILE_INVALID",
          message: `The ERP file cannot be read: ${error.message}`.slice(0, 2000),
        },
      });
      return;
    }
    await moved(client, message.id, "received", "parsed", { component });
    if (read.length === 0) {
      await moved(client, message.id, "parsed", "failed", {
        component,
        error: { code: "ERP_FILE_EMPTY", message: "The ERP file holds no document." },
      });
      return;
    }
    const { documents, error } = documentsOfErpFile(flow, read);
    const records = await inParallel(documents, WRITES_AT_ONCE, async (document) => {
      const canonical = json(document);
      return { sha256: await archive.put(canonical), size: canonical.length };
    });
    // Recorded whatever the check says: the console shows the document at fault.
    await store.setDocuments(client, message.id, "canonical", records);
    if (error !== undefined) {
      await moved(client, message.id, "parsed", "failed", { component, error });
      return;
    }
    await moved(client, message.id, "parsed", "validated", { component });
    const archived = records.map((record) => record.sha256);
    await next(client, job, message, "message.map", { documents: archived }, archived.length);
  }

  const mostMessages = dependencies.mostMessagesPerFile ?? MOST_MESSAGES_PER_FILE;

  /** Fails a file of more than {@link MOST_MESSAGES_PER_FILE} parts, read no further. */
  async function tooManyMessages(client: SqlClient, message: StoredMessage): Promise<void> {
    await moved(client, message.id, "received", "failed", {
      component,
      error: {
        code: "TOO_MANY_MESSAGES",
        message: `The file holds more than ${mostMessages} interchanges, groups and messages together, the most the worker processes in one file: it is not processed, and gets no acknowledgement. Ask the partner to send them in several files.`,
      },
    });
  }

  /** The message with the flow that reads its file: see {@link MessageStore.route}. */
  async function routed(
    client: SqlClient,
    message: StoredMessage,
    first: MessageRead | null,
  ): Promise<StoredMessage> {
    // A replay keeps its flow, and is not locked before its original (see answeredBefore). An ERP
    // file holds no UNH, and one whose codes are longer than any a flow has is for none.
    if (message.replayOf !== undefined || first === null || !Object.values(first).every(couldBe)) {
      return message;
    }
    return { ...message, flowId: await store.route(client, message.id, first) };
  }

  async function parse(job: Job, client: SqlClient, attempt = 1): Promise<void> {
    const message = await messageOf(client, job);
    if (message.state !== "received") return; // done already
    if (!(await hasRoomFor(client, job, attempt, message))) return;
    const bytes = await archive.get(message.fileSha256);
    // A CONTRL from the partner arrives like any file of its endpoint: the intake cannot tell it
    // apart, the worker can, from UNH. An ERP file is never one. It needs no flow.
    // A file that holds other messages too is not one (#651): it goes the way of those, and fails.
    const start = survey(bytes, mostMessages);
    if (start.contrl !== null && start.business === null) {
      if (start.tooMany) return tooManyMessages(client, message);
      return receiveContrl(job, client, start);
    }
    const flow = await flowOf(client, await routed(client, message, start.firstMessage));
    if (flow === undefined) return;
    if (flow.direction === "outbound") return parseErpFile(job, client, message, flow);
    const answered = await answeredBefore(client, message, flow);
    // A file whose interchanges are not from the partner of its endpoint gets no CONTRL: the
    // acknowledgement would answer for a sender the file did not come from.
    const checked = await checkEdifact(job, client, message, flow, bytes, start);
    if (checked === "refused" || answered) return;
    // Whatever the check found, the partner gets the CONTRL its interchange asks for, in the same
    // transaction: it exists if and only if the step committed. A file is processed whole or not
    // at all, so a file that failed is rejected whole, its good messages too (#540): an accepted
    // message must reach the ERP. Interchanges received already are rejected as duplicates (#556).
    const repeated = typeof checked === "object" ? checked.repeated : undefined;
    await answer(job, client, message, flow, bytes, checked !== "validated", repeated);
  }

  /**
   * Why the interchanges of an inbound file are not the partner's: an interchange comes from the
   * partner of the endpoint it came through, so its sender (UNB, identification and qualifier)
   * must be one of that partner's identifiers in the environment. Null when they all are. The
   * reason quotes no value of the file (ADR 14): the operator has the file and the partner.
   */
  async function notFromPartner(
    client: SqlClient,
    message: StoredMessage,
    interchanges: Iterable<{ readonly index: number; readonly sender: readonly string[] | null }>,
  ): Promise<{
    code: "SENDER_NOT_PARTNER" | "SENDER_AMBIGUOUS" | "TOO_MANY_SENDERS";
    message: string;
  } | null> {
    const notPartner = (message: string) => ({ code: "SENDER_NOT_PARTNER" as const, message });
    if (message.partner === undefined) {
      return notPartner(
        "The file came from no partner, so the sender of its interchanges cannot be checked: it is not processed.",
      );
    }
    const identifiers = await store.partnerIdentifiers(client, message.partner);
    if (identifiers.length === 0) {
      return notPartner(
        "The partner the file came from has no identifiers, so the sender of its interchanges cannot be checked: it is not processed. Add to the partner the identifier its interchanges give as sender (UNB).",
      );
    }
    const senders = new DistinctSenders();
    let stranger: number | undefined;
    for (const interchange of interchanges) {
      if (interchange.sender === null) continue;
      const [value = "", qualifier = ""] = interchange.sender;
      if (!isOneOf({ value, qualifier }, identifiers)) {
        stranger = interchange.index;
        break;
      }
      if (!senders.add({ value, qualifier }, interchange.index)) {
        return { code: "TOO_MANY_SENDERS", message: TOO_MANY_SENDERS };
      }
    }
    // One partner only may own a sender: an identifier recorded without a qualifier takes any,
    // so that, with identifiers recorded before the api refused it (#485), two partners could
    // each pass for the other. Neither is named: the operator has both. Asked once, of the senders
    // before the first stranger: the file is refused for the first at fault.
    const ambiguous = await senders.ambiguous(store, client, message.environment);
    if (ambiguous !== undefined) {
      return {
        code: "SENDER_AMBIGUOUS",
        message: `The sender of interchange ${ambiguous + 1} of the file (UNB) is one that more than one partner of the environment could own: the file is not processed, and gets no acknowledgement. Give each partner identifiers of its own, each with its qualifier where two partners share a value.`,
      };
    }
    if (stranger === undefined) return null;
    return notPartner(
      `The sender of interchange ${stranger + 1} of the file (UNB) is not one of the identifiers of the partner it came from: the file is not processed, and gets no acknowledgement.`,
    );
  }

  /**
   * Whether the partner had its CONTRL from another message of the same file, for a replay. It had
   * none when the original was refused unanswered, and its replays were too, or were duplicates,
   * which a replay does not say ({@link answer}). When there is none left to tell (the original was
   * removed meanwhile), it is taken to have had it: nothing is sent twice.
   *
   * Asked before the message is moved: it locks the first message of the file, then the move locks
   * this one, in the order in which retention removes an original and changes its replays.
   */
  async function answeredBefore(
    client: SqlClient,
    message: StoredMessage,
    flow: InboundFlow,
  ): Promise<boolean> {
    if (message.replayOf === undefined) return false;
    // Whether the flow answers or not: a replay claims what no message of its file did, and two of
    // them read at the same moment wait for each other here, before either is moved.
    const earlier = await store.earlierReadings(client, message.id);
    if (flow.acknowledgements === undefined) return false;
    return !(
      earlier.length > 0 &&
      // The first is the original: a message is replayed once it has left `received`.
      earlier.every(
        ({ to, errorCode }, i) =>
          (i > 0 && to === "duplicate") || (errorCode !== undefined && UNANSWERED.has(errorCode)),
      )
    );
  }

  /**
   * The CONTRL of each interchange of the file that asks for one (UNB 0031), written from the
   * validation with the registries of the flow, numbered, archived and sent to the flow's
   * acknowledgement endpoint. A flow without one sends none. `rejected`: the file failed, and
   * every interchange of it is rejected, with the messages at fault.
   *
   * An interchange is answered once (#606): a replay reads the file again for the ERP, and the
   * partner, which sent it once, had its CONTRL ({@link answeredBefore}). Nor does a replay answer
   * an interchange that another message of the partner holds: that message answered it, and a CONTRL
   * that rejects the same reference as a duplicate would seem to take the first back.
   */
  async function answer(
    job: Job,
    client: SqlClient,
    message: StoredMessage,
    flow: InboundFlow,
    bytes: Uint8Array,
    rejected: boolean,
    repeated?: ReadonlySet<number>,
  ) {
    if (flow.acknowledgements === undefined) return;
    const validation = rulesOf(flow);
    // A message of another type than the flow reads is refused with 17, no agreement.
    const { type, version, release, agency } = flow.message;
    const refusedMessage = ({ identifier: id }: { identifier: readonly string[] }) =>
      id[0] === type && id[1] === version && id[2] === release && id[3] === agency ? null : "17";
    // An interchange received already is refused with 26, duplicate detected.
    const refusedInterchange = (interchange: InterchangeSummary) =>
      repeated?.has(interchange.index + 1) === true ? "26" : null;
    const unanswered = (interchange: InterchangeSummary) =>
      isAcknowledgement(interchange) ||
      (message.replayOf !== undefined && repeated?.has(interchange.index + 1) === true);
    // First without numbers: only the interchanges that will be answered take one.
    const answers = (given: Pick<Acknowledged, "summary" | "contrl">) =>
      given.contrl !== null && !unanswered(given.summary);
    const asked = acknowledge(bytes, {
      reference: "PROVISIONAL",
      validate: validation,
      rejected,
      refusedMessage,
      refusedInterchange,
    }).interchanges.filter(answers);
    if (asked.length === 0) return;
    if (dependencies.references === undefined)
      throw new PermanentError("the worker has no numbering of interchanges");
    const references: string[] = [];
    for (let i = 0; i < asked.length; i++) {
      references.push(await dependencies.references.allocate(client, flow, message.environment));
    }
    let given = 0;
    const answered = acknowledge(bytes, {
      reference: (interchange) =>
        unanswered(interchange) ? "PROVISIONAL" : (references[given++] as string),
      validate: validation,
      now: dependencies.now?.() ?? new Date(),
      test: isTest(message),
      rejected,
      refusedMessage,
      refusedInterchange,
    });
    const sent: AcknowledgementSent[] = [];
    for (const { summary, contrl, outcome } of answered.interchanges) {
      if (contrl === null || !answers({ summary, contrl })) continue;
      const reference = references[sent.length] as string;
      const output = {
        name: partnerFileName(reference, "contrl", message, flow.acknowledgements.fileNames),
        sha256: await archive.put(contrl),
        size: contrl.length,
      };
      await deliver(client, job, flow.acknowledgements.endpoint, output, "application/EDIFACT");
      sent.push({
        ...output,
        position: summary.index + 1,
        interchange: summary.reference ?? "",
        outcome,
        reference,
      });
    }
    // With their delivery jobs: what became of each is known, and retention removes the files.
    await store.recordAcknowledgementsSent(client, message.id, sent);
  }

  /**
   * Claims the interchanges of a valid inbound file before it is processed (#556): the same
   * interchange (sender, recipient and control reference of its UNB, in the environment) is
   * processed once, whatever file it comes in. A file whose interchanges were all received already
   * is a duplicate of the first original; one that repeats some of them, or one of its own, fails
   * whole and claims none, so that its new interchanges can come again in a file of their own.
   * Their CONTRL rejects the interchanges received already with 26 (duplicate detected), so that
   * the partner knows, and the others with the file.
   *
   * A file that fails its checks claims nothing (an error, a message of another type than the
   * flow reads, a party it does not expect), so that the partner can send the same interchange
   * again, corrected. Only a valid file is claimed, and the validation has read each of its
   * messages with the parser that reads the documents after, so that reading cannot fail there.
   * One that fails later (a mapping, the ERP format) keeps its claim, as its CONTRL accepted it:
   * once the flow is fixed, the message is replayed, and a copy from the partner is a duplicate.
   *
   * @returns the positions (from 1) of the interchanges received already when the file is not
   *   processed, null when it goes on
   */
  async function repeatsAnInterchange(
    client: SqlClient,
    message: StoredMessage,
    flow: InboundFlow,
    interchanges: readonly InterchangeSummary[],
  ): Promise<ReadonlySet<number> | null> {
    const { type, version, release, agency } = flow.message;
    const read = interchanges.every((interchange) =>
      interchange.messages.every(
        ({ identifier: id }) =>
          id[0] === type && id[1] === version && id[2] === release && id[3] === agency,
      ),
    );
    // A partner's rules can let two kinds through that are not claimed (#921). One without a message
    // holds nothing to process: claimed, it would make a duplicate of the order that comes next under
    // its reference. One without a reference cannot be told from the next one.
    const holding = interchanges.filter(
      ({ messages, reference }) => messages.length > 0 && Boolean(reference),
    );
    if (!read || holding.length === 0) return null;
    const keys = holding.map((interchange) => ({
      sender: claimKey(interchange.sender?.[0] ?? "", 35),
      senderQualifier: claimKey(interchange.sender?.[1] ?? "", QUALIFIER),
      // Those rules can also let one go without a recipient: it is the partner's all the same.
      recipient: claimKey(interchange.recipient?.[0] || NO_RECIPIENT, 35),
      recipientQualifier: claimKey(interchange.recipient?.[1] ?? "", QUALIFIER),
      reference: claimKey(interchange.reference ?? "", 14),
    }));
    // The sender is this partner's alone: one without a sender was refused before, and one that another partner could own too, through an
    // identifier recorded without a qualifier, was refused before (SENDER_AMBIGUOUS). So its
    // references are claimed whatever the qualifier of the identifier that let it in (#847).
    const repeated = (await store.claimInterchanges(client, message.id, keys)).map((repeat) => ({
      ...repeat,
      position: (holding[repeat.position - 1]?.index ?? 0) + 1,
    }));
    const [first] = repeated;
    if (first === undefined) return null;
    const positions = new Set(repeated.map((repeat) => repeat.position));
    // One without a reference is not known to be a repeat: its order is not one either.
    const duplicate =
      interchanges.every((i) => i.messages.length === 0 || positions.has(i.index + 1)) &&
      repeated.every((repeat) => repeat.originalMessageId !== message.id);
    if (duplicate) {
      await moved(client, message.id, "received", "duplicate", {
        component,
        duplicateOf: first.originalMessageId,
      });
      return positions;
    }
    const where = repeated
      .map((repeat) =>
        repeat.originalMessageId === message.id
          ? `interchange ${repeat.position} is repeated in the file`
          : `interchange ${repeat.position} was received already, in message ${repeat.originalMessageId}`,
      )
      .join("; ");
    await moved(client, message.id, "received", "failed", {
      component,
      error: {
        code: "INTERCHANGE_RECEIVED_ALREADY",
        message:
          `Some interchanges of the file were received already (${where}): a file is processed whole, so it is not processed, and its acknowledgement rejects them all, those received already as duplicates. Ask the partner to send its new interchanges again, in a file of their own.`.slice(
            0,
            2000,
          ),
      },
    });
    return positions;
  }

  async function checkEdifact(
    job: Job,
    client: SqlClient,
    message: StoredMessage,
    flow: InboundFlow,
    bytes: Uint8Array,
    start: Survey,
  ): Promise<"refused" | "failed" | "validated" | { readonly repeated: ReadonlySet<number> }> {
    // A file of too many messages is not validated, which keeps a record of each: the senders read
    // before the count was passed are checked, then it fails, without an acknowledgement.
    if (start.tooMany) {
      const refusal = await notFromPartner(client, message, start.senders);
      if (refusal === null) {
        await tooManyMessages(client, message);
      } else {
        await moved(client, message.id, "received", "failed", { component, error: refusal });
      }
      return "refused";
    }
    // The summary of each interchange gives its sender (UNB).
    const report = validate(bytes, { ...rulesOf(flow), summary: true });
    // Before anything else reads the file, even a file that cannot be read whole: that it comes
    // from the partner of its endpoint. Every interchange whose UNB names a sender is checked, so
    // that a damaged file from another sender gets no acknowledgement either.
    const refusal = await notFromPartner(client, message, report.interchanges);
    if (refusal !== null) {
      await moved(client, message.id, "received", "failed", { component, error: refusal });
      return "refused";
    }
    const asked = report.interchanges.filter((interchange) => interchange.acknowledgementRequest);
    if (flow.acknowledgements !== undefined && asked.length > MOST_ACKNOWLEDGEMENTS_PER_FILE) {
      await moved(client, message.id, "received", "failed", {
        component,
        error: {
          code: "TOO_MANY_INTERCHANGES",
          message: `${asked.length} interchanges of the file ask for an acknowledgement, and the worker writes at most ${MOST_ACKNOWLEDGEMENTS_PER_FILE} for one file: it is not processed, and gets none. Ask the partner to send its interchanges in several files.`,
        },
      });
      return "refused";
    }
    const errors = report.issues.filter((issue) => issue.severity === "error");
    const unreadable = errors.filter(
      (issue) => issue.layer === "tokenizer" || issue.layer === "envelope",
    );
    if (unreadable.length > 0) {
      await moved(client, message.id, "received", "failed", {
        component,
        error: validationError(unreadable, unreadable.length),
      });
      return "failed";
    }
    // The rules of a partner can let an interchange go without what the envelope must have, but not
    // without a sender: nothing would say that it is the partner's (#921).
    const anonymous = report.interchanges.find((interchange) => interchange.sender === null);
    if (report.valid && anonymous !== undefined) {
      await moved(client, message.id, "received", "failed", {
        component,
        error: {
          code: "SENDER_NOT_PARTNER",
          message: `Interchange ${anonymous.index + 1} of the file names no sender (UNB), so nothing says that it comes from the partner: the file is not processed, and gets no acknowledgement.`,
        },
      });
      return "refused";
    }
    // A test is not an order: in production it goes no further, unless the flow takes them (#848).
    const test = report.interchanges.find((interchange) => interchange.testIndicator);
    if (test !== undefined && !isTest(message) && flow.acceptTests !== true) {
      await moved(client, message.id, "received", "parsed", { component });
      await moved(client, message.id, "parsed", "failed", {
        component,
        error: {
          code: "TEST_IN_PRODUCTION",
          message: `Interchange ${test.index + 1} of the file is marked as a test (UNB 0035), and this is production: the file is not processed. Ask the partner to send its tests to the test environment. If it leaves the indicator on by mistake, ask it to send the file again without it, or set acceptTests in the settings of the flow and replay the message. Not both: a new copy under another control reference is a second order.`,
        },
      });
      return "failed";
    }
    const mixture = mixed(start);
    if (mixture !== undefined) {
      await moved(client, message.id, "received", "parsed", { component });
      await moved(client, message.id, "parsed", "failed", { component, error: mixture });
      return "failed";
    }
    const expected = `${flow.message.type} ${flow.message.version}.${flow.message.release} (${flow.message.agency})`;
    // The parties the flow expects, checked before the claim: a file refused for them claims
    // nothing, as any file that fails its checks, so that the partner can send it again, corrected.
    const partyProblems =
      report.valid && flow.parties !== undefined
        ? checkParties(parseMessages(bytes), flow.parties)
        : [];
    // Before the claim too: a file that is not read whole is not received (#711), and its partner
    // sends the same interchange again, corrected.
    const notRead = report.valid ? unreadMessage(bytes, flow) : undefined;
    if (report.valid && notRead === undefined && partyProblems.length === 0) {
      const repeated = await repeatsAnInterchange(client, message, flow, report.interchanges);
      if (repeated !== null) return { repeated };
    }
    await moved(client, message.id, "received", "parsed", { component });
    if (!report.valid) {
      await moved(client, message.id, "parsed", "failed", {
        component,
        error: validationError(errors, report.errorCount),
      });
      return "failed";
    }
    if (notRead !== undefined) {
      await moved(client, message.id, "parsed", "failed", { component, error: notRead });
      return "failed";
    }
    let unexpected: string | undefined;
    /** The trees of the messages, each made when there is room to write it. */
    function* trees(): Generator<{ tree: Uint8Array; about: Omit<DocumentRecord, "sha256"> }> {
      for (const unit of parseMessages(bytes)) {
        const id = [1, 2, 3, 4].map((c) => unit.unh.text(2, c) ?? "");
        if (`${id[0]} ${id[1]}.${id[2]} (${id[3]})` !== expected) {
          const [type = "", version = "", release = "", agency = ""] = id.map(quoted);
          const found = `${type} ${version}.${release} (${agency})`;
          unexpected = `Message ${quoted(unit.unh.text(1) ?? "?")} is ${found}; the flow reads ${expected}.`;
          return;
        }
        const tree = json(readMessage(unit, readingRegistries(flow)));
        const about = {
          size: tree.length,
          ...documentReference(unit.unh.text(1)),
          ...(id[0] ? { messageType: id[0] } : {}),
          ...(id[1] && id[2] ? { messageVersion: `${id[1]}.${id[2]}` } : {}),
        };
        yield { tree, about };
      }
    }
    let records: DocumentRecord[];
    // Message by message, as the validation read it: the memory of a few messages at a time.
    try {
      records = await inParallel(trees(), WRITES_AT_ONCE, async ({ tree, about }) => ({
        sha256: await archive.put(tree),
        ...about,
      }));
    } catch (error) {
      // The validation read the file whole, so this is a limit of the reading, not of the file.
      if (!cannotBeRead(error)) throw error;
      await moved(client, message.id, "parsed", "failed", {
        component,
        error: {
          code: error.code,
          message: `The file cannot be read message by message: ${error.detail}`.slice(0, 2000),
        },
      });
      return "failed";
    }
    if (unexpected !== undefined) {
      await moved(client, message.id, "parsed", "failed", {
        component,
        error: { code: "UNEXPECTED_MESSAGE", message: unexpected },
      });
      return "failed";
    }
    const documents = records.map((record) => record.sha256);
    if (documents.length === 0) {
      // The validation refuses an interchange without messages (EMPTY_INTERCHANGE, #573), unless the
      // partner's rules let it: the map step takes at least one document.
      await moved(client, message.id, "parsed", "failed", {
        component,
        error: { code: "EMPTY_INTERCHANGE", message: "The file holds no message." },
      });
      return "failed";
    }
    // The trees of the messages, which the console shows, a refused message's too.
    await store.setDocuments(client, message.id, "edifact", records);
    // The flow's expected parties, when it lists some for its environment: a message that names
    // another party, or not the one expected, is refused before it is mapped.
    if (partyProblems.length > 0) {
      await moved(client, message.id, "parsed", "failed", {
        component,
        error: partyError(partyProblems),
      });
      // Not processed: its CONTRL rejects it, as for any file that fails here (#540).
      return "failed";
    }
    await moved(client, message.id, "parsed", "validated", { component });
    await next(client, job, message, "message.map", { documents }, documents.length);
    return "validated";
  }

  /** What the mappings of a flow make of a document, one after the other. */
  async function mapDocument(flow: Flow, document: string, signal: AbortSignal): Promise<string> {
    let current = document;
    for (const mapping of flow.mappings) {
      try {
        const input = current;
        current = await calling(() => translator.runMapping(mapping, input, signal), signal);
      } catch (error) {
        if (error instanceof MappingInputUnreadable) {
          // Lost for this worker too: `get` says so. Otherwise they do not share one archive, and no
          // message can be mapped until they do.
          await archive.get(current);
          throw new ArchiveNotShared(
            `the translator cannot read a file that the worker reads (${error.message}): both must use the same archive folder`,
            { cause: error },
          );
        }
        if (!(error instanceof MappingFailed)) throw error;
        throw new DocumentNotMapped(mapping.name, document, error);
      }
    }
    return current;
  }

  /**
   * Maps the documents of a message, a few at a time, for about {@link MAPPING_SLICE_MS}: when some
   * are left, what is done goes with the job that does the rest. The documents of a message
   * are all mapped by the same versions: when those of the flow have changed between two jobs, the
   * new ones map every document again.
   */
  const map = (job: Job, client: SqlClient): Promise<void> =>
    withinTime(
      dependencies.translatingMs ?? TRANSLATING_MS,
      stopping.getStore()?.signal,
      (signal) => mapWithin(signal, job, client),
    );

  async function mapWithin(signal: AbortSignal, job: Job, client: SqlClient): Promise<void> {
    const message = await messageOf(client, job);
    if (message.state !== "validated") return;
    const flow = await flowOf(client, message);
    if (flow === undefined) return;
    // The versions that map it, as the history and the output record them: ids of
    // api.mapping_versions for a stored flow.
    const versions = versionsOf(flow);
    const {
      documents,
      outputs: earlier = [],
      mappedWith: earlierVersions = [],
    } = job.payload as { documents: string[]; outputs?: string[]; mappedWith?: string[] };
    const done = sameList(earlierVersions, versions) ? earlier : [];
    const many = documents.length > MOST_DOCUMENTS_CHAINED;
    const mapOne = async (document: string): Promise<string> => {
      try {
        return await mapDocument(flow, document, signal);
      } catch (error) {
        // Nor is it worth a second call at once when what it needs is down.
        const lasting =
          error instanceof DocumentNotMapped ||
          error instanceof PermanentError ||
          error instanceof UnavailableError;
        if (!many || lasting || signal.aborted) throw error;
        // One call in thousands that fails must not stop the others.
        await sleep(SECOND_CALL_MS);
        return mapDocument(flow, document, signal);
      }
    };
    const notMapped = async (failed: DocumentNotMapped): Promise<void> => {
      const { mapping, document, reason } = failed;
      const field = reason.field === null ? "" : ` in ${reason.field}`;
      // Its place among those of the whole file, whichever job of the message maps it.
      const which = whichDocument(documents.indexOf(document), documents.length);
      await moved(client, message.id, "validated", "failed", {
        component,
        error: {
          code: reason.code,
          message: `The mapping "${mapping}" failed${which}${field}: ${reason.message}`.slice(
            0,
            2000,
          ),
        },
      });
    };
    const share = Math.ceil(documents.length / MAPPING_JOBS);
    const start = performance.now();
    const { results, failure } = await advance(
      documents.slice(done.length),
      MAPPINGS_AT_ONCE,
      mapOne,
      (started) => {
        const spent = performance.now() - start;
        return spent < mappingSliceMs || (started < share && spent < LONGEST_SLICE_MS);
      },
    );
    if (failure !== null) {
      if (failure.error instanceof DocumentNotMapped) return notMapped(failure.error);
      // A failure that may pass is the job's, retried, unless the job has done its share.
      const kept = many && results.length >= share;
      if (failure.error instanceof PermanentError || !kept) throw failure.error;
    }
    const outputs = [...done, ...results];
    if (outputs.length < documents.length) {
      await sendJob(
        client,
        pipelineJobs,
        MESSAGES_QUEUE,
        jobAfter(job, "message.map", { documents, outputs, mappedWith: versions }, 2),
        {
          group: partnerGroup(message),
          ...(failure === null ? {} : { delaySeconds: AFTER_FAILURE_SECONDS }),
        },
      );
      return;
    }
    // What the mappings gave: canonical documents inbound, the EDIFACT messages' trees outbound.
    const recorded = await advance(
      outputs,
      WRITES_AT_ONCE,
      async (output, i): Promise<DocumentRecord> => {
        const size = await sizeOf(archive, output);
        if (size !== undefined) return { sha256: output, size };
        // Retention removed it since the job that made it (the same bytes, of an expired message).
        const sha256 = await mapOne(documents[i] as string);
        const again = await sizeOf(archive, sha256);
        if (again === undefined) throw new Error("the archive does not hold what the mapping gave");
        return { sha256, size: again };
      },
    );
    if (recorded.failure !== null) {
      const { error } = recorded.failure;
      if (error instanceof DocumentNotMapped) return notMapped(error);
      throw error;
    }
    const records = recorded.results;
    await store.setDocuments(
      client,
      message.id,
      flow.direction === "inbound" ? "canonical" : "edifact",
      records,
    );
    await moved(client, message.id, "validated", "mapped", {
      component,
      configuration: {
        flowId: flow.id,
        mappingVersionIds: versions,
        // The engine of this worker's release: the translator that ran the mappings has the same
        // one once every service runs that release (not during a rolling upgrade between two).
        engine: MAPPING_ENGINE,
      },
    });
    const payload = {
      outputs: records.map((record) => record.sha256),
      ...(versions.every((id) => VERSION_ID.test(id)) ? { mappingVersionIds: versions } : {}),
    };
    await next(client, job, message, "message.render", payload, outputs.length);
  }

  /**
   * Sends one archived file to the endpoint of a flow, by the connectors. The contract checks the
   * name (#472); its length in bytes is checked here, as the contract only counts characters.
   */
  const deliver = async (
    client: SqlClient,
    job: Job,
    endpoint: string,
    output: OutputFile,
    contentType?: string,
  ) => {
    // Trying again gives the same name: the message fails, and says which rule the name breaks,
    // never the name, which can hold values of the document (#435). The handler's transaction
    // rolls back, so none of the files of a set is sent.
    const problem = deliveryNameProblem(output.name);
    if (problem !== undefined) throw new PermanentError(problem);
    const delivery: Job = {
      type: "transport.deliver",
      version: 1,
      messageId: messageIdOf(job),
      environment: job.environment,
      ...(job.correlationId === undefined ? {} : { correlationId: job.correlationId }),
      ...(job.traceparent === undefined ? {} : { traceparent: job.traceparent }),
      enqueuedAt: new Date().toISOString(),
      payload: {
        endpoint,
        fileName: output.name,
        archiveSha256: output.sha256,
        ...(contentType === undefined ? {} : { contentType }),
      },
    };
    const group = endpointGroup(job.environment, endpoint);
    return sendJob(client, deliverJobs, DELIVER_QUEUE, delivery, { group });
  };

  /**
   * Outbound: the documents of the partner's mapping as one interchange with the envelope of the
   * flow and the next control reference, checked with the registries before it leaves.
   */
  async function build(
    job: Job,
    client: SqlClient,
    message: StoredMessage,
    flow: OutboundFlow,
  ): Promise<void> {
    if (dependencies.references === undefined)
      throw new PermanentError("the worker has no numbering of interchanges");
    const documents = await packedDocuments(archive.get, job.payload["outputs"] as string[]);
    const fail = (code: string, text: string, issueCount?: number) =>
      moved(client, message.id, "mapped", "failed", {
        component,
        error: {
          code,
          message: text.slice(0, 2000),
          ...(issueCount === undefined ? {} : { issueCount }),
        },
      });
    const at = preparedAt(dependencies.now?.() ?? new Date());
    // Each document is read when its message is written: one at a time is an object in memory.
    const messages = Array.from({ length: documents.length }, (_, i) => ({
      ...flow.message,
      reference: String(i + 1),
      get document() {
        return documents[i] as Record<string, unknown>;
      },
    }));
    const write = (reference: string) =>
      writeInterchange(
        { ...flow.envelope, test: isTest(message), reference, preparedAt: at },
        messages,
        readingRegistries(flow),
      );
    // First with a provisional reference: an interchange that cannot leave spends no number, so
    // the numbers the partner receives have no gap.
    try {
      const provisional = write("PROVISIONAL");
      const report = validate(provisional, rulesOf(flow));
      if (!report.valid) {
        const errors = report.issues.filter((issue) => issue.severity === "error");
        const { code, message: text, issueCount } = validationError(errors, report.errorCount);
        // The offsets are in the file built, not in the one received: only the count is kept.
        return fail(code, `The EDIFACT file built is not valid: ${text}`, issueCount);
      }
      // The parties the messages built name, against the flow's expected ones: an interchange to
      // the wrong party never leaves, and spends no number.
      if (flow.parties !== undefined) {
        const problems = checkParties(parseMessages(provisional), flow.parties, "the file built");
        if (problems.length > 0) {
          // As for validation, the positions are in the file built: only the count is kept.
          const { code, message: text, issueCount } = partyError(problems);
          return fail(code, text, issueCount);
        }
      }
    } catch (error) {
      if (error instanceof DocumentError) {
        return fail(
          "DOCUMENT_NOT_EDIFACT",
          `The mapping gives what cannot be an EDIFACT message: ${error.message}`,
        );
      }
      if (error instanceof SerializeError) {
        return fail("EDIFACT_NOT_WRITTEN", `The EDIFACT file cannot be written: ${error.message}`);
      }
      throw error;
    }
    const reference = await dependencies.references.allocate(client, flow, message.environment);
    const bytes = write(reference);
    const output: OutputFile = {
      name: partnerFileName(reference, "interchange", message, flow.fileNames),
      sha256: await archive.put(bytes),
      size: bytes.length,
    };
    if (!(await store.setOutputs(client, message.id, [output], mappedWith(job)))) return;
    // What the partner's CONTRL will name: the reference, the parties and the messages.
    const sent: SentInterchange = {
      reference,
      sender: flow.envelope.sender.id,
      recipient: flow.envelope.recipient.id,
      ...(flow.envelope.sender.qualifier === undefined
        ? {}
        : { senderQualifier: flow.envelope.sender.qualifier }),
      ...(flow.envelope.recipient.qualifier === undefined
        ? {}
        : { recipientQualifier: flow.envelope.recipient.qualifier }),
      messages: messages.map(({ reference: number }) => number),
    };
    const { acknowledgementRequest = false } = flow.envelope;
    await store.setSent(client, message.id, sent, acknowledgementRequest);
    await deliver(client, job, flow.endpoint, output, "application/EDIFACT");
  }

  /** The canonical documents of a message, read from the archive one at a time. */
  async function* documentsOf(hashes: readonly string[]): AsyncGenerator<unknown, void, void> {
    for (const sha256 of hashes) yield await parsed(archive, sha256);
  }

  /**
   * The files an inbound flow makes of its documents. Electronic invoices are one file each, made
   * one at a time, so that a file of thousands of them never has them all in memory; the other
   * formats write one set of files of all the documents.
   */
  async function* filesOf(
    flow: InboundFlow,
    hashes: readonly string[],
  ): AsyncGenerator<{ readonly name: string; readonly bytes: Uint8Array }, void, void> {
    const { format } = flow;
    if (format.format === "einvoice") {
      yield* writeEInvoices(format, () => documentsOf(hashes), hashes.length);
      return;
    }
    const documents = await packedDocuments(archive.get, hashes);
    switch (format.format) {
      case "csv":
        yield* renderCsv(format, documents);
        break;
      case "fixed-width":
        yield* renderFixedWidth(format, documents);
        break;
      case "json":
        yield { name: flow.outputName, bytes: renderJson(format, documents) };
        break;
      case "xml":
        yield { name: flow.outputName, bytes: renderXml(format, documents) };
        break;
    }
  }

  async function render(job: Job, client: SqlClient, attempt = 1): Promise<void> {
    const message = await messageOf(client, job);
    if (message.state !== "mapped" || message.outputs !== undefined) return;
    const flow = await flowOf(client, message);
    if (flow === undefined) return;
    if (!(await hasRoomFor(client, job, attempt, message))) return;
    if (flow.direction === "outbound") return build(job, client, message, flow);
    // Each file is archived as soon as it is written, and nothing is sent before the last one is.
    const outputs: OutputFile[] = [];
    try {
      for await (const file of filesOf(flow, job.payload["outputs"] as string[])) {
        outputs.push({
          name:
            (flow.fileNames ?? "per-message") === "per-message"
              ? perMessage(file.name, message.id)
              : file.name,
          sha256: await archive.put(file.bytes),
          size: file.bytes.length,
        });
      }
    } catch (error) {
      if (error instanceof EInvoiceError) {
        // What the checks found missing or wrong, by code and place in the canonical invoice: the
        // operator completes the format's data or asks for a corrected message, once.
        const { count } = error;
        await moved(client, message.id, "mapped", "failed", {
          component,
          error: {
            code: "EINVOICE_NOT_WRITTEN",
            message:
              `The electronic invoice is not written and nothing is sent. ${count} ${count === 1 ? "problem" : "problems"}: ${describeProblems(error)}.`.slice(
                0,
                2000,
              ),
            issueCount: count,
          },
        });
        return;
      }
      if (!(error instanceof FormatError)) throw error;
      // The ERP format refuses what the mapping gave. The cause is usually the partner's document
      // (a value the format requires is missing), and sending the job again would fail the same
      // way: the message fails, with the reason, instead of waiting in the dead-letter queue.
      await moved(client, message.id, "mapped", "failed", {
        component,
        error: {
          code: "ERP_FILE_NOT_WRITTEN",
          message: `The ERP file cannot be written: ${error.message}`.slice(0, 2000),
        },
      });
      return;
    }
    if (!(await store.setOutputs(client, message.id, outputs, mappedWith(job)))) return;
    const contentType = flow.format.format === "einvoice" ? "application/xml" : undefined;
    for (const output of outputs) await deliver(client, job, flow.endpoint, output, contentType);
  }

  /**
   * Applies what a partner says of an interchange to the message that sent it. The partner has the
   * interchange, since it answers it: a message whose delivery result is still to come, or that
   * failed because the connectors could not tell it had arrived, is `delivered` first (#607). The
   * result that comes later finds its file marked, and changes nothing.
   *
   * An answer given twice changes nothing either. Undefined, or why the answer cannot be applied:
   * it is the contrary of the one the message has. A person then decides, with the partner: the
   * files of two answers can arrive in another order than they were written.
   */
  async function applyAnswer(
    client: SqlClient,
    sent: StoredMessage,
    acknowledgement: InterchangeAcknowledgement,
  ): Promise<string | undefined> {
    const { outcome } = acknowledgement;
    const refused = outcome === "rejected" || outcome === "partially_rejected";
    if (sent.state === "acknowledged") {
      return refused ? "acknowledged already, and this CONTRL rejects it" : undefined;
    }
    if (sent.state === "failed" && sent.errorCode === CONTRL_REJECTED) {
      return outcome === "accepted" ? "rejected already, and this CONTRL accepts it" : undefined;
    }
    if (sent.state === "mapped" || sent.state === "failed") {
      const { outputs = [] } = (await store.get(client, sent.id)) ?? {};
      for (const output of outputs) await store.markDelivered(client, sent.id, output.sha256);
      await moved(client, sent.id, sent.state, "delivered", { component });
    }
    if (outcome === "accepted") {
      await moved(client, sent.id, "delivered", "acknowledged", { component });
    } else if (refused) {
      await moved(client, sent.id, "delivered", "failed", {
        component,
        error: { code: CONTRL_REJECTED, message: refusal(acknowledgement) },
      });
    }
    return undefined;
  }

  /** Whether the flow of each message takes a CONTRL marked as a test: none does by default. */
  async function takesTests(client: SqlClient, sent: readonly StoredMessage[]): Promise<boolean> {
    for (const flowId of new Set(sent.map((message) => message.flowId))) {
      try {
        if ((await flows.get(flowId, { client }))?.acceptTests !== true) return false;
      } catch (error) {
        // A flow that cannot run any more says nothing of its partner: the CONTRL waits for it.
        if (!(error instanceof FlowNotConfigured)) throw error;
        return false;
      }
    }
    return true;
  }

  /**
   * A CONTRL from a partner: matched with the interchanges sent to that partner (by reference and
   * parties), once its sender is known to be one of the partner's identifiers. An accepted one
   * moves its message to `acknowledged`; a rejected one, wholly or in part, to `failed` with the
   * partner's reasons in plain words; one that only says it was received, no further than
   * `delivered`. The CONTRL itself is `acknowledged` once read, or `failed` when it names nothing
   * that was sent, or says the contrary of an earlier one.
   */
  async function receiveContrl(job: Job, client: SqlClient, read?: Survey): Promise<void> {
    const contrlMessage = await store.get(client, messageIdOf(job));
    if (contrlMessage === undefined)
      throw new PermanentError(`message ${job.messageId} is not known`);
    if (contrlMessage.state !== "received") return;
    const bytes = await archive.get(contrlMessage.fileSha256);
    const start = read ?? survey(bytes, mostMessages);
    if (start.tooMany) return tooManyMessages(client, contrlMessage);
    const mixture = mixed(start);
    if (mixture !== undefined) {
      await moved(client, contrlMessage.id, "received", "failed", { component, error: mixture });
      return;
    }
    // Read whole or not at all, as any file (#651): cut in the middle, it may still name an
    // interchange it accepts, and no longer the message of it that it rejects.
    const report = validate(bytes, { summary: true });
    const damage = report.issues.filter(
      (issue) =>
        issue.severity === "error" && (issue.layer === "tokenizer" || issue.layer === "envelope"),
    );
    if (damage.length > 0) {
      await moved(client, contrlMessage.id, "received", "failed", {
        component,
        error: validationError(damage, damage.length),
      });
      return;
    }
    const reading = readContrl(bytes);
    if (start.contrl === null) {
      await moved(client, contrlMessage.id, "received", "failed", {
        component,
        error: {
          code: "NOT_A_CONTRL",
          message: "The file holds no CONTRL acknowledgement that can be read.",
        },
      });
      return;
    }
    // Applied whole or not at all: what is not understood could be a rejection.
    const unclear = reading.acknowledgements.filter(({ outcome }) => outcome === "unknown");
    if (unclear.length > 0 || !reading.complete) {
      const which = unclear.slice(0, 5).map(({ reference }) => quoted(reference));
      await moved(client, contrlMessage.id, "received", "failed", {
        component,
        error: {
          code: "CONTRL_NOT_UNDERSTOOD",
          message: `The CONTRL cannot be understood: ${
            unclear.length === 0
              ? (reading.stopped?.message ?? "a part of it does not say what it answers")
              : `the action it gives for interchange ${which.join(", ")}${unclear.length > 5 ? "..." : ""}, or for a message of it, is not accepted (7), rejected (4) or received (8)`
          }. Nothing of it is applied. Ask the partner what its answer is.`,
        },
      });
      return;
    }
    await moved(client, contrlMessage.id, "received", "parsed", { component });
    // A CONTRL answers for its own partner: the partner of the message, as the intake gave it
    // (that of the endpoint it came through), whose identifier its sender (UNB) must be. It is
    // matched only with the interchanges sent to that partner.
    const partner = contrlMessage.partner;
    if (partner === undefined) {
      await moved(client, contrlMessage.id, "parsed", "failed", {
        component,
        error: {
          code: "CONTRL_NO_PARTNER",
          message:
            "The CONTRL has no partner (it came through an endpoint of no partner): a CONTRL is matched only with the interchanges sent to its own partner.",
        },
      });
      return;
    }
    const identifiers = await store.partnerIdentifiers(client, partner);
    const senders = contrlSenders(bytes);
    const strangers = senders.filter((sender) => !isOneOf(sender, identifiers));
    if (senders.length === 0 || strangers.length > 0) {
      const named = [...new Set(strangers.map(senderText))].join(", ") || "(missing)";
      await moved(client, contrlMessage.id, "parsed", "failed", {
        component,
        error: {
          code: "CONTRL_SENDER_NOT_PARTNER",
          message:
            `The sender of the CONTRL (UNB ${named}) is not an identifier of its partner: if it is the partner's, add it to the partner's identifiers, then replay the CONTRL.`.slice(
              0,
              2000,
            ),
        },
      });
      return;
    }
    // No more of them than an inbound file, and one partner only may own each (SENDER_AMBIGUOUS).
    const distinct = new DistinctSenders();
    if (!senders.every((sender, i) => distinct.add(sender, i))) {
      await moved(client, contrlMessage.id, "parsed", "failed", {
        component,
        error: { code: "TOO_MANY_SENDERS", message: TOO_MANY_SENDERS },
      });
      return;
    }
    if ((await distinct.ambiguous(store, client, contrlMessage.environment)) !== undefined) {
      await moved(client, contrlMessage.id, "parsed", "failed", {
        component,
        error: {
          code: "CONTRL_SENDER_AMBIGUOUS",
          message:
            "The sender of the CONTRL (UNB) is one that more than one partner of the environment could own: it is not read. Give each partner identifiers of its own, each with its qualifier where two partners share a value, then replay the CONTRL.",
        },
      });
      return;
    }
    // Only the interchanges the CONTRL names (#426): the cost does not grow with the history.
    const awaiting = await store.sentTo(
      client,
      contrlMessage.environment,
      partner,
      // Nothing was sent under a reference with a control character, which no query may take.
      reading.acknowledgements
        .map((acknowledgement) => acknowledgement.reference)
        .filter((reference) => !/\p{Cc}/u.test(reference)),
    );
    const bySent = new Map(awaiting.map((message) => [message.sent as SentInterchange, message]));
    const { correlations } = correlate(reading.acknowledgements, [...bySent.keys()]);
    const test = report.interchanges.find((interchange) => interchange.testIndicator);
    if (test !== undefined && !isTest(contrlMessage)) {
      const answered = correlations.flatMap(({ sent }) =>
        sent === null ? [] : [bySent.get(sent) as StoredMessage],
      );
      // Of one that answers nothing known, the match says so, below.
      if (answered.length > 0 && !(await takesTests(client, answered))) {
        await moved(client, contrlMessage.id, "parsed", "failed", {
          component,
          error: {
            code: "TEST_IN_PRODUCTION",
            message: `Interchange ${test.index + 1} of the file is marked as a test (UNB 0035), and this is production, which sends none: the CONTRL is not applied. It most likely answers an interchange of the test environment, which can have the number of one of production: ask the partner to send the CONTRLs of its tests there. If it leaves the indicator on by mistake, set acceptTests in the settings of the flow that sends to it, which must be enabled and able to run, and replay the CONTRL.`,
          },
        });
        return;
      }
    }
    // A receipt may stand beside the answer of the same interchange, before or after it, and says
    // nothing more: one of them is applied to a message, and the answer if there is one.
    const applied = new Map<SentInterchange | null, Correlation>();
    for (const correlation of correlations) {
      const { sent, acknowledgement } = correlation;
      if (sent !== null && (acknowledgement.outcome !== "received" || !applied.has(sent))) {
        applied.set(sent, correlation);
      }
    }
    const problems: string[] = [];
    const answers: AcknowledgementReceived[] = [];
    for (const correlation of correlations) {
      const { acknowledgement } = correlation;
      if (correlation.sent !== null && applied.get(correlation.sent) !== correlation) continue;
      if (correlation.sent === null) {
        const why = correlation.problems.map((problem) => UNMATCHED[problem]).join(", ");
        problems.push(`interchange ${acknowledgement.reference}: ${why}`);
        continue;
      }
      const sent = bySent.get(correlation.sent) as StoredMessage;
      const problem = await applyAnswer(client, sent, acknowledgement);
      if (problem !== undefined) {
        problems.push(`interchange ${acknowledgement.reference}: ${problem}`);
      }
      const { outcome } = acknowledgement;
      // One that is not understood failed the whole CONTRL, above.
      if (outcome !== "unknown") {
        answers.push({ messageId: sent.id, outcome, applied: problem === undefined });
      }
    }
    if (answers.length > 0) {
      await store.recordAcknowledgementsReceived(client, contrlMessage.id, answers);
    }
    if (problems.length > 0) {
      await moved(client, contrlMessage.id, "parsed", "failed", {
        component,
        error: {
          code: "CONTRL_NOT_MATCHED",
          message:
            `The CONTRL answers what was not sent, or was answered already: ${problems.join("; ")}.`.slice(
              0,
              2000,
            ),
        },
      });
      return;
    }
    // Read and matched: the CONTRL has nothing to map or deliver, it is done with (ADR 12).
    await moved(client, contrlMessage.id, "parsed", "validated", { component });
    await moved(client, contrlMessage.id, "validated", "acknowledged", { component });
  }

  /** The steps, by type of job; `attempt`: of the job, 1 for a step run with the one before it. */
  const steps: Record<string, (job: Job, client: SqlClient, attempt?: number) => Promise<void>> = {
    // Not with the attempt, in the place of the file as `parse` read it.
    "contrl.receive": (job, client) => receiveContrl(job, client),
    "message.parse": parse,
    "message.map": map,
    "message.render": render,
  };

  /** The handler of the messages queue, for `consume` of @libredi/queue. */
  return async (job: Job, client: SqlClient, delivery: Delivery): Promise<void> => {
    const step = steps[job.type];
    if (step === undefined) throw new PermanentError(`the worker has no step for ${job.type}`);
    const running: { signal?: AbortSignal | undefined } = { signal: delivery.signal };
    try {
      await stopping.run(running, () =>
        room.run(() => guard.run(() => step(job, client, delivery.attempt))),
      );
    } catch (error) {
      throw afterTries(error, delivery.attempt);
    } finally {
      // A connection to the translator keeps the context of the job that opened it for as long as it
      // lives. With the signal in it, the error the signal may hold, and the connection that the
      // frames of that error hold, each connection that breaks kept the ones before it in memory.
      running.signal = undefined;
    }
  };
}

/**
 * The handler of the worker_events queue: what the connectors say of a delivery (#311). The
 * connectors never change the state of a message (ADR 10): the worker does, here.
 *
 * - delivered: the file is marked; once every file of the message is, `mapped` → `delivered`.
 *   A message already `failed` whose delivery was resent by hand from the dead-letter queue moves
 *   `failed` → `delivered` the same way (ADR 12; the database writes it in the audit log);
 * - failed: `mapped` → `failed` with the connectors' error;
 * - a result for the CONTRL sent back is kept with the record of that CONTRL, and changes no state;
 * - a result for a file the message does not have, or for a message already past `mapped`, changes
 *   no state; a result given twice is applied once.
 */
/** What became of the delivery of an alert (#315): to log it, or to try the alert again. */
export type AlertResult = (
  deliveryId: string,
  outcome: "delivered" | "failed",
  error: { code: string; message: string } | undefined,
  /** The connection of the job's transaction, to record it. */
  client: SqlClient,
) => Promise<void> | void;

export function createEventHandler(
  dependencies: Pick<PipelineDependencies, "store" | "component"> & {
    /** Told of the results of alert deliveries, which change no message. */
    readonly alertResult?: AlertResult;
  },
) {
  const { store } = dependencies;
  const component = dependencies.component ?? "worker";
  return async (job: Job, client: SqlClient, _delivery: Delivery): Promise<void> => {
    if (job.type !== "transport.result")
      throw new PermanentError(`the worker has no handler for ${job.type}`);
    const messageId = messageIdOf(job);
    if (isAlertDelivery(messageId)) {
      const result = job.payload as {
        outcome: "delivered" | "failed";
        error?: { code: string; message: string };
      };
      await dependencies.alertResult?.(messageId, result.outcome, result.error, client);
      return;
    }
    const message = await store.get(client, messageId);
    if (message === undefined) throw new PermanentError(`message ${job.messageId} is not known`);
    const result = job.payload as {
      archiveSha256: string;
      outcome: "delivered" | "failed";
      at: string;
      error?: { code: string; message: string };
      receipt?: DeliveryReceipt;
    };
    const at = new Date(result.at);
    const error = result.error ?? {
      code: "DELIVERY_FAILED",
      message: "The connectors could not deliver the file.",
    };
    if (!message.outputs?.some((file) => file.sha256 === result.archiveSha256)) {
      // The CONTRL sent back: the message goes on without it, and its record says what became of it.
      await store.acknowledgementResult(client, message.id, {
        sha256: result.archiveSha256,
        at,
        ...(result.outcome === "failed" ? { error } : {}),
      });
      return;
    }
    if (result.outcome === "failed") {
      if (message.state !== "mapped") return;
      await store.record(client, message.id, move("mapped", "failed", { component, at, error }));
      return;
    }
    const marked = await store.markDelivered(client, message.id, result.archiveSha256);
    // In the transaction of the mark: a message never says delivered without the proof it has.
    if (result.receipt !== undefined && marked !== "unknown") {
      await store.recordReceipt(client, message.id, result.archiveSha256, result.receipt);
    }
    if (marked === "all" && message.state === "mapped") {
      await store.record(client, message.id, move("mapped", "delivered", { component, at }));
    } else if (marked === "all" && message.state === "failed") {
      await store.record(client, message.id, move("failed", "delivered", { component, at }));
    }
  };
}
