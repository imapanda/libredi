import { CharacterChecker, type CharacterSet, encodeText, findUnencodable } from "./charset.ts";
import { EnvelopeChecker } from "./envelope.ts";
import { ParseError, ParseErrorCode, TokenizeError } from "./errors.ts";
import { type IssueCode, type IssueDraft, makeIssue } from "./issues.ts";
import { MAX_KEPT_TEXT, MAX_PARTS, MAX_RESPONSES } from "./limits.ts";
import { type ParseOptions, parseMessages } from "./parser.ts";
import type { Separators } from "./separators.ts";
import {
  type ElementData,
  type InterchangeData,
  type SegmentData,
  serializeData,
} from "./serialize.ts";
import { isSimpleElement } from "./service-segments.ts";
import type { ErrorNote, GroupSummary, InterchangeSummary, MessageSummary } from "./summary.ts";
import { CONTRL_ERROR_CODES, DEFAULT_CONTRL_ERROR_CODE, TOO_MANY_GROUPS } from "./syntax-errors.ts";
import type { Envelope, Message, Segment } from "./tree.ts";
import { type ValidateOptions, type ValidationReport, validate } from "./validate.ts";

/*
 * CONTRL, the acknowledgement of ISO 9735, in both directions.
 *
 * Writing: what a validation found, interchange by interchange and message by message, becomes a
 * CONTRL interchange that accepts, rejects or partly rejects what was received. The layout is the
 * one of the sample corpus (samples/edifact, the CONTRL samples):
 *
 *     UNB   sender and recipient swapped, its own reference, date and time, and the test
 *           indicator (0035) when the interchange answered has it
 *     UNH   CONTRL:D:3:UN (syntax 3) or CONTRL:4:2:UN (syntax 4)
 *     UCI   reference, sender and recipient of the interchange answered, action [error, tag, position]
 *     UCF   one per group, when there are some: reference, parties, action [error, tag, position]
 *     UCM   one per message: reference, identifier, action [error, tag, position]
 *     UNT, UNZ
 *
 * Each level says its own errors, and no other: the UCI those of UNA, UNB and UNZ, the UCF those of
 * UNG and UNE, the UCM those of UNH and UNT. An error in the body of a message is told by a UCS, which
 * gives the position of the segment in the message (and the error, when it concerns the whole
 * segment), and a UCD, which gives the error and the position of the data element. A level that is
 * rejected takes what is below with it, and nothing below is then named. The error codes are those
 * of syntax-errors.ts.
 *
 * Positions follow the counting of the acknowledgement, which is not that of Libredi's issues:
 *
 * - the segment position of a UCS counts the UNH of the message as 1. A missing segment is placed
 *   at the last segment processed before the place where it was expected (an issue names the
 *   segment found there instead, the next one);
 * - the data element position of S011 (in UCI, UCM and UCD) counts the segment tag as 1, so the
 *   first data element after the tag is 2: one more than the element number of an issue, which
 *   counts from the first data element. The component position counts the first component as 1,
 *   as an issue does.
 *
 * Reading a partner's CONTRL takes the element position back to Libredi's numbering (one less),
 * so that what the console and the errors show counts as the issues do.
 *
 * Reading: a CONTRL that came in is turned into the status of the interchange and the messages it
 * names, and matched with the interchanges that were sent.
 *
 * The action codes are 7 (acknowledged, accepted) and 4 (rejected), those of the corpus.
 */

/** UCI/UCM action codes (0083). */
export const ACTION = { accepted: "7", rejected: "4", received: "8" } as const;

export type AcknowledgementOutcome = "accepted" | "partially_rejected" | "rejected";

export interface ContrlOptions {
  /** The interchange control reference of the CONTRL: one to 14 characters of its character set. */
  readonly reference: string;
  /** Date and time of preparation, in UTC. Default: now. */
  readonly now?: Date;
  /**
   * Character set of the CONTRL. Default: that of the interchange answered, UNOA if unknown, and
   * UNOB for one that says UNOA and has lowercase letters in its references or its parties.
   */
  readonly characterSet?: CharacterSet;
  /** Syntax version of the CONTRL. Default: that of the interchange answered, 3 if unknown. */
  readonly syntaxVersion?: "3" | "4";
  /**
   * Mark the CONTRL as a test (UNB 0035 is 1), as a writer that sends nothing but tests does. The
   * CONTRL of an interchange that is a test always is one, so that a partner never takes the answer
   * to a test for a real one. Default false.
   */
  readonly test?: boolean;
  /** Answer an interchange whose UNB does not ask for an acknowledgement. Default false. */
  readonly always?: boolean;
  /** CR and LF after the UNA string and every segment. Default one LF, as in the corpus. */
  readonly lineBreak?: string;
  /**
   * Reject the interchange whatever its own validation says: the file it came in is not taken. A
   * receiver that processes a file whole or not at all, as the worker does, must not accept the
   * good messages of a file it fails. The UCI says 4, with the interchange's own error if it has
   * one; below it come the groups and the messages at fault only, each with its error, since a
   * rejected interchange rejects all of its messages. Default false.
   */
  readonly rejected?: boolean;
  /**
   * With `rejected`: the syntax error code (0085) of a message that the receiver refuses though
   * its syntax is right, such as 17 (no agreement) for a message of a type it does not take. That
   * message gets a UCM of its own with the code; null for one it does not refuse.
   */
  readonly refusedMessage?: (message: MessageSummary) => string | null;
  /**
   * With `rejected`: likewise for an interchange without an error of its own, such as 26
   * (duplicate detected) for one received already. Its UCI gives the code.
   */
  readonly refusedInterchange?: (interchange: InterchangeSummary) => string | null;
}

