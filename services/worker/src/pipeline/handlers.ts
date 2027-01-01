import {
  acknowledge,
  buildInterchange,
  type CorrelationProblem,
  checkParties,
  correlate,
  DocumentError,
  type InterchangeAcknowledgement,
  type InterchangeSummary,
  ParseError,
  parseMessages,
  partyError,
  readContrl,
  readMessage,
  type SentInterchange,
  SerializeError,
  serializeData,
  TokenizeError,
  type ValidationIssue,
  validate,
} from "@libredi/edifact";
import {
  FormatError,
  readCsv,
  readFixedWidth,
  renderCsv,
  renderFixedWidth,
  renderJson,
  renderXml,
} from "@libredi/erp-formats";
import { type ErrorIssue, move, type State } from "@libredi/lifecycle";
import { MAPPING_ENGINE } from "@libredi/mapping";
import { type Delivery, type Job, PermanentError, type SqlClient, sendJob } from "@libredi/queue";
import { printable, refusal } from "./acknowledgements.ts";
import { isAlertDelivery } from "./alerts.ts";
import { guardArchive } from "./archive-guard.ts";
import {
  DELIVER_QUEUE,
  deliverJobs,
  deliveryNameProblem,
  MESSAGES_QUEUE,
  pipelineJobs,
} from "./jobs.ts";
import {
  type AcknowledgementReceived,
  type AcknowledgementSent,
  type Archive,
  type DocumentRecord,
  type Flow,
  FlowNotConfigured,
  type Flows,
  type InboundFlow,
  MappingFailed,
  type MessageStore,
  type OutboundFlow,
  type OutputFile,
  type PartnerIdentifier,
  type References,
  type StoredMessage,
  type Translator,
} from "./ports.ts";

/** `orders.csv` for message `id`: `orders-<id>.csv`; a name without extension gets `-<id>`. */
export function perMessage(name: string, id: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? `${name}-${id}` : `${name.slice(0, dot)}-${id}${name.slice(dot)}`;
}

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
 * The codes of a file that failed at `received` and whose sender got no CONTRL, though it may have
 * asked for one: refused before it was answered, or not read at all. A replay of it answers, once.
 * After any other outcome the partner has its answer (#606).
 */
const UNANSWERED: ReadonlySet<string> = new Set([
  "FLOW_NOT_CONFIGURED",
  "PROCESSING_STOPPED",
  "SENDER_AMBIGUOUS",
  "SENDER_NOT_PARTNER",
  "TOO_MANY_ACKNOWLEDGEMENTS",
  "TOO_MANY_MESSAGES",
]);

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

/** The most characters of an interchange's reference that the record of its CONTRL keeps. */
const MOST_REFERENCE = 35;

/** A reference of a partner's file, which may be refused for it, as the database can hold it. */
const referenceOf = (written: string): string =>
  Array.from(printable(written)).slice(0, MOST_REFERENCE).join("");

/** A date and time as the envelope settings take it: `2030-10-16T09:00`, in UTC. */
const preparedAt = (date: Date) => date.toISOString().slice(0, 16);

/**
 * What a CONTRL says of an interchange: `unknown` when an action code of it, or of one of its
 * messages, is none Libredi knows (0083). Taken for an acceptance, it could hide a refusal.
 */
const saidOf = ({ outcome, messages }: InterchangeAcknowledgement) =>
  messages.some((message) => message.status === "unknown") ? "unknown" : outcome;

/** Why an answer of a CONTRL matches nothing that was sent, in plain words. */
const UNMATCHED: Readonly<Record<CorrelationProblem, string>> = {
  UNKNOWN_INTERCHANGE:
    "no interchange sent to this partner has this reference (or retention removed it since)",
  PARTIES_DIFFER: "the interchange of this reference was sent between other parties",
  DUPLICATE_ACKNOWLEDGEMENT: "the CONTRL answers it twice",
  // Of a matched interchange: the messages of what was sent are not kept, so these never come.
  UNKNOWN_MESSAGE: "it names a message the interchange did not have",
  MESSAGE_NOT_ACKNOWLEDGED: "it does not name each message of the interchange",
};

/** The code of a message whose interchange the partner rejected, by CONTRL. */
const CONTRL_REJECTED = "CONTRL_REJECTED";

const encoder = new TextEncoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));
const parsed = async (archive: Archive, sha256: string): Promise<unknown> =>
  JSON.parse(new TextDecoder().decode(await archive.get(sha256)));

