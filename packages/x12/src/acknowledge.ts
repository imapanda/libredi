import { checkDate, gsData, type IsaAgreement, isaData, trimmed } from "./envelope-data.ts";
import { X12WriteError, X12WriteErrorCode } from "./errors.ts";
import { type IssueCode, inert, type ValidationIssue } from "./issues.ts";
import type {
  AcknowledgementDocument,
  ErrorCodes,
  Fact,
  SegmentTemplate,
  TemplatePlace,
  TemplateValue,
} from "./schema.ts";
import { type SegmentData, serializeData } from "./serialize.ts";
import type {
  ErrorRecord,
  GroupSummary,
  InterchangeSummary,
  TransactionSetSummary,
} from "./summary.ts";
import { type ValidateOptions, type ValidationReport, validate } from "./validate.ts";

/*
 * The functional acknowledgement: for each group received, a transaction set that says what was accepted,
 * what was not, and why.
 *
 * Libredi knows what happened, from the validation. How an X12 acknowledgement says it, its segments and
 * its codes, is a part of the standard that the repository does not hold (ADR 7): it is the
 * `acknowledgement` of a schema the user supplies, a list of templates that are filled in here.
 */

/** What was decided of a group, or of an interchange. */
export type Outcome = "accepted" | "partlyAccepted" | "rejected";

/** Why an interchange, or a group of it, gets no answer. */
export type NotAnswered =
  /** The interchange holds no group. */
  | "no_group"
  /**
   * The group lacks what its answer must repeat: its number, or its agency or its version when the layout
   * does not give them. Of an interchange: none of its groups can be answered, and one at least for this.
   */
  | "incomplete_group"
  /** It holds acknowledgements only, which are never acknowledged. */
  | "is_acknowledgement"
  /**
   * It has more groups and transaction sets than a summary holds, or an answer: 300,000 segments and elements,
   * or 16 MiB.
   */
  | "too_large"
  /** The answer could not be written, or would not be valid itself: see `problem`. */
  | "not_writable";

export interface AnswerOptions {
  /** The `acknowledgement` of a schema: `schema.document.acknowledgement`. */
  readonly layout: AcknowledgementDocument;
  /** What ISA says in the answers that the partner's own ISA does not tell. */
  readonly agreement: IsaAgreement;
  /**
   * The control number of an answer: asked for once for its interchange, and once for each group it answers,
   * so once more than `summary.groups` has at most. They come from the numbering of the flow, never from the
   * file that is answered, and no two groups may have the same. An answer that cannot be written has used
   * its numbers too.
   */
  readonly controlNumber: (level: "interchange" | "group", answered: InterchangeSummary) => string;
  /**
   * What to answer for a transaction set that no schema describes, in which nothing was looked at: there is no
   * default, since a partner takes "accepted" for more than that. A group or an interchange with an error
   * rejects it either way.
   */
  readonly notChecked: "accept" | "reject";
  /** The date and time of the answers. Default: now. They are written in UTC. */
  readonly now?: Date;
  /**
   * The receiver takes a file whole or not at all, and has not taken this one: every group is rejected,
   * whatever its own validation says.
   */
  readonly rejected?: boolean;
  /** CR and LF after every segment of the answers. Default: none. */
  readonly lineBreak?: string;
}

export interface AcknowledgeOptions extends AnswerOptions, Omit<ValidateOptions, "summary"> {}

export interface GroupAcknowledgement {
  readonly summary: GroupSummary;
  readonly outcome: Outcome;
  /** Null when the answer names this group. Otherwise the partner hears nothing of it, and this is why. */
  readonly notAnswered: NotAnswered | null;
  /** For each transaction set of the group, in order. */
  readonly accepted: readonly boolean[];
}

export interface InterchangeAcknowledgement {
  readonly summary: InterchangeSummary;
  /** Of all its groups, those that get no answer included. */
  readonly outcome: Outcome;
  readonly groups: readonly GroupAcknowledgement[];
  /** The answer: an interchange of its own. Null when there is none, and `notAnswered` says why. */
  readonly bytes: Uint8Array | null;
  readonly notAnswered: NotAnswered | null;
  /** For `not_writable`, what is wrong with the answer. */
  readonly problem: string | null;
}

export interface AcknowledgeResult {
  readonly report: ValidationReport;
  /** One for each interchange of the file that could be opened: see `stoppedBy` for the others. */
  readonly interchanges: readonly InterchangeAcknowledgement[];
  /**
   * What ended the reading of the file, or null when it was read to its end. An interchange whose ISA cannot
   * be read, and everything after it, is in no answer: nobody can tell who sent it.
   */
  readonly stoppedBy: ValidationIssue | null;
  /**
   * Every interchange of the file is in `interchanges`, whole. False when `stoppedBy` ended the reading, and for
   * a file with more interchanges, groups and transaction sets than a summary holds.
   */
  readonly complete: boolean;
}