/**
 * How the interchange was received: accepted whole, in part, or rejected. A CONTRL message at fault
 * counts here, for the receiver to know, though no answer says it to the partner.
 */
export function outcomeOf(summary: InterchangeSummary): AcknowledgementOutcome {
  if (summary.errorCount > 0) {
    return "rejected";
  }
  const bad = ({ errorCount }: { readonly errorCount: number }) => errorCount > 0;
  return summary.groups.some(bad) || summary.messages.some(bad) ? "partially_rejected" : "accepted";
}

/**
 * Why an interchange gets no CONTRL: nobody to send it to, it did not ask for one, or it holds
 * nothing but CONTRL messages, which are never answered: two systems would thank each other for ever.
 */
export type NotAnswered = "no_address" | "not_requested" | "only_acknowledgements";

const isContrl = (message: MessageSummary): boolean => message.identifier[0] === "CONTRL";

/** The messages that a CONTRL answers: an interchange is answered as if it held no CONTRL. */
const answerable = (summary: InterchangeSummary): readonly MessageSummary[] =>
  summary.messages.some(isContrl)
    ? summary.messages.filter((message) => !isContrl(message))
    : summary.messages;

/** A party that is named: UNB gives the identification (its first component) of it. */
const named = (party: readonly string[] | null): boolean => (party?.[0] ?? "") !== "";

function notAnswered(summary: InterchangeSummary, always: boolean | undefined): NotAnswered | null {
  if (summary.reference === null || !named(summary.sender) || !named(summary.recipient)) {
    return "no_address";
  }
  if (summary.messages.length > 0 && summary.messages.every(isContrl)) {
    return "only_acknowledgements";
  }
  const requested = summary.acknowledgementRequest || summary.receiptRequest;
  return !requested && always !== true ? "not_requested" : null;
}

// --- Writing ------------------------------------------------------------------------------

/** The segments that each level may name: the error of another segment is said by its code alone. */
const NAMED = {
  UCI: new Set(["UNA", "UNB", "UNZ"]),
  UCF: new Set(["UNG", "UNE"]),
  UCM: new Set(["UNH", "UNT"]),
} as const;

/** Whether a value can be written in these service characters: it needs no release character, or there is one. */
function writable(value: string, separators: Separators): boolean {
  const { component, element, release, repetition, terminator } = separators;
  return (
    release !== null ||
    ![component, element, repetition, terminator].some(
      (byte) => byte !== null && value.includes(String.fromCharCode(byte)),
    )
  );
}

/**
 * A value taken from the interchange answered, as the CONTRL may hold it: a character that the set
 * does not allow in data, or cannot encode (a control character, a lowercase letter in UNOA, a
 * letter outside the set), is "?". The file answered may hold such a character and be rejected for
 * it; the answer must not repeat it, or the CONTRL would not be valid itself. So is a service
 * character when there is no release character to write it with.
 */
function echoer(set: CharacterSet, separators: Separators): (value: string) => string {
  const checker = new CharacterChecker(set, separators);
  const allowed = (char: string): boolean => {
    if (findUnencodable(char, set) !== -1 || !writable(char, separators)) {
      return false;
    }
    const bytes = encodeText(char, set);
    return checker.find(bytes, 0, bytes.length) === -1;
  };
  return (value) => {
    let out = "";
    let changed = false;
    for (const char of value) {
      if (allowed(char)) {
        out += char;
      } else {
        out += "?";
        changed = true;
      }
    }
    return changed ? out : value;
  };
}

/**
 * The S011 of an error: the data element position counting the segment tag as 1 (one more than the
 * element number of the issue), then the component position, for a component of a composite, and in
 * syntax version 4 the repetition of the data element, from the second.
 */
function position(note: ErrorNote, version: "3" | "4"): ElementData | null {
  if (note.element === null) {
    return null;
  }
  // A simple data element of a service segment has no component to name, not even one too many.
  const simple = note.tag !== null && isSimpleElement(note.tag, note.element);
  const element = String(note.element + 1);
  const component = note.component === null || simple ? "" : String(note.component);
  if (version === "4" && note.repetition !== null) {
    return [element, component, String(note.repetition)];
  }
  return component === "" ? [element] : [element, component];
}

/** The error code, the tag and the position that a UCI, a UCF or a UCM says about an error. */
function why(note: ErrorNote, level: keyof typeof NAMED, version: "3" | "4"): ElementData[] {
  const code = codeOf(note);
  if (note.code === "UNEXPECTED_END_OF_FILE") {
    return [code, "UNZ"]; // wherever the file stops, what the interchange lacks is its end
  }
  const named: ReadonlySet<string> = NAMED[level];
  if (note.tag === null || !named.has(note.tag)) {
    return [code];
  }
  const at = position(note, version);
  return at === null ? [code, note.tag] : [code, note.tag, at];
}

function codeOf(note: ErrorNote): string {
  return note.group
    ? TOO_MANY_GROUPS
    : (CONTRL_ERROR_CODES[note.code] ?? DEFAULT_CONTRL_ERROR_CODE);
}

/**
 * The UCM of a message, and the UCS and UCD after it when the error is in its body. `refused`: the
 * code of a receiver's refusal of a message whose syntax is right.
 */