/** Whether an error is the engine's, for a file that cannot be read (as opposed to a fault of ours). */
const cannotBeRead = (error: unknown): error is TokenizeError | ParseError =>
  error instanceof TokenizeError || error instanceof ParseError;

/**
 * How many interchanges, groups and messages a file holds (its UNB, UNG and UNH), counted as they
 * are read (the memory of one message, or of the segments between two, at a time), up to `most`:
 * past it, the rest is not read. A file that cannot be read to its end counts what came before
 * the damage; its validation says what is wrong.
 */
function countMessages(bytes: Uint8Array, most: number): number {
  let count = 0;
  try {
    for (const item of parseMessages(bytes).items()) {
      if (item.kind === "message") {
        count += 1;
      } else {
        for (const segment of item.segments) {
          if (segment.tag === "UNB" || segment.tag === "UNG") count += 1;
        }
      }
      if (count >= most) break;
    }
  } catch (error) {
    if (!cannotBeRead(error)) throw error;
  }
  return count;
}

/**
 * The sender (UNB) of each interchange of a file that names one, read as it comes, for a file too
 * large to summarise: those without messages too. A file that cannot be read to its end gives the
 * senders before the damage.
 */
function* sendersOf(bytes: Uint8Array): Generator<{ index: number; sender: string[] }> {
  let last = -1;
  try {
    for (const item of parseMessages(bytes).items()) {
      const { index, unb } = item.interchange;
      if (index === last || unb === null) continue;
      last = index;
      yield { index, sender: [unb.text(2, 1) ?? "", unb.text(2, 2) ?? ""] };
    }
  } catch (error) {
    if (!cannotBeRead(error)) throw error;
  }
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

/** A sender as the console shows it: `value:qualifier`, or `(missing)`. */
const senderText = (sender: PartnerIdentifier): string =>
  sender.value === ""
    ? "(missing)"
    : `${sender.value}${sender.qualifier === "" ? "" : `:${sender.qualifier}`}`;

/**
 * Whether a file holds CONTRL messages: its first message is one, read alone. A file whose first
 * message cannot be read is not.
 */
function isContrl(bytes: Uint8Array): boolean {
  try {
    for (const message of parseMessages(bytes)) return message.unh.text(2, 1) === "CONTRL";
    return false;
  } catch (error) {
    if (!cannotBeRead(error)) throw error;
    return false;
  }
}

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
  // Each job's files are stored again before it commits if retention removed them meanwhile.
  const guard = guardArchive(dependencies.archive);
  const archive = guard.archive;
  const component = dependencies.component ?? "worker";

  const chainSteps = dependencies.chainSteps ?? true;

  /**
   * The next step of a message: run here, in the transaction of the job that leads to it, or sent
   * as a job of its own. Run here, it is inside a savepoint: if it fails, what it did is undone and
   * it is sent as a job of its own after all, with its own retries and dead-letter queue, while
   * the step before keeps what it did (its transitions, the CONTRL it sent). A crash retries the
   * whole job: nothing of it was committed, and each step starts from the state it finds.
   */
  const next = async (
    client: SqlClient,
    from: Job,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> => {
    const job: Job = {
      type,
      version: 1,
      messageId: messageIdOf(from),
      environment: from.environment,
      ...(from.correlationId === undefined ? {} : { correlationId: from.correlationId }),
      ...(from.traceparent === undefined ? {} : { traceparent: from.traceparent }),
      enqueuedAt: new Date().toISOString(),
      payload,
    };
    pipelineJobs.check(job);
    const step = chainSteps ? steps[type] : undefined;
    if (step !== undefined) {
      await client.query("SAVEPOINT next_step");
      try {
        await step(job, client);
        await client.query("RELEASE SAVEPOINT next_step");
        return;
      } catch {
        await client.query("ROLLBACK TO SAVEPOINT next_step");
      }
    }
    await sendJob(client, pipelineJobs, MESSAGES_QUEUE, job);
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
    // files as the remote side does); a format of several tells them apart by name.
    const name =
      flow.format.files.length === 1
        ? (flow.format.files[0]?.name as string)
        : (message.fileName ?? flow.format.files[0]?.name ?? "file");
    let documents: unknown[];
    try {
      documents =
        flow.format.format === "csv"
          ? readCsv(flow.format, { [name]: bytes })
          : readFixedWidth(flow.format, { [name]: bytes });
    } catch (error) {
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
    if (documents.length === 0) {
      await moved(client, message.id, "parsed", "failed", {
        component,
        error: { code: "ERP_FILE_EMPTY", message: "The ERP file holds no document." },
      });
      return;
    }
    const archived: string[] = [];
    const records: DocumentRecord[] = [];
    for (const document of documents) {
      const canonical = json(document);
      const sha256 = await archive.put(canonical);
      archived.push(sha256);
      records.push({ sha256, size: canonical.length });
    }
    await store.setDocuments(client, message.id, "canonical", records);
    await moved(client, message.id, "parsed", "validated", { component });
    await next(client, job, "message.map", { documents: archived });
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

  async function parse(job: Job, client: SqlClient): Promise<void> {
    const message = await messageOf(client, job);
    if (message.state !== "received") return; // done already
    const bytes = await archive.get(message.fileSha256);
    // A CONTRL from the partner arrives like any file of its endpoint: the intake cannot tell it
    // apart, the worker can, from UNH. An ERP file is never one. It needs no flow.
    if (isContrl(bytes)) {
      if (countMessages(bytes, mostMessages + 1) > mostMessages) {
        return tooManyMessages(client, message);
      }
      return receiveContrl(job, client);
    }
    const flow = await flowOf(client, message);
    if (flow === undefined) return;
    if (flow.direction === "outbound") return parseErpFile(job, client, message, flow);
    // A file whose interchanges are not from the partner of its endpoint gets no CONTRL: the
    // acknowledgement would answer for a sender the file did not come from.
    const checked = await checkEdifact(job, client, message, flow, bytes);
    if (checked === "refused") return;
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
  ): Promise<{ code: "SENDER_NOT_PARTNER" | "SENDER_AMBIGUOUS"; message: string } | null> {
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
    const counted = new Map<string, number>();
    for (const interchange of interchanges) {
      if (interchange.sender === null) continue;
      const [id, qualifier = ""] = interchange.sender;
      if (
        id === undefined ||
        !identifiers.some(
          (identifier) =>
            identifier.value === id &&
            (identifier.qualifier === "" || identifier.qualifier === qualifier),
        )
      ) {
        return notPartner(
          `The sender of interchange ${interchange.index + 1} of the file (UNB) is not one of the identifiers of the partner it came from: the file is not processed, and gets no acknowledgement.`,
        );
      }
      // One partner only may own a sender: an identifier recorded without a qualifier takes any,
      // so that, with identifiers recorded before the api refused it (#485), two partners could
      // each pass for the other. Neither is named: the operator has both.
      const key = JSON.stringify([id, qualifier]);
      const owners =
        counted.get(key) ??
        (await store.senderPartners(client, message.environment, id, qualifier));
      counted.set(key, owners);
      if (owners > 1) {
        return {
          code: "SENDER_AMBIGUOUS",
          message: `The sender of interchange ${interchange.index + 1} of the file (UNB) is one that more than one partner of the environment could own: the file is not processed, and gets no acknowledgement. Give each partner identifiers of its own, each with its qualifier where two partners share a value.`,
        };
      }
    }
    return null;
  }

  /**
   * The CONTRL of each interchange of the file that asks for one (UNB 0031), written from the
   * validation with the registries of the flow, numbered, archived and sent to the flow's
   * acknowledgement endpoint. A flow without one sends none. `rejected`: the file failed, and
   * every interchange of it is rejected, with the messages at fault.
   *
   * An interchange is answered once (#606): a replay reads the file again for the ERP, and the
   * partner, which sent it once, had its CONTRL. A replay answers only when no message of the file
   * did, such as one refused for its sender before the partner had its identifier.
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
    const validation = { registries: [...flow.registries] };
    // A message of another type than the flow reads is refused with 17, no agreement.
    const { type, version, release, agency } = flow.message;
    const refusedMessage = ({ identifier: id }: { identifier: readonly string[] }) =>
      id[0] === type && id[1] === version && id[2] === release && id[3] === agency ? null : "17";
    // An interchange received already is refused with 26, duplicate detected.
    const refusedInterchange = (interchange: InterchangeSummary) =>
      repeated?.has(interchange.index + 1) === true ? "26" : null;
    // First without numbers: only the interchanges that will be answered take one.
    const asked = acknowledge(bytes, {
      reference: "PROVISIONAL",
      validate: validation,
      rejected,
      refusedMessage,
      refusedInterchange,
    }).interchanges.filter((interchange) => interchange.contrl !== null);
    if (asked.length === 0) return;
    if (message.replayOf !== undefined) {
      const earlier = await store.earlierReadings(client, message.id);
      if (earlier.some(({ errorCode }) => errorCode === undefined || !UNANSWERED.has(errorCode))) {
        return;
      }
    }
    if (dependencies.references === undefined)
      throw new PermanentError("the worker has no numbering of interchanges");
    const references: string[] = [];
    for (let i = 0; i < asked.length; i++) {
      references.push(await dependencies.references.allocate(client, flow, message.environment));
    }
    let given = 0;
    const answered = acknowledge(bytes, {
      reference: () => references[given++] as string,
      validate: validation,
      now: dependencies.now?.() ?? new Date(),
      test: isTest(message),
      rejected,
      refusedMessage,
      refusedInterchange,
    });
    const sent: AcknowledgementSent[] = [];
    for (const { summary, contrl, outcome } of answered.interchanges) {
      if (contrl === null) continue;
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
        interchange: referenceOf(summary.reference ?? ""),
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
    const keys = interchanges.map((interchange) => ({
      sender: interchange.sender?.[0] ?? "",
      senderQualifier: interchange.sender?.[1] ?? "",
      recipient: interchange.recipient?.[0] ?? "",
      recipientQualifier: interchange.recipient?.[1] ?? "",
      reference: interchange.reference ?? "",
    }));
    // A file that validated has a whole UNB, within the lengths of the syntax (an..35, an..14):
    // a key that is not cannot be claimed, and the file goes on unclaimed.
    const claimable = keys.every(
      (key) =>
        key.sender.length >= 1 &&
        key.sender.length <= 35 &&
        key.recipient.length >= 1 &&
        key.recipient.length <= 35 &&
        key.reference.length >= 1 &&
        key.reference.length <= 14,
    );
    if (!read || !claimable) return null;
    // A sender claims the references of its own identifiers only, qualifier included: one that
    // passed the sender check through an identifier recorded without a qualifier (which takes any)
    // would otherwise claim the references of another partner's qualified identifier, and make
    // its orders duplicates. Such an interchange goes on unclaimed.
    const own =
      message.partner === undefined ? [] : await store.partnerIdentifiers(client, message.partner);
    const exact = keys.every((key) =>
      own.some((id) => id.value === key.sender && id.qualifier === key.senderQualifier),
    );
    if (!exact) return null;
    const repeated = await store.claimInterchanges(client, message.id, keys);
    const [first] = repeated;
    if (first === undefined) return null;
    const positions = new Set(repeated.map((repeat) => repeat.position));
    const duplicate =
      repeated.length === interchanges.length &&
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
  ): Promise<"refused" | "failed" | "validated" | { readonly repeated: ReadonlySet<number> }> {
    // A file of too many messages is not validated, which keeps a record of each: its senders are
    // checked message by message, then it fails, without an acknowledgement.
    if (countMessages(bytes, mostMessages + 1) > mostMessages) {
      const refusal = await notFromPartner(client, message, sendersOf(bytes));
      if (refusal === null) {
        await tooManyMessages(client, message);
      } else {
        await moved(client, message.id, "received", "failed", { component, error: refusal });
      }
      return "refused";
    }
    // The summary of each interchange gives its sender (UNB).
    const report = validate(bytes, { registries: [...flow.registries], summary: true });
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
          code: "TOO_MANY_ACKNOWLEDGEMENTS",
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
    const expected = `${flow.message.type} ${flow.message.version}.${flow.message.release} (${flow.message.agency})`;
    // The parties the flow expects, checked before the claim: a file refused for them claims
    // nothing, as any file that fails its checks, so that the partner can send it again, corrected.
    const partyProblems =
      report.valid && flow.parties !== undefined
        ? checkParties(parseMessages(bytes), flow.parties)
        : [];
    if (report.valid && partyProblems.length === 0) {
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
    const documents: string[] = [];
    const records: DocumentRecord[] = [];
    // Message by message, as the validation read it: the memory of one message at a time.
    try {
      for (const unit of parseMessages(bytes)) {
        const id = [1, 2, 3, 4].map((c) => unit.unh.text(2, c) ?? "");
        const found = `${id[0]} ${id[1]}.${id[2]} (${id[3]})`;
        if (found !== expected) {
          await moved(client, message.id, "parsed", "failed", {
            component,
            error: {
              code: "UNEXPECTED_MESSAGE",
              message: `Message ${unit.unh.text(1) ?? "?"} is ${found}; the flow reads ${expected}.`,
            },
          });
          return "failed";
        }
        const tree = json(readMessage(unit, [...flow.registries]));
        const sha256 = await archive.put(tree);
        documents.push(sha256);
        records.push({
          sha256,
          size: tree.length,
          ...(unit.unh.text(1) ? { reference: unit.unh.text(1) as string } : {}),
          ...(id[0] ? { messageType: id[0] } : {}),
          ...(id[1] && id[2] ? { messageVersion: `${id[1]}.${id[2]}` } : {}),
        });
      }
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
    if (documents.length === 0) {
      // The validation refuses an interchange without messages (EMPTY_INTERCHANGE, #573): a guard,
      // as the map step takes at least one document.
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
    await next(client, job, "message.map", { documents });
    return "validated";
  }

  async function map(job: Job, client: SqlClient): Promise<void> {
    const message = await messageOf(client, job);
    if (message.state !== "validated") return;
    const flow = await flowOf(client, message);
    if (flow === undefined) return;
    const outputs: string[] = [];
    for (const document of job.payload["documents"] as string[]) {
      let current = document;
      for (const mapping of flow.mappings) {
        try {
          current = await translator.runMapping(mapping, current);
        } catch (error) {
          if (!(error instanceof MappingFailed)) throw error; // retried
          const field = error.field === null ? "" : ` in ${error.field}`;
          await moved(client, message.id, "validated", "failed", {
            component,
            error: {
              code: error.code,
              message: `The mapping "${mapping.name}" failed${field}: ${error.message}`.slice(
                0,
                2000,
              ),
            },
          });
          return;
        }
      }
      outputs.push(current);
    }
    // What the mappings gave: canonical documents inbound, the EDIFACT messages' trees outbound.
    const records: DocumentRecord[] = [];
    for (const sha256 of outputs) {
      records.push({ sha256, size: (await archive.get(sha256)).byteLength });
    }
    await store.setDocuments(
      client,
      message.id,
      flow.direction === "inbound" ? "canonical" : "edifact",
      records,
    );
    // The versions that mapped it, as the history and the output record them: ids of
    // api.mapping_versions for a stored flow.
    const versions = versionsOf(flow);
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
    await next(client, job, "message.render", {
      outputs,
      ...(versions.every((id) => VERSION_ID.test(id)) ? { mappingVersionIds: versions } : {}),
    });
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
    return sendJob(client, deliverJobs, DELIVER_QUEUE, {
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
    });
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
    const documents = await Promise.all(
      (job.payload["outputs"] as string[]).map((sha) => parsed(archive, sha)),
    );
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
    const write = (reference: string) =>
      serializeData(
        buildInterchange(
          { ...flow.envelope, test: isTest(message), reference, preparedAt: at },
          documents.map((document, i) => ({
            ...flow.message,
            reference: String(i + 1),
            document: document as Record<string, unknown>,
          })),
          [...flow.registries],
        ),
      );
    // First with a provisional reference: an interchange that cannot leave spends no number, so
    // the numbers the partner receives have no gap.
    try {
      const provisional = write("PROVISIONAL");
      const report = validate(provisional, { registries: [...flow.registries] });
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
      messages: documents.map((_, i) => String(i + 1)),
    };
    const { acknowledgementRequest = false } = flow.envelope;
    await store.setSent(client, message.id, sent, acknowledgementRequest);
    await deliver(client, job, flow.endpoint, output, "application/EDIFACT");
  }

  async function render(job: Job, client: SqlClient): Promise<void> {
    const message = await messageOf(client, job);
    if (message.state !== "mapped" || message.outputs !== undefined) return;
    const flow = await flowOf(client, message);
    if (flow === undefined) return;
    if (flow.direction === "outbound") return build(job, client, message, flow);
    const documents = (await Promise.all(
      (job.payload["outputs"] as string[]).map((sha) => parsed(archive, sha)),
    )) as Record<string, unknown>[];
    let files: { name: string; bytes: Uint8Array }[];
    try {
      const { format } = flow;
      files =
        format.format === "csv"
          ? renderCsv(format, documents)
          : format.format === "fixed-width"
            ? renderFixedWidth(format, documents)
            : format.format === "json"
              ? [{ name: flow.outputName, bytes: renderJson(format, documents) }]
              : [{ name: flow.outputName, bytes: renderXml(format, documents) }];
    } catch (error) {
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
    const outputs: OutputFile[] = [];
    for (const file of files)
      outputs.push({
        name:
          (flow.fileNames ?? "per-message") === "per-message"
            ? perMessage(file.name, message.id)
            : file.name,
        sha256: await archive.put(file.bytes),
        size: file.bytes.length,
      });
    if (!(await store.setOutputs(client, message.id, outputs, mappedWith(job)))) return;
    for (const output of outputs) await deliver(client, job, flow.endpoint, output);
  }

  /**
   * Applies what a partner says of an interchange to the message that sent it. The partner has the
   * interchange, since it answers it: a message whose delivery result is still to come, or that
   * failed because the connectors could not tell it had arrived, is `delivered` first (#607). The
   * result that comes later finds its file marked, and changes nothing.
   *
   * An answer given twice changes nothing either. Undefined, or why the answer cannot be applied:
   * it is the contrary of the one the message has, or it is not one. A person then decides, with
   * the partner: the files of two answers can arrive in another order than they were written.
   */
  async function applyAnswer(
    client: SqlClient,
    sent: StoredMessage,
    acknowledgement: InterchangeAcknowledgement,
  ): Promise<string | undefined> {
    const outcome = saidOf(acknowledgement);
    if (outcome === "unknown") {
      return "this CONTRL does not say whether it is accepted, in an action code that is known";
    }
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

  /**
   * A CONTRL from a partner: matched with the interchanges sent to that partner (by reference and
   * parties), once its sender is known to be one of the partner's identifiers. An accepted one
   * moves its message to `acknowledged`; a rejected one, wholly or in part, to `failed` with the
   * partner's reasons in plain words; one that only says it was received, no further than
   * `delivered`. The CONTRL itself is `acknowledged` once read, or `failed` when it names nothing
   * that was sent, or says the contrary of an earlier one.
   */
  async function receiveContrl(job: Job, client: SqlClient): Promise<void> {
    const contrlMessage = await store.get(client, messageIdOf(job));
    if (contrlMessage === undefined)
      throw new PermanentError(`message ${job.messageId} is not known`);
    if (contrlMessage.state !== "received") return;
    const bytes = await archive.get(contrlMessage.fileSha256);
    const reading = readContrl(bytes);
    if (reading.acknowledgements.length === 0) {
      await moved(client, contrlMessage.id, "received", "failed", {
        component,
        error: {
          code: "NOT_A_CONTRL",
          message: "The file holds no CONTRL acknowledgement that can be read.",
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
    const strangers = senders.filter(
      (sender) =>
        !identifiers.some(
          (known) =>
            known.value === sender.value &&
            (known.qualifier === "" || known.qualifier === sender.qualifier),
        ),
    );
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
    // One partner only may own the sender, as for an inbound file (SENDER_AMBIGUOUS).
    for (const sender of new Map(senders.map((s) => [JSON.stringify(s), s])).values()) {
      const owners = await store.senderPartners(
        client,
        contrlMessage.environment,
        sender.value,
        sender.qualifier,
      );
      if (owners > 1) {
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
    }
    // Only the interchanges the CONTRL names (#426): the cost does not grow with the history.
    const awaiting = await store.sentTo(
      client,
      contrlMessage.environment,
      partner,
      reading.acknowledgements.map((acknowledgement) => printable(acknowledgement.reference)),
    );
    const bySent = new Map(awaiting.map((message) => [message.sent as SentInterchange, message]));
    const { correlations } = correlate(reading.acknowledgements, [...bySent.keys()]);
    const problems: string[] = [];
    const answers: AcknowledgementReceived[] = [];
    for (const correlation of correlations) {
      const { acknowledgement } = correlation;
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
      const outcome = saidOf(acknowledgement);
      answers.push({ messageId: sent.id, outcome, applied: problem === undefined });
    }
    if (answers.length > 0) {
      await store.recordAcknowledgementsReceived(client, contrlMessage.id, answers);
    }
    if (problems.length > 0 || !reading.complete) {
      // What is lost comes first, as the list of the rest can be cut.
      const text = [
        ...(reading.complete
          ? []
          : [
              "The file can be read only up to an error: the answers before it were read, and what comes after is lost. Ask the partner to send the CONTRL again.",
            ]),
        ...(problems.length === 0
          ? []
          : [
              `The CONTRL answers what was not sent, or was answered already: ${problems.join("; ")}.`,
            ]),
      ].join(" ");
      await moved(client, contrlMessage.id, "parsed", "failed", {
        component,
        error: {
          code: reading.complete ? "CONTRL_NOT_MATCHED" : "CONTRL_INCOMPLETE",
          message: printable(text.slice(0, 2000)),
        },
      });
      return;
    }
    // Read and matched: the CONTRL has nothing to map or deliver, it is done with (ADR 12).
    await moved(client, contrlMessage.id, "parsed", "validated", { component });
    await moved(client, contrlMessage.id, "validated", "acknowledged", { component });
  }

  const steps: Record<string, (job: Job, client: SqlClient) => Promise<void>> = {
    "contrl.receive": receiveContrl,
    "message.parse": parse,
    "message.map": map,
    "message.render": render,
  };

  /** The handler of the messages queue, for `consume` of @libredi/queue. */
  return async (job: Job, client: SqlClient, _delivery: Delivery): Promise<void> => {
    const step = steps[job.type];
    if (step === undefined) throw new PermanentError(`the worker has no step for ${job.type}`);
    await guard.run(() => step(job, client));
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
    if (marked === "all" && message.state === "mapped") {
      await store.record(client, message.id, move("mapped", "delivered", { component, at }));
    } else if (marked === "all" && message.state === "failed") {
      await store.record(client, message.id, move("failed", "delivered", { component, at }));
    }
  };
}