/**
 * Validates a file and answers each of its interchanges: {@link validate} with a summary, then
 * {@link acknowledgeInterchange} for each. A service that takes its control numbers from a database calls
 * the two itself, and asks for the numbers in between.
 */
export function acknowledge(bytes: Uint8Array, options: AcknowledgeOptions): AcknowledgeResult {
  const now = options.now ?? new Date();
  const report = validate(bytes, { ...options, summary: true });
  return {
    report,
    stoppedBy: report.stoppedBy,
    complete: report.complete && report.summaryComplete,
    interchanges: report.interchanges.map((summary) =>
      acknowledgeInterchange(summary, { ...options, now }),
    ),
  };
}

/**
 * Answers an interchange from what its validation found, with one acknowledgement for each of its groups.
 *
 * - A transaction set with an error is rejected; a warning rejects nothing. `notChecked` says what becomes of
 *   one that no schema describes.
 * - A group is accepted, partly accepted or rejected after its transaction sets. An error of its own (its GS,
 *   its GE, its count) rejects it whole, and so does an error of its interchange: a partner whose file was
 *   cut off sends it again whole. `group.error` tells both.
 * - Groups of acknowledgements are not answered, or two gateways would answer each other for ever.
 * - The envelope of an answer is checked before it is given: one with any fault, two groups of the same
 *   number included, is `not_writable`. Whether its segments are what the partner expects is for the layout:
 *   validate an answer against a schema of the acknowledgement when you write one.
 */