function messageSegments(
  summary: MessageSummary,
  echo: (value: string) => string,
  version: "3" | "4",
  refused: string | null = null,
): SegmentData[] {
  const identifier = summary.identifier.slice(0, MOST_OF_IDENTIFIER.length);
  const head: ElementData[] = [
    echo(cut(summary.reference, MAX_REFERENCE)),
    identifier.map((part, i) => echo(cut(part, MOST_OF_IDENTIFIER[i]))),
  ];
  const bad = summary.errorCount > 0 ? summary.firstError : null;
  if (bad === null) {
    return [
      {
        tag: "UCM",
        elements:
          refused === null ? [...head, ACTION.accepted] : [...head, ACTION.rejected, refused],
      },
    ];
  }
  if (bad.tag === null || NAMED.UCM.has(bad.tag)) {
    return [{ tag: "UCM", elements: [...head, ACTION.rejected, ...why(bad, "UCM", version)] }];
  }
  // UNH is 1. A missing segment is placed at the segment before the one the issue names.
  const found = bad.segment - summary.firstSegment + 1;
  const place = String(bad.code === "MISSING_MANDATORY_SEGMENT" ? Math.max(1, found - 1) : found);
  const at = position(bad, version);
  return [
    { tag: "UCM", elements: [...head, ACTION.rejected] },
    // An error in a segment as a whole is told by the UCS; one in a data element by a UCD.
    { tag: "UCS", elements: at === null ? [place, codeOf(bad)] : [place] },
    ...(at === null ? [] : [{ tag: "UCD", elements: [codeOf(bad), at] }]),
  ];
}

const MAX_REFERENCE = 14;
/**
 * The most characters of the identification and the qualifier of S002 and S003. The internal
 * addresses after them are never cut: a network delivers the CONTRL by them.
 */
