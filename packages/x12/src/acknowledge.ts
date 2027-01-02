import { gsData, type IsaAgreement, isaData, setData, trimmed } from "./envelope-data.ts";
import { X12WriteError } from "./errors.ts";
import type { IssueCode } from "./issues.ts";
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

/** Why an interchange gets no answer. */
export type NotAnswered =
  /** It holds no group, or none that says its number: there is nothing to name in an answer. */
  | "no_group"
  /** It holds acknowledgements only, which are never acknowledged. */
  | "is_acknowledgement"
  /** It is one of a file with too many groups and transaction sets for its summary to hold them all. */
  | "too_many_transaction_sets"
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
  /**
   * The answer names this group. False for a group of acknowledgements, and for one that does not say its
   * number, which an answer has no way to name; always false when there is no answer.
   */
  readonly answered: boolean;
  /** For each transaction set of the group, in order. */
  readonly accepted: readonly boolean[];
}

export interface InterchangeAcknowledgement {
  readonly summary: InterchangeSummary;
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
  /** One for each interchange of the file that could be opened. */
  readonly interchanges: readonly InterchangeAcknowledgement[];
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
    interchanges: report.interchanges.map((summary) =>
      acknowledgeInterchange(summary, { ...options, now }),
    ),
  };
}

/**
 * Answers an interchange from what its validation found, with one acknowledgement for each of its groups.
 *
 * - A transaction set with an error is rejected; a warning rejects nothing.
 * - A group is accepted, partly accepted or rejected after its transaction sets. An error of its own (its GS,
 *   its GE, its count) rejects it whole, and so does an error of its interchange: a partner whose file was
 *   cut off sends it again whole.
 * - Groups of acknowledgements are not answered, or two gateways would answer each other for ever.
 * - The envelope of an answer is checked before it is given: one with any fault, two groups of the same
 *   number included, is `not_writable`. Whether its segments are what the partner expects is for the layout:
 *   validate an answer against a schema of the acknowledgement when you write one.
 */
export function acknowledgeInterchange(
  summary: InterchangeSummary,
  options: AnswerOptions,
): InterchangeAcknowledgement {
  const groups = summary.groups.map((group) =>
    decide(group, options.rejected === true || summary.errorCount > 0),
  );
  const outcome = overall(
    groups.map((group) => group.outcome),
    options.rejected === true || summary.errorCount > 0,
  );
  const none = (
    notAnswered: NotAnswered,
    problem: string | null = null,
  ): InterchangeAcknowledgement => ({
    summary,
    outcome,
    groups,
    bytes: null,
    notAnswered,
    problem,
  });
  if (summary.truncated) {
    return none("too_many_transaction_sets");
  }
  const named = groups.filter((group) => group.summary.controlNumber !== "");
  const answered = new Set(named.filter((group) => group.summary.type !== options.layout.group));
  if (answered.size === 0) {
    return none(named.length === 0 ? "no_group" : "is_acknowledgement");
  }
  let bytes: Uint8Array;
  try {
    bytes = write(summary, [...answered], options);
  } catch (error) {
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
    groups: groups.map((group) => ({ ...group, answered: answered.has(group) })),
    bytes,
    notAnswered: null,
    problem: null,
  };
}

function decide(summary: GroupSummary, rejectedWhole: boolean): GroupAcknowledgement {
  const isRejected = rejectedWhole || summary.errorCount > 0;
  const accepted = summary.transactionSets.map((set) => !isRejected && set.errorCount === 0);
  return {
    summary,
    accepted,
    answered: false,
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

// --- Writing ----------------------------------------------------------------------------------

function write(
  received: InterchangeSummary,
  groups: readonly GroupAcknowledgement[],
  { layout, agreement, controlNumber, lineBreak, now = new Date() }: AnswerOptions,
): Uint8Array {
  const { header } = received;
  const interchangeNumber = controlNumber("interchange", received);
  const segments: SegmentData[] = [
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
  ];
  for (const group of groups) {
    const { summary } = group;
    const number = controlNumber("group", received);
    segments.push(
      gsData({
        type: layout.group,
        // A group that does not name its applications is between the parties of the interchange.
        sender: clean(summary.receiver) || header.receiver,
        receiver: clean(summary.sender) || header.sender,
        preparedAt: now,
        controlNumber: number,
        agency: clean(summary.agency),
        version: layout.version ?? clean(summary.version),
      }),
    );
    // One by one: a group can have more segments than a call can have arguments.
    for (const segment of setData(layout.transactionSet, "0001", undefined, body(group, layout))) {
      segments.push(segment);
    }
    segments.push({ tag: "GE", elements: ["1", number] });
  }
  segments.push({ tag: "IEA", elements: [String(groups.length), interchangeNumber] });
  return serializeData({
    segments,
    delimiters: received.delimiters,
    encoding: received.encoding,
    ...(lineBreak === undefined ? {} : { lineBreak }),
  });
}

type Facts = Readonly<Partial<Record<Fact, string | readonly string[]>>>;

/** The segments between ST and SE. */
function body(group: GroupAcknowledgement, layout: AcknowledgementDocument): SegmentData[] {
  const segments: SegmentData[] = [];
  const put = (place: TemplatePlace, facts: Facts): void => {
    for (const template of layout.segments[place] ?? []) {
      segments.push(fill(template, facts));
    }
  };
  const { summary, accepted, outcome } = group;
  const codes = layout.errorCodes ?? {};
  const about: Facts = {
    "group.type": clean(summary.type),
    "group.controlNumber": clean(summary.controlNumber),
    "group.version": clean(summary.version),
    "group.status": layout.statuses.group[outcome],
    "group.error": codesOf(codes.group, summary.errors),
    "group.declaredCount": clean(summary.declaredCount),
    "group.receivedCount": String(summary.transactionSets.length),
    "group.acceptedCount": String(accepted.filter((one) => one).length),
  };
  put("groupStart", about);
  summary.transactionSets.forEach((set, i) => {
    const facts: Facts = {
      ...about,
      "transactionSet.type": clean(set.type),
      "transactionSet.controlNumber": clean(set.controlNumber),
      "transactionSet.convention": clean(set.convention),
      "transactionSet.status":
        layout.statuses.transactionSet[accepted[i] === true ? "accepted" : "rejected"],
      "transactionSet.error": setErrors(set, codes.transactionSet),
    };
    put("transactionSetStart", facts);
    for (const { tag, position, loop, segmentErrors, elementErrors } of bySegment(set.details)) {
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
  return segments;
}

const codeOf = (codes: ErrorCodes | undefined, code: IssueCode): string =>
  codes?.[code] ?? codes?.default ?? "";

/** The codes of a list of errors, each once: two errors can have the same one. */
const codesOf = (codes: ErrorCodes | undefined, errors: readonly IssueCode[]): string[] => [
  ...new Set(errors.map((code) => codeOf(codes, code)).filter((code) => code !== "")),
];

/** The errors of a transaction set as a whole, one of them being that something in it is wrong. */
function setErrors(set: TransactionSetSummary, codes: ErrorCodes | undefined): string[] {
  const inside = set.detailCount > 0 ? codes?.withSegmentErrors : undefined;
  return [...new Set([...codesOf(codes, set.errors), ...(inside === undefined ? [] : [inside])])];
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

/** A value of the partner's file, fit to be sent back: what is not text is shown as "?". */
function clean(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: what an answer must not hold
  return text.trim() === "" ? "" : text.replace(/[\x00-\x1f\x7f-\x9f�]/g, "?");
}