export function acknowledgeInterchange(
  summary: InterchangeSummary,
  options: AnswerOptions,
): InterchangeAcknowledgement {
  const rejected = options.rejected === true || summary.errorCount > 0;
  const quote = quoter(summary);
  const groups = summary.groups.map((group) => decide(group, options, rejected, quote));
  const outcome = overall(
    groups.map((group) => group.outcome),
    rejected,
  );
  const none = (
    notAnswered: NotAnswered,
    problem: string | null = null,
  ): InterchangeAcknowledgement => ({
    summary,
    outcome,
    groups: groups.map((group) => ({ ...group, notAnswered: group.notAnswered ?? notAnswered })),
    bytes: null,
    notAnswered,
    problem,
  });
  if (summary.truncated) {
    return none("too_large");
  }
  const answered = groups.filter((group) => group.notAnswered === null);
  if (answered.length === 0) {
    return none(
      groups.length === 0
        ? "no_group"
        : groups.some((group) => group.notAnswered === "incomplete_group")
          ? "incomplete_group"
          : "is_acknowledgement",
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = write(summary, answered, options);
  } catch (error) {
    if (
      error instanceof TooLarge ||
      (error instanceof X12WriteError && error.code === X12WriteErrorCode.OutputTooLarge)
    ) {
      return none("too_large");
    }
    if (error instanceof X12WriteError) {
      return none("not_writable", error.message);
    }
    throw error;
  }
  const own = validate(bytes, { encoding: summary.encoding, maxIssues: 1 });
  if (own.issueCount > 0) {
    return none("not_writable", own.issues[0]?.message ?? null);
  }
  return {
    summary,
    outcome,
    groups,
    bytes,
    notAnswered: null,
    problem: null,
  };
}

function decide(
  summary: GroupSummary,
  { layout, notChecked }: AnswerOptions,
  rejectedWhole: boolean,
  quote: Quote,
): GroupAcknowledgement {
  const isRejected = rejectedWhole || summary.errorCount > 0;
  const accepted = summary.transactionSets.map(
    (set) => !isRejected && set.errorCount === 0 && (set.checked || notChecked === "accept"),
  );
  const isComplete =
    quote(summary.controlNumber) !== "" &&
    agencyOf(summary, layout, quote) !== "" &&
    versionOf(summary, layout, quote) !== "";
  return {
    summary,
    accepted,
    notAnswered:
      summary.type === layout.group ? "is_acknowledgement" : isComplete ? null : "incomplete_group",
    outcome: overall(
      accepted.map((one) => (one ? "accepted" : "rejected")),
      isRejected,
    ),
  };
}

function overall(parts: readonly Outcome[], rejected: boolean): Outcome {
  if (rejected || (parts.length > 0 && parts.every((part) => part === "rejected"))) {
    return "rejected";
  }
  return parts.every((part) => part === "accepted") ? "accepted" : "partlyAccepted";
}

const agencyOf = (group: GroupSummary, layout: AcknowledgementDocument, quote: Quote): string =>
  layout.agency ?? quote(group.agency);
const versionOf = (group: GroupSummary, layout: AcknowledgementDocument, quote: Quote): string =>
  layout.version ?? quote(group.version);

// --- Writing ----------------------------------------------------------------------------------

/**
 * Most segments and elements of an answer, about 50 MB of memory, and how many of them before the errors of
 * the transaction sets are left out, so that what was decided of each can still be said. A file of a few
 * thousand lines that are all wrong, and a layout with many elements, would otherwise fill the memory.
 */
const MAX_VALUES = 300_000;
const MAX_VALUES_OF_ERRORS = 100_000;
const MAX_BYTES = 16 * 1024 * 1024;

class TooLarge extends Error {}

/** The segments of an answer, counted as they come. */
class Answer {
  readonly segments: SegmentData[] = [];
  #values = 0;

  add(segment: SegmentData): void {
    this.#values += 1 + (segment.elements?.length ?? 0);
    if (this.#values > MAX_VALUES) {
      throw new TooLarge();
    }
    this.segments.push(segment);
  }

  get hasRoomForErrors(): boolean {
    return this.#values < MAX_VALUES_OF_ERRORS;
  }
}

/** Each group of an answer holds one transaction set, which is its first. */
const SET_NUMBER = "0001";

function write(
  received: InterchangeSummary,
  groups: readonly GroupAcknowledgement[],
  options: AnswerOptions,
): Uint8Array {
  const { layout, agreement, controlNumber, lineBreak, now = new Date() } = options;
  checkDate(now); // before a number is taken for an answer that cannot be dated
  const { header } = received;
  const quote = quoter(received);
  const interchangeNumber = controlNumber("interchange", received);
  const answer = new Answer();
  answer.add(
    isaData({
      ...agreement,
      sender: { qualifier: header.receiverQualifier, id: header.receiver },
      receiver: { qualifier: header.senderQualifier, id: header.sender },
      preparedAt: now,
      version: header.version,
      controlNumber: interchangeNumber,
      usage: header.usage,
      instead: header.repetition,
    }),
  );
  for (const group of groups) {
    const { summary } = group;
    const number = controlNumber("group", received);
    answer.add(
      gsData({
        type: layout.group,
        // A group that does not name its applications is between the parties of the interchange.
        sender: quote(summary.receiver) || header.receiver,
        receiver: quote(summary.sender) || header.sender,
        preparedAt: now,
        controlNumber: number,
        agency: agencyOf(summary, layout, quote),
        version: versionOf(summary, layout, quote),
      }),
    );
    const first = answer.segments.length;
    answer.add({ tag: "ST", elements: [layout.transactionSet, SET_NUMBER] });
    writeGroup(answer, group, received, options, quote);
    const count = answer.segments.length - first + 1;
    answer.add({ tag: "SE", elements: [String(count), SET_NUMBER] });
    answer.add({ tag: "GE", elements: ["1", number] });
  }
  answer.add({ tag: "IEA", elements: [String(groups.length), interchangeNumber] });
  return serializeData(
    {
      segments: answer.segments,
      delimiters: received.delimiters,
      encoding: received.encoding,
      ...(lineBreak === undefined ? {} : { lineBreak }),
    },
    { maxBytes: MAX_BYTES },
  );
}

type Facts = Readonly<Partial<Record<Fact, string | readonly string[]>>>;

/** The segments between ST and SE. */
function writeGroup(
  answer: Answer,
  group: GroupAcknowledgement,
  received: InterchangeSummary,
  { layout, notChecked, rejected }: AnswerOptions,
  quote: Quote,
): void {
  const put = (place: TemplatePlace, facts: Facts): void => {
    for (const template of layout.segments[place] ?? []) {
      answer.add(fill(template, facts));
    }
  };
  const { summary, accepted, outcome } = group;
  const codes = layout.errorCodes ?? {};
  const about: Facts = {
    "group.type": quote(summary.type),
    "group.controlNumber": quote(summary.controlNumber),
    "group.version": quote(summary.version),
    "group.status": layout.statuses.group[outcome],
    "group.error": groupErrors(
      codes.group,
      [...summary.errors, ...received.errors],
      rejected === true,
    ),
    "group.declaredCount": quote(summary.declaredCount),
    "group.receivedCount": String(summary.transactionSets.length),
    "group.acceptedCount": String(accepted.filter((one) => one).length),
  };
  put("groupStart", about);
  summary.transactionSets.forEach((set, i) => {
    const facts: Facts = {
      ...about,
      "transactionSet.type": quote(set.type),
      "transactionSet.controlNumber": quote(set.controlNumber),
      "transactionSet.convention": quote(set.convention),
      "transactionSet.status":
        layout.statuses.transactionSet[accepted[i] === true ? "accepted" : "rejected"],
      "transactionSet.error": setErrors(set, codes.transactionSet, notChecked === "reject"),
      "transactionSet.errorCount": String(set.errorCount),
    };
    put("transactionSetStart", facts);
    for (const { tag, position, loop, segmentErrors, elementErrors } of bySegment(set.details)) {
      if (!answer.hasRoomForErrors) {
        break;
      }
      const at: Facts = {
        ...facts,
        "segment.tag": tag,
        "segment.position": String(position),
        "segment.loop": loop ?? "",
      };
      for (const code of segmentErrors) {
        put("segmentError", { ...at, "segment.error": codeOf(codes.segment, code) });
      }
      if (segmentErrors.length === 0) {
        put("segmentError", { ...at, "segment.error": codes.segment?.withElementErrors ?? "" });
      }
      for (const error of elementErrors) {
        put("elementError", {
          ...at,
          "element.position": String(error.element ?? ""),
          "element.component": String(error.component ?? ""),
          "element.repetition": String(error.repetition ?? ""),
          "element.id": error.elementId ?? "",
          "element.error": codeOf(codes.element, error.code),
        });
      }
    }
    put("transactionSetEnd", facts);
  });
  put("groupEnd", about);
}

const codeOf = (codes: ErrorCodes | undefined, code: IssueCode): string =>
  codes?.[code] ?? codes?.default ?? "";

/** The codes of a list of errors, each once: two errors can have the same one. */
const codesOf = (codes: ErrorCodes | undefined, errors: readonly IssueCode[]): string[] => [
  ...new Set(errors.map((code) => codeOf(codes, code)).filter((code) => code !== "")),
];

const some = (code: string | undefined): string[] => (code === undefined ? [] : [code]);

/** The errors of a group and of the interchange around it, one of them being that nobody took the file. */
const groupErrors = (
  codes: ErrorCodes | undefined,
  errors: readonly IssueCode[],
  notTaken: boolean,
): string[] => [
  ...new Set([
    ...codesOf(codes, errors),
    ...(notTaken ? some(codes?.notTaken ?? codes?.default) : []),
  ]),
];

/** The errors of a transaction set as a whole, one of them being that something in it is wrong. */
function setErrors(
  set: TransactionSetSummary,
  codes: ErrorCodes | undefined,
  mustBeChecked: boolean,
): string[] {
  const errors: readonly IssueCode[] =
    mustBeChecked && !set.checked ? [...set.errors, "TRANSACTION_SET_NOT_CHECKED"] : set.errors;
  return [
    ...new Set([
      ...codesOf(codes, errors),
      ...(set.detailCount > 0 ? some(codes?.withSegmentErrors) : []),
    ]),
  ];
}

interface SegmentErrors {
  readonly tag: string;
  readonly position: number;
  readonly loop: string | null;
  readonly segmentErrors: IssueCode[];
  readonly elementErrors: ErrorRecord[];
}

/**
 * The errors of a transaction set by the segment they are in, in order. A segment that is missing has the
 * position of the one found in its place, and is not that one.
 */
function bySegment(details: readonly ErrorRecord[]): SegmentErrors[] {
  const found: SegmentErrors[] = [];
  const present = new Map<number, SegmentErrors>();
  for (const error of details) {
    const isMissing = error.code === "MISSING_MANDATORY_SEGMENT";
    let segment = isMissing ? undefined : present.get(error.position);
    if (segment === undefined) {
      const { tag, position, loop } = error;
      segment = { tag, position, loop, segmentErrors: [], elementErrors: [] };
      found.push(segment);
      if (!isMissing) {
        present.set(position, segment);
      }
    }
    if (error.level === "segment") {
      segment.segmentErrors.push(error.code);
    } else {
      segment.elementErrors.push(error);
    }
  }
  return found;
}

function fill(template: SegmentTemplate, facts: Facts): SegmentData {
  const elements = template.elements.map((element): string | readonly string[] =>
    "components" in element
      ? trimmed(element.components.map((component) => filledIn(component, facts)))
      : filledIn(element, facts),
  );
  return { tag: template.tag, elements: trimmed(elements) };
}

function filledIn(value: TemplateValue, facts: Facts): string {
  if ("text" in value) {
    return value.text;
  }
  const fact = facts[value.from] ?? [];
  return (typeof fact === "string" ? [fact] : fact)[(value.number ?? 1) - 1] ?? "";
}

/** Writes a value of the partner's file so that it can be sent back. */
type Quote = (text: string) => string;

/**
 * What cannot stand in an answer is shown as "?": what is no text, what acts on the text around it, and the
 * delimiters, which an envelope element of the file can hold (a component separator) and no value may. A
 * partner whose number reads "00?1" is better served than one who gets no answer.
 */
function quoter({ delimiters }: InterchangeSummary): Quote {
  const separators = new Set(
    Object.values(delimiters).flatMap((byte) => (byte === null ? [] : [String.fromCharCode(byte)])),
  );
  return (text) =>
    text.trim() === ""
      ? ""
      : Array.from(inert(text), (one) => (separators.has(one) ? "?" : one)).join("");
}