const MOST_OF_PARTY = [35, 4, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
/** ... and of the first four components of S009. */
const MOST_OF_IDENTIFIER = [6, 3, 3, 3];

/**
 * What fits of a value of the interchange answered, which the CONTRL itself must not have longer
 * than its place. "?" stands for the rest, as it does for a character that cannot be written: the
 * first characters alone could be the name of another interchange, and reject that one.
 */
function cut(text: string, most = MAX_REFERENCE): string {
  const characters = [...text];
  return characters.length > most ? `${characters.slice(0, most - 1).join("")}?` : text;
}

const two = (n: number): string => String(n).padStart(2, "0");

function dateAndTime(now: Date, version: "3" | "4"): [string, string] {
  const year = String(now.getUTCFullYear()).padStart(4, "0");
  const date = `${version === "4" ? year : year.slice(2)}${two(now.getUTCMonth() + 1)}${two(now.getUTCDate())}`;
  return [date, `${two(now.getUTCHours())}${two(now.getUTCMinutes())}`];
}

/** Printable ASCII that UNOA does not have: a lowercase letter, a sign such as `#`. */
const OUTSIDE_UNOA = /[#$@[\\\]^_`a-z{|}~]/;

/**
 * The character set that answers an interchange: its own. One that says UNOA and has lowercase
 * letters in what the answer repeats (`CHARACTER_OUTSIDE_UNOA`) is answered in UNOB, which has them:
 * in UNOA its references could not be written, and the sender would not know its interchange.
 */
function setOf(summary: InterchangeSummary): CharacterSet {
  const set = summary.characterSet ?? "UNOA";
  if (set !== "UNOA") {
    return set;
  }
  const outside = (texts: readonly string[] | null) =>
    texts?.some((text) => OUTSIDE_UNOA.test(text)) === true;
  const named = ({ reference, sender, recipient }: GroupSummary | InterchangeSummary) =>
    outside([reference ?? ""]) || outside(sender) || outside(recipient);
  return named(summary) ||
    summary.groups.some(named) ||
    summary.messages.some((message) => outside([message.reference, ...message.identifier]))
    ? "UNOB"
    : "UNOA";
}

/** The options are the caller's: a reference that cannot be written, or a date that is not one, is refused. */
function checkOptions(
  options: ContrlOptions,
  set: CharacterSet,
  summary: InterchangeSummary,
): void {
  const { reference } = options;
  const bad =
    reference.length === 0 ||
    reference.length > MAX_REFERENCE ||
    findUnencodable(reference, set) !== -1 ||
    !writable(reference, summary.separators) ||
    new CharacterChecker(set, summary.separators).find(
      encodeText(reference, set),
      0,
      encodeText(reference, set).length,
    ) !== -1;
  if (bad) {
    throw new RangeError(
      `reference must be 1 to ${MAX_REFERENCE} characters that ${set} and the service characters allow, not ${JSON.stringify(reference)}`,
    );
  }
  if (options.now !== undefined && Number.isNaN(options.now.getTime())) {
    throw new RangeError("now must be a valid date");
  }
}

/**
 * The CONTRL for an interchange, as data to write with `serializeData`, or null when the interchange
 * gets none (see {@link NotAnswered}): no UNB says who sent it, or its UNB does not ask for an
 * acknowledgement (its element 0031 is not 1) and `always` is not set. What is taken from the
 * interchange answered (references, parties, identifiers) is copied as it was received, with "?" for
 * a character that the set of the CONTRL does not allow in data or cannot encode.
 */
export function contrlData(
  summary: InterchangeSummary,
  options: ContrlOptions,
): InterchangeData | null {
  if (notAnswered(summary, options.always) !== null) {
    return null;
  }
  const sender = summary.sender as readonly string[];
  const recipient = summary.recipient as readonly string[];
  const version = options.syntaxVersion ?? (summary.syntaxVersion === "4" ? "4" : "3");
  const set = options.characterSet ?? setOf(summary);
  checkOptions(options, set, summary);
  const [date, time] = dateAndTime(options.now ?? new Date(), version);
  const outcome = options.rejected === true ? "rejected" : outcomeOf(summary);
  const echo = echoer(set, summary.separators);
  const party = (parts: readonly string[]): string[] =>
    parts.slice(0, MOST_OF_PARTY.length).map((part, i) => echo(cut(part, MOST_OF_PARTY[i])));

  // The interchange: accepted, or rejected with the first thing that was wrong with it, if anything
  // was (a file not taken for a fault of another interchange, or of a message, rejects it as is). One
  // that asked for a receipt and has no fault gets that; a rejection is never hidden behind one.
  const receipt = summary.receiptRequest && options.always !== true && outcome === "accepted";
  const uci: SegmentData = {
    tag: "UCI",
    elements: [
      echo(cut(summary.reference as string, MAX_REFERENCE)),
      party(sender),
      party(recipient),
      ...(outcome !== "rejected"
        ? [receipt ? ACTION.received : ACTION.accepted]
        : summary.errorCount > 0 && summary.firstError !== null
          ? [ACTION.rejected, ...why(summary.firstError, "UCI", version)]
          : [ACTION.rejected, ...refusedHere(options, summary)]),
    ],
  };
  // Each group and message, unless the interchange itself is at fault; of a rejected interchange,
  // only those at fault, which say why.
  const refusal = (m: MessageSummary) =>
    options.rejected === true ? (options.refusedMessage?.(m) ?? null) : null;
  const said = new Map<number | null, SegmentData[]>();
  for (const m of summary.errorCount > 0 || receipt ? [] : answerable(summary)) {
    const refused = refusal(m);
    if (outcome !== "rejected" || m.errorCount > 0 || refused !== null) {
      const segments = said.get(m.group) ?? [];
      segments.push(...messageSegments(m, echo, version, refused));
      said.set(m.group, segments);
    }
  }
  const grouped = (group: GroupSummary, index: number): SegmentData[] => {
    const bad = group.errorCount > 0 ? group.firstError : null;
    // A group that is rejected takes its messages with it.
    const below = bad === null ? (said.get(index) ?? []) : [];
    if (outcome === "rejected" && bad === null && below.length === 0) {
      return [];
    }
    const action =
      bad !== null
        ? [ACTION.rejected, ...why(bad, "UCF", version)]
        : [outcome === "rejected" ? ACTION.rejected : ACTION.accepted];
    const reference = echo(cut(group.reference, MAX_REFERENCE));
    const parties = [party(group.sender ?? []), party(group.recipient ?? [])];
    return [{ tag: "UCF", elements: [reference, ...parties, ...action] }, ...below];
  };
  // Messages outside the groups of an interchange that has some are an error of the interchange,
  // unless a partner's rules let them through: they are then named before the groups.
  const messages =
    summary.errorCount > 0 || receipt
      ? []
      : [...(said.get(null) ?? []), ...summary.groups.flatMap(grouped)];
  const body: SegmentData[] = [
    {
      tag: "UNH",
      elements: ["1", version === "4" ? ["CONTRL", "4", "2", "UN"] : ["CONTRL", "D", "3", "UN"]],
    },
    uci,
    ...messages,
  ];
  return {
    segments: [
      {
        tag: "UNB",
        elements: [
          [set, version],
          party(recipient),
          party(sender),
          [date, time],
          options.reference,
          // 0035 is the eleventh element of UNB, and the reference the fifth: five empty between.
          ...(options.test === true || summary.testIndicator ? ["", "", "", "", "", "1"] : []),
        ],
      },
      ...body,
      { tag: "UNT", elements: [String(body.length + 1), "1"] },
      { tag: "UNZ", elements: ["1", options.reference] },
    ],
    separators: summary.separators,
    characterSet: set,
    una: true,
    lineBreak: options.lineBreak ?? "\n",
  };
}

/** The code of a receiver's refusal of an interchange whose syntax is right, if it has one. */
function refusedHere(options: ContrlOptions, summary: InterchangeSummary): string[] {
  const code = options.rejected === true ? (options.refusedInterchange?.(summary) ?? null) : null;
  return code === null ? [] : [code];
}

/** The CONTRL for an interchange as bytes, or null (see {@link contrlData}). */
export function contrl(summary: InterchangeSummary, options: ContrlOptions): Uint8Array | null {
  const data = contrlData(summary, options);
  // The values echoed were checked by the validation that read them, against another set maybe.
  return data === null ? null : serializeData(data, { checkCharacters: false });
}

export interface Acknowledged {
  readonly summary: InterchangeSummary;
  readonly outcome: AcknowledgementOutcome;
  /** The CONTRL; null when the interchange gets none, and `notAnswered` says why. */
  readonly contrl: Uint8Array | null;
  readonly notAnswered: NotAnswered | null;
}

export interface AcknowledgeOptions extends Omit<ContrlOptions, "reference"> {
  /**
   * The reference of the CONTRL for an interchange: a string for one, a function for several. The
   * function is called only for an interchange that will be answered, once.
   */
  readonly reference: string | ((summary: InterchangeSummary) => string);
  /** How to validate: registries, code lists, memory budget. */
  readonly validate?: Omit<ValidateOptions, "summary">;
}

export interface AcknowledgeResult {
  /** One for each interchange the file could be read into. */
  readonly interchanges: readonly Acknowledged[];
  /**
   * The validation. An empty `interchanges` and a report that is not valid and not complete mean
   * a file that could not be read at all (no CONTRL can be written: nobody is known to answer to).
   */
  readonly report: ValidationReport;
}

/** Validates a file and answers each interchange in it. The file is read once, a message at a time. */
export function acknowledge(bytes: Uint8Array, options: AcknowledgeOptions): AcknowledgeResult {
  const report = validate(bytes, { ...options.validate, summary: true });
  const { reference, validate: _validate, ...rest } = options;
  const interchanges = report.interchanges.map((summary): Acknowledged => {
    const outcome = options.rejected === true ? "rejected" : outcomeOf(summary);
    const why = notAnswered(summary, options.always);
    if (why !== null) {
      return { summary, outcome, contrl: null, notAnswered: why };
    }
    const own = typeof reference === "function" ? reference(summary) : reference;
    return {
      summary,
      outcome,
      contrl: contrl(summary, { ...rest, reference: own }),
      notAnswered: null,
    };
  });
  return { interchanges, report };
}

// --- Reading ------------------------------------------------------------------------------

export type AcknowledgementStatus = "accepted" | "rejected" | "received" | "unknown";

/** What a UCI or a UCM says about what it names. */
export interface ErrorReport {
  /** The syntax error code (0085); null for none. */
  readonly code: string | null;
  /** The tag of the service segment at fault. */
  readonly segment: string | null;
  /**
   * The data element at fault, in Libredi's numbering: 1 is the first data element after the tag,
   * and 0 the tag itself (the CONTRL counts the tag as 1, and this is one less).
   */
  readonly element: number | null;
  readonly component: number | null;
  /** The repetition of the data element, from the second (syntax version 4); null for none. */
  readonly repetition: number | null;
}

/** What a UCS and the UCDs after it say: a segment of the message, and the data elements at fault in it. */
export interface SegmentError {
  /** The position of the segment in the message, UNH being 1. */
  readonly position: number | null;
  /** The error that concerns the segment as a whole. */
  readonly code: string | null;
  readonly elements: readonly ElementError[];
}

/** What a UCD says: a data element of the segment of its UCS. */
export interface ElementError {
  readonly code: string | null;
  /** In Libredi's numbering, as in {@link ErrorReport}. */
  readonly element: number | null;
  readonly component: number | null;
  readonly repetition: number | null;
}

export interface MessageAcknowledgement extends ErrorReport {
  readonly reference: string;
  readonly identifier: readonly string[];
  readonly action: string;
  readonly status: AcknowledgementStatus;
  /** The reference of the group that it is in, by the UCF above it; null without one. */
  readonly group: string | null;
  /** The segments of the body that the CONTRL says are wrong (UCS and UCD). */
  readonly segmentErrors: readonly SegmentError[];
}

/** What a UCF says of a group: when it is rejected, so are its messages, named or not. */
export interface GroupAcknowledgement extends ErrorReport {
  readonly reference: string;
  readonly sender: readonly string[];
  readonly recipient: readonly string[];
  readonly action: string;
  readonly status: AcknowledgementStatus;
}

/** The answer to one interchange: what a UCI, and the UCFs and UCMs after it, say. */
export interface InterchangeAcknowledgement extends ErrorReport {
  readonly reference: string;
  readonly sender: readonly string[];
  readonly recipient: readonly string[];
  readonly action: string;
  readonly status: AcknowledgementStatus;
  readonly groups: readonly GroupAcknowledgement[];
  /** The messages that it names. One that is not named shares the fate of its group or interchange. */
  readonly messages: readonly MessageAcknowledgement[];
  /**
   * Accepted whole, in part, or rejected: from the action of the UCI, its UCFs and its UCMs. An
   * interchange that is only received (8), with a group or a message that is rejected, is rejected in
   * part. `unknown` when the action of the UCI, or of a UCF or a UCM that decides, is not 4, 7 or 8.
   */
  readonly outcome: AcknowledgementOutcome | "received" | "unknown";
}

const STATUS: Readonly<Record<string, AcknowledgementStatus>> = {
  "7": "accepted",
  "4": "rejected",
  "8": "received",
};

function statusOf(action: string): AcknowledgementStatus {
  return STATUS[action] ?? "unknown";
}

/** The value of a simple data element; "" when there is none. */
const keptText = (segment: Segment, element: number): string =>
  segment.excerpt(element, 1, MAX_KEPT_TEXT) ?? "";

/** The first components of a composite, as written: {@link MAX_PARTS} of them at most. */
function parts(segment: Segment, element: number): string[] {
  const out: string[] = [];
  for (let c = 1; c <= MAX_PARTS; c++) {
    const text = segment.excerpt(element, c, MAX_KEPT_TEXT);
    if (text === undefined) {
      break;
    }
    out.push(text);
  }
  return out;
}

function whole(text: string | undefined): number | null {
  const n = Number(text);
  return text !== undefined && text !== "" && Number.isInteger(n) && n > 0 ? n : null;
}

/** A data element position of S011, which counts the tag as 1, in Libredi's numbering (one less). */
function elementOf(text: string | undefined): number | null {
  const n = whole(text);
  return n === null ? null : n - 1;
}

function errorOf(segment: Segment, first: number): ErrorReport {
  const code = keptText(segment, first);
  const tag = keptText(segment, first + 1);
  return {
    code: code === "" ? null : code,
    segment: tag === "" ? null : tag,
    element: elementOf(segment.text(first + 2, 1)),
    component: whole(segment.excerpt(first + 2, 2, MAX_KEPT_TEXT)),
    repetition: whole(segment.excerpt(first + 2, 3, MAX_KEPT_TEXT)),
  };
}

export interface ContrlReading {
  /** The acknowledgements found, in file order. */
  readonly acknowledgements: readonly InterchangeAcknowledgement[];
  /**
   * The whole file was read, and all of it understood. False when it is damaged: what comes before
   * the damage is here, and after a message that is not whole (it has no UNT, or a UNT that counts
   * more segments), what follows it. False when the envelopes say that something is missing, or
   * cannot tell: no UNZ, a count or a reference that is wrong or not there, a segment outside the
   * messages, a message without a type. False too when a part of a CONTRL is about nothing: it has
   * no UCI, or a UCM comes before it, or a UCS before any UCM. What is missing or not understood
   * could be a rejection. Segments that no CONTRL has are passed over, and a file without a CONTRL is
   * complete.
   */
  readonly complete: boolean;
  /** What is wrong, first of all, and where; null when `complete`. */
  readonly stopped: TokenizeError | ParseError | null;
}

/**
 * The acknowledgements in the CONTRL messages of a file, in file order: one for each UCI, with the
 * UCF and UCM segments that follow it and the UCS and UCD segments under those. Other messages are
 * left alone. A file that is damaged does not throw: what was read before the damage is returned,
 * and `complete` is false. So it is for a file of more than 100,000 responses
 * (`TOO_MANY_ACKNOWLEDGEMENTS`). An acknowledgement that was not read to its end is not returned: it
 * might accept what the rest of it rejects.
 */
export function readContrl(bytes: Uint8Array, options: ParseOptions = {}): ContrlReading {
  const reader = new ResponseReader();
  const whole = new Wholeness();
  let stopped: TokenizeError | ParseError | null = null;
  try {
    for (const item of parseMessages(bytes, options).items()) {
      // Every message is read, whatever was wrong with one before it.
      const isWhole = whole.item(item);
      stopped ??= whole.found;
      if (isWhole && item.kind === "message") {
        const type = item.unh.excerpt(2, 1, MAX_KEPT_TEXT) ?? "";
        const wrong = type === "CONTRL" ? reader.read(item) : type === "" ? noType(item) : null;
        stopped ??= wrong;
      }
    }
  } catch (error) {
    if (!(error instanceof TokenizeError || error instanceof ParseError)) {
      throw error;
    }
    stopped ??= error;
  }
  whole.end(stopped === null);
  stopped ??= whole.found;
  return { acknowledgements: reader.found, complete: stopped === null, stopped };
}

/** It could be a CONTRL as well as anything else. */
function noType({ unh, interchange }: Message): ParseError {
  return new ParseError(
    ParseErrorCode.NotWhole,
    "The message that starts here has no type: it could be a CONTRL, and what it says is not read",
    {
      offset: unh.start,
      ...interchange.locate(unh.start),
      segment: unh.number,
      tag: unh.tag,
    },
  );
}

/** The issues of an envelope that say that a part of the file is missing, or not where it was. */
const NOT_WHOLE: ReadonlySet<IssueCode> = new Set<IssueCode>([
  "MISSING_ENVELOPE_SEGMENT",
  "UNEXPECTED_SEGMENT",
  // UNZ then counts the groups, and not the messages outside them.
  "GROUPS_AND_MESSAGES_MIXED",
  "UNT_COUNT_MISMATCH",
  "UNT_REFERENCE_MISMATCH",
  "UNE_COUNT_MISMATCH",
  "UNE_REFERENCE_MISMATCH",
  "UNZ_COUNT_MISMATCH",
  "UNZ_REFERENCE_MISMATCH",
]);

/** ... or that nobody can tell, since a closing segment lacks its count or its reference. */
const NOT_COUNTED: ReadonlySet<IssueCode> = new Set<IssueCode>([
  "MISSING_MANDATORY_ELEMENT",
  "INVALID_DATA_TYPE",
]);
const CLOSING: ReadonlySet<string | null> = new Set(["UNT", "UNE", "UNZ"]);

const isNotWhole = ({ code, tag }: IssueDraft): boolean =>
  NOT_WHOLE.has(code) || (NOT_COUNTED.has(code) && CLOSING.has(tag));

/**
 * Whether the file is whole, by its envelopes: one cut between two segments reads well to its end,
 * and the segment that rejects may have been after the cut.
 */
class Wholeness {
  /** What is wrong, first of all. */
  found: ParseError | null = null;
  /** The UNT of the message being read does not agree with it. */
  #wrongUnt = false;
  readonly #envelopes = new EnvelopeChecker({
    add: (draft, locate) => {
      const notWhole = isNotWhole(draft);
      this.#wrongUnt ||= notWhole && draft.tag === "UNT";
      if (this.found === null && notWhole) {
        const { offset, segment, tag } = draft;
        const detail = `${makeIssue(draft, locate).message} What the CONTRL says may not be all that it had to say`;
        const at = { offset, ...locate(offset), segment, tag };
        this.found = new ParseError(ParseErrorCode.NotWhole, detail, at);
      }
    },
  });

  /** Reads the next item, and says whether it is whole itself. */
  item(item: Message | Envelope): boolean {
    this.#wrongUnt = false;
    if (item.kind === "message") {
      this.#envelopes.message(item);
      return item.closed && !this.#wrongUnt;
    }
    this.#envelopes.envelope(item);
    return true;
  }

  end(complete: boolean): void {
    this.#envelopes.finish(complete);
  }
}

/** The segments of a CONTRL that say something of an interchange, or of a part of it. */
const RESPONSES: ReadonlySet<string> = new Set(["UCI", "UCF", "UCM", "UCS", "UCD"]);

/** What is said with nothing above to say it of: the UCI, or for a UCS or a UCD the UCM. */
function ofNothing({ start, number, tag }: Segment, message: Message, what: string): ParseError {
  return new ParseError(
    ParseErrorCode.ResponseOfNothing,
    `${what} does not say what it answers: no segment before it names the interchange, or the message`,
    { offset: start, ...message.interchange.locate(start), segment: number, tag },
  );
}

/** An acknowledgement while its segments are read: each segment adds to a list, and copies none. */
class ResponseReader {
  readonly found: InterchangeAcknowledgement[] = [];
  #head: InterchangeAcknowledgement | null = null;
  #groups: GroupAcknowledgement[] = [];
  #messages: MessageAcknowledgement[] = [];
  /** Where a UCS goes: the errors of the last UCM; null before the first. */
  #segmentErrors: SegmentError[] | null = null;
  /** Where a UCD goes: the data elements of the last UCS; null before the first of a UCM. */
  #elements: ElementError[] | null = null;
  #responses = 0;

  /** Reads a CONTRL message, and gives the error of a part of it that is about nothing. */
  read(message: Message): ParseError | null {
    let orphan: ParseError | null = null;
    const before = this.found.length;
    for (let i = 1; i < message.segmentCount; i++) {
      const segment = message.segment(i) as Segment;
      if (!this.#segment(segment, message)) {
        orphan ??= ofNothing(segment, message, `The ${segment.tag} segment here`);
      }
    }
    this.#close();
    if (this.found.length === before) {
      orphan ??= ofNothing(message.unh, message, "The CONTRL message that starts here");
    }
    return orphan;
  }

  #close(): void {
    if (this.#head !== null) {
      this.found.push(withOutcome(this.#head, this.#groups, this.#messages));
    }
    this.#head = null;
    this.#groups = [];
    this.#messages = [];
    this.#segmentErrors = null;
    this.#elements = null;
  }

  /** False when the segment says something of nothing: no segment above it says of what. */
  #segment(segment: Segment, message: Message): boolean {
    if (!RESPONSES.has(segment.tag)) {
      return true;
    }
    this.#count(segment, message);
    if (segment.tag === "UCI") {
      this.#close();
      this.#head = interchangeResponse(segment);
      return true;
    }
    if (this.#head === null) {
      return false;
    }
    switch (segment.tag) {
      case "UCF":
        this.#groups.push(groupResponse(segment));
        this.#segmentErrors = null;
        this.#elements = null;
        return true;
      case "UCM": {
        const segmentErrors: SegmentError[] = [];
        const group = this.#groups.at(-1)?.reference ?? null;
        this.#messages.push(messageResponse(segment, group, segmentErrors));
        this.#segmentErrors = segmentErrors;
        this.#elements = null;
        return true;
      }
      case "UCS": {
        const elements: ElementError[] = [];
        this.#elements = this.#segmentErrors === null ? null : elements;
        this.#segmentErrors?.push({
          position: whole(segment.text(1)),
          code: keptText(segment, 2) || null,
          elements,
        });
        return this.#segmentErrors !== null;
      }
      default:
        this.#elements?.push({
          code: keptText(segment, 1) || null,
          element: elementOf(segment.text(2, 1)),
          component: whole(segment.text(2, 2)),
          repetition: whole(segment.text(2, 3)),
        });
        return this.#elements !== null;
    }
  }

  #count(segment: Segment, message: Message): void {
    this.#responses++;
    if (this.#responses > MAX_RESPONSES) {
      throw new ParseError(
        ParseErrorCode.TooManyAcknowledgements,
        `The file holds more than ${MAX_RESPONSES} UCI, UCF, UCM, UCS and UCD segments, the most that are read of one file`,
        {
          offset: segment.start,
          ...message.interchange.locate(segment.start),
          segment: segment.number,
          tag: segment.tag,
        },
      );
    }
  }
}

/** UCF and UCI say the same things, in the same places: of a group, and of an interchange. */
function groupResponse(segment: Segment): GroupAcknowledgement {
  const action = keptText(segment, 4);
  return {
    reference: keptText(segment, 1),
    sender: parts(segment, 2),
    recipient: parts(segment, 3),
    action,
    status: statusOf(action),
    ...errorOf(segment, 5),
  };
}

const interchangeResponse = (uci: Segment): InterchangeAcknowledgement => ({
  ...groupResponse(uci),
  groups: [],
  messages: [],
  outcome: "unknown",
});

function messageResponse(
  ucm: Segment,
  group: string | null,
  segmentErrors: SegmentError[],
): MessageAcknowledgement {
  const action = keptText(ucm, 3);
  return {
    reference: keptText(ucm, 1),
    identifier: parts(ucm, 2),
    action,
    status: statusOf(action),
    group,
    segmentErrors,
    ...errorOf(ucm, 4),
  };
}

function withOutcome(
  head: InterchangeAcknowledgement,
  groups: GroupAcknowledgement[],
  messages: MessageAcknowledgement[],
): InterchangeAcknowledgement {
  let outcome: InterchangeAcknowledgement["outcome"] = head.status;
  // A rejected or an unknown interchange is that, whatever is said of its groups and messages.
  if (head.status === "accepted" || head.status === "received") {
    const any = (wanted: AcknowledgementStatus) =>
      groups.some(({ status }) => status === wanted) ||
      messages.some(({ status }) => status === wanted);
    if (any("rejected")) {
      outcome = "partially_rejected";
    } else if (any("unknown")) {
      outcome = "unknown";
    }
  }
  return { ...head, groups, messages, outcome };
}

// --- Correlation --------------------------------------------------------------------------

/** What is kept of an interchange that was sent, to recognise its acknowledgement. */
export interface SentInterchange {
  /** The interchange control reference of its UNB. */
  readonly reference: string;
  /** Identification of its sender and of its recipient (the first component of S002 and S003). */
  readonly sender: string;
  readonly recipient: string;
  /** Their qualifiers (the second component), compared when both the CONTRL and this give one. */
  readonly senderQualifier?: string;
  readonly recipientQualifier?: string;
  /** The message reference numbers of its messages, if they are known. */
  readonly messages?: readonly string[];
}

/** The part of a summary to keep about an interchange that was sent. */
export function sentFrom(summary: InterchangeSummary): SentInterchange | null {
  const { reference, sender, recipient } = summary;
  if (reference === null || sender?.[0] === undefined || recipient?.[0] === undefined) {
    return null;
  }
  return {
    reference,
    sender: sender[0],
    recipient: recipient[0],
    ...(sender[1] === undefined ? {} : { senderQualifier: sender[1] }),
    ...(recipient[1] === undefined ? {} : { recipientQualifier: recipient[1] }),
    messages: summary.messages.map((message) => message.reference),
  };
}

export type CorrelationProblem =
  /** No interchange that was sent has this reference. */
  | "UNKNOWN_INTERCHANGE"
  /** The reference is that of an interchange sent, but its sender or recipient is not. */
  | "PARTIES_DIFFER"
  /** The interchange sent was already acknowledged by an earlier acknowledgement. */
  | "DUPLICATE_ACKNOWLEDGEMENT"
  /** The CONTRL names a message that the interchange did not have. */
  | "UNKNOWN_MESSAGE";

export interface Correlation {
  readonly acknowledgement: InterchangeAcknowledgement;
  /** The interchange that was sent, if the reference and the parties match one. */
  readonly sent: SentInterchange | null;
  readonly problems: readonly CorrelationProblem[];
}

export interface CorrelationResult {
  readonly correlations: readonly Correlation[];
  /** The interchanges that were sent and that no acknowledgement accepted or rejected. */
  readonly pending: readonly SentInterchange[];
}

function sameParty(id: string, qualifier: string | undefined, written: readonly string[]): boolean {
  const [writtenId, writtenQualifier] = written;
  return (
    writtenId !== undefined &&
    writtenId !== "" &&
    writtenId === id &&
    (qualifier === undefined || writtenQualifier === undefined || writtenQualifier === qualifier)
  );
}

/**
 * The interchanges sent under one reference, from one party to another, with the same qualifiers, in
 * the order they were sent: an acknowledgement fits all of them or none.
 */
class SentAlike {
  readonly #like: SentInterchange;
  readonly #sent: { readonly one: SentInterchange; readonly at: number }[] = [];
  #next = 0;

  constructor(like: SentInterchange) {
    this.#like = like;
  }

  add(one: SentInterchange, at: number): void {
    this.#sent.push({ one, at });
  }

  fits({ sender, recipient }: InterchangeAcknowledgement): boolean {
    const like = this.#like;
    return (
      sameParty(like.sender, like.senderQualifier, sender) &&
      sameParty(like.recipient, like.recipientQualifier, recipient)
    );
  }

  last(): SentInterchange | undefined {
    return this.#sent.at(-1)?.one;
  }

  /** The first that no acknowledgement has matched; one that is listed twice is matched once. */
  open(matched: ReadonlySet<SentInterchange>): { one: SentInterchange; at: number } | undefined {
    while (this.#next < this.#sent.length && matched.has(this.#sent[this.#next]?.one as never)) {
      this.#next++;
    }
    return this.#sent[this.#next];
  }
}

/** One key for the three: JSON, so that no value can run into the next. */
const nameOf = (reference: string, sender: string, recipient: string): string =>
  JSON.stringify([reference, sender, recipient]);

/**
 * Matches acknowledgements with the interchanges that were sent, by reference and parties. Each
 * sent interchange is matched once; a second acknowledgement of it is a problem, and what no
 * acknowledgement names is `pending`. One that only says that the interchange was received may come
 * before the one that says what became of it, or after, and takes the place of neither.
 */
export function correlate(
  acknowledgements: readonly InterchangeAcknowledgement[],
  sent: readonly SentInterchange[],
): CorrelationResult {
  // By reference and parties, then by qualifiers, so that an acknowledgement looks at what it can
  // name, and not at every interchange of a reference that senders use again and again.
  const references = new Set<string>();
  const byName = new Map<string, Map<string, SentAlike>>();
  sent.forEach((one, at) => {
    references.add(one.reference);
    const name = nameOf(one.reference, one.sender, one.recipient);
    const groups = byName.get(name) ?? new Map<string, SentAlike>();
    byName.set(name, groups);
    const qualifiers = JSON.stringify([one.senderQualifier, one.recipientQualifier]);
    const alike = groups.get(qualifiers) ?? new SentAlike(one);
    groups.set(qualifiers, alike);
    alike.add(one, at);
  });
  const matched = new Set<SentInterchange>();
  const correlations = acknowledgements.map((acknowledgement): Correlation => {
    const { reference, sender, recipient } = acknowledgement;
    const groups = byName.get(nameOf(reference, sender[0] ?? "", recipient[0] ?? ""));
    const fitting = [...(groups?.values() ?? [])].filter((alike) => alike.fits(acknowledgement));
    const { outcome } = acknowledgement;
    // Neither a receipt nor an action that nobody knows is an answer: the interchange waits for one.
    const answers = outcome !== "received" && outcome !== "unknown";
    const [open] = fitting
      .map((alike) => alike.open(matched))
      .filter((first) => first !== undefined)
      .sort((a, b) => a.at - b.at);
    if (open !== undefined) {
      if (answers) {
        matched.add(open.one);
      }
      const problems = messageProblems(acknowledgement, open.one);
      return { acknowledgement, sent: open.one, problems };
    }
    const last = outcome === "received" ? fitting.at(-1)?.last() : undefined;
    if (last !== undefined) {
      return { acknowledgement, sent: last, problems: [] };
    }
    const problem =
      fitting.length > 0
        ? "DUPLICATE_ACKNOWLEDGEMENT"
        : references.has(reference)
          ? "PARTIES_DIFFER"
          : "UNKNOWN_INTERCHANGE";
    return { acknowledgement, sent: null, problems: [problem] };
  });
  return { correlations, pending: sent.filter((candidate) => !matched.has(candidate)) };
}

function messageProblems(
  acknowledgement: InterchangeAcknowledgement,
  sent: SentInterchange,
): CorrelationProblem[] {
  const problems: CorrelationProblem[] = [];
  const known = sent.messages;
  if (known === undefined) {
    return problems;
  }
  // A message that is not named is no problem: it shares the fate of the interchange.
  const knownSet = new Set(known);
  if (acknowledgement.messages.some((message) => !knownSet.has(message.reference))) {
    problems.push("UNKNOWN_MESSAGE");
  }
  return problems;
}
