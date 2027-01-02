import type { CharacterSet } from "./charset.ts";
import type { IssueCode, IssueDraft } from "./issues.ts";
import { MAX_KEPT_TEXT, MAX_PARTS } from "./limits.ts";
import { DEFAULT_SEPARATORS, type Separators } from "./separators.ts";
import type { Envelope, Message, MessageInterchange, Segment } from "./tree.ts";
import type { InterchangeInfo, Position, Span } from "./types.ts";

/*
 * What a validation found, interchange by interchange and message by message: for the caller that
 * answers a file (a CONTRL says, for each interchange and each message, whether it was accepted).
 * It is kept only when asked for (`summary: true`), since it costs a record for every message.
 */

/** The first error of an interchange or a message, where it was. */
export interface ErrorNote {
  readonly code: IssueCode;
  /** The segment number in the interchange (UNB is 1); 0 when there is none. */
  readonly segment: number;
  readonly tag: string | null;
  readonly element: number | null;
  readonly component: number | null;
  /** The repetition of the element, from the second; null for the element itself. */
  readonly repetition: number | null;
  /** For a segment that occurs too often: it opens a group of segments, which does. */
  readonly group: boolean;
  /** Offset in the file of the byte at fault. */
  readonly offset: number;
}

export interface MessageSummary {
  /** The message reference number (UNH, first element). This, as every text here, has 100 characters at most. */
  readonly reference: string;
  /** The message identifier as written: type, version, release, agency, association code. */
  readonly identifier: readonly string[];
  /** The number in the interchange of its UNH segment. */
  readonly firstSegment: number;
  /** The group that holds it: its index in `groups` of the interchange, null for none. */
  readonly group: number | null;
  /** Offsets of the first byte of the message, and of the one after its UNT (end excluded). */
  readonly start: number;
  readonly end: number;
  /** Errors found in the message, all of them, and the first. */
  readonly errorCount: number;
  readonly firstError: ErrorNote | null;
}

/** A group (UNG to UNE), and the errors of these two segments. */
export interface GroupSummary {
  /** The group reference number (UNG, fifth element), and its parties as the components written. */
  readonly reference: string;
  readonly sender: readonly string[] | null;
  readonly recipient: readonly string[] | null;
  /** The number in the interchange of its UNG segment. */
  readonly firstSegment: number;
  readonly errorCount: number;
  readonly firstError: ErrorNote | null;
}

export interface InterchangeSummary {
  /** Which interchange of the file, from 0. */
  readonly index: number;
  /** The interchange control reference (UNB, fifth element); null without a UNB. */
  readonly reference: string | null;
  /** The sender and the recipient of UNB, as the components written. */
  readonly sender: readonly string[] | null;
  readonly recipient: readonly string[] | null;
  readonly syntaxIdentifier: string | null;
  readonly syntaxVersion: string | null;
  readonly characterSet: CharacterSet | null;
  readonly separators: Separators;
  /** The interchange had a UNA string. */
  readonly una: boolean;
  /** UNB asks for an acknowledgement: its element 0031 is 1. */
  readonly acknowledgementRequest: boolean;
  /** UNB asks to be told that the interchange was received, and no more: its element 0031 is 2. */
  readonly receiptRequest: boolean;
  /**
   * UNB says that the interchange is a test, of whatever kind: its element 0035 is 1 to 5, or T. Its
   * messages are not to be processed as real ones.
   */
  readonly testIndicator: boolean;
  readonly start: number;
  readonly end: number;
  /** The interchange was read to its UNZ. False for one that is cut off or has no UNZ. */
  readonly closed: boolean;
  readonly groups: readonly GroupSummary[];
  readonly messages: readonly MessageSummary[];
  /**
   * Errors in the interchange as a whole (its UNA, UNB and UNZ, the file), all of them, and the
   * first. Those of a UNG or a UNE are its group's.
   */
  readonly errorCount: number;
  readonly firstError: ErrorNote | null;
}

/**
 * What says that an interchange is a test, in element 0035 of UNB: 1, or one of the kinds of syntax
 * version 4 (2 to 5). A T can only mean one; another letter, such as the P of production that other
 * standards have, does not.
 */
const TEST = /^[1-5T]$/;

interface Counting {
  errorCount: number;
  firstError: ErrorNote | null;
}
type MessageRecord = { -readonly [K in keyof MessageSummary]: MessageSummary[K] } & Counting;
type GroupRecord = { -readonly [K in keyof GroupSummary]: GroupSummary[K] } & Counting;
type InterchangeRecord = { -readonly [K in keyof InterchangeSummary]: InterchangeSummary[K] } & {
  groups: GroupRecord[];
  messages: MessageRecord[];
};

const components = (segment: Segment, element: number): string[] | null => {
  const out: string[] = [];
  for (let c = 1; c <= MAX_PARTS; c++) {
    const text = segment.excerpt(element, c, MAX_KEPT_TEXT);
    if (text === undefined) {
      break;
    }
    out.push(text);
  }
  while (out.length > 0 && out[out.length - 1] === "") {
    out.pop();
  }
  return out.length === 0 ? null : out;
};

/** Collects the summary while the file is read. */
export class Summaries {
  readonly list: InterchangeRecord[] = [];
  /** Interchanges and messages recorded: what the memory of a summary depends on. */
  records = 0;
  #interchange: InterchangeRecord | null = null;
  #target: Counting | null = null;
  /** Issues found in values since the last item was handed out: they belong to that item. */
  #pending: Counting = { errorCount: 0, firstError: null };
  /** Those of them found in a UNG or a UNE, by the number of the segment: they belong to its group. */
  readonly #pendingInGroups = new Map<number, Counting>();
  /** The group being read: its index in the interchange. */
  #group: number | null = null;

  /** An issue found in a value, as it is read. */
  pending(code: IssueCode, position: Position, offset: number): void {
    const { segment, tag, element, component } = position;
    let pending = this.#pending;
    if (tag === "UNG" || tag === "UNE") {
      pending = this.#pendingInGroups.get(segment) ?? { errorCount: 0, firstError: null };
      this.#pendingInGroups.set(segment, pending);
    }
    const note = { code, segment, tag, element, component, repetition: null, group: false, offset };
    this.#count(pending, note);
  }

  /** How many records the next item adds: one for a message, and one for a new interchange. */
  adds(item: Message | Envelope): number {
    const known = this.#interchange?.index === item.interchange.index;
    const own =
      item.kind === "message" ? 1 : item.segments.filter((segment) => segment.tag === "UNG").length;
    return own + (known ? 0 : 1);
  }

  /** The next item of the file: a message or the segments between messages. */
  begin(item: Message | Envelope): void {
    const interchange = this.#enter(item.interchange, item);
    if (item.kind === "message") {
      const unh = item.unh;
      const record: MessageRecord = {
        reference: unh.excerpt(1, 1, MAX_KEPT_TEXT) ?? "",
        identifier: components(unh, 2) ?? [],
        firstSegment: unh.number,
        group: this.#group,
        start: item.start,
        end: item.end,
        errorCount: 0,
        firstError: null,
      };
      interchange.messages.push(record);
      this.records++;
      this.#target = record;
    } else {
      this.#target = interchange;
      for (const segment of item.segments) {
        this.#envelopeSegment(interchange, segment);
      }
    }
    interchange.end = Math.max(interchange.end, item.end);
    this.#drain();
  }

  /** An interchange that is only a UNA string: nobody is known to have sent it. */
  lone(interchange: InterchangeInfo, una: Span): void {
    this.#unreadable(una.start, una.end, interchange.separators, true);
  }

  /** What a segment between messages opens or closes, with the issues found in its values. */
  #envelopeSegment(interchange: InterchangeRecord, segment: Segment): void {
    const { tag } = segment;
    if (tag === "UNG") {
      this.#group = interchange.groups.length;
      interchange.groups.push({
        reference: segment.excerpt(5, 1, MAX_KEPT_TEXT) ?? "",
        sender: components(segment, 2),
        recipient: components(segment, 3),
        firstSegment: segment.number,
        errorCount: 0,
        firstError: null,
      });
      this.records++;
    } else if (tag === "UNZ") {
      interchange.closed = true;
      this.#group = null;
    }
    const pending = this.#pendingInGroups.get(segment.number);
    if (pending !== undefined) {
      this.#pendingInGroups.delete(segment.number);
      const group = this.#group === null ? undefined : interchange.groups[this.#group];
      this.#merge(group ?? interchange, pending);
    }
    if (tag === "UNE") {
      this.#group = null;
    }
  }

  /** The last group that starts at a segment or before it. */
  #groupOf(interchange: InterchangeRecord, segment: number): GroupRecord | null {
    for (let i = interchange.groups.length - 1; i >= 0; i--) {
      const group = interchange.groups[i] as GroupRecord;
      if (group.firstSegment <= segment) {
        return group;
      }
    }
    return null;
  }

  /** An issue of the checkers: it belongs to what is being checked, or to what it says. */
  note(draft: IssueDraft): void {
    const note = this.#noteOf(draft);
    // A missing UNT is found when the segment after the message arrives, and a missing UNE, UNZ
    // or UNB when the interchange is over: they say whom they are about.
    const about = this.#about(draft, note);
    this.#count(about ?? this.#target, note);
  }

  /**
   * The error that stopped the reading of the file. It belongs to the interchange being read, which
   * the file does not finish; if the last interchange was complete, it is a new one that could not
   * be read, and has no record of what it was.
   */
  stop(draft: IssueDraft): void {
    let owner = this.#interchange;
    if (owner === null || owner.closed) {
      owner = this.#unreadable(draft.offset);
    }
    this.#count(owner, this.#noteOf(draft));
  }

  /** The end of the file: what is left over belongs to the last interchange. */
  finish(): void {
    this.#target = this.#interchange;
    this.#drain();
  }

  // --- Inside -----------------------------------------------------------------------------

  #noteOf(draft: IssueDraft): ErrorNote {
    // A segment that is missing is the one at fault: its tag is what the answer should say.
    const missing =
      draft.code === "MISSING_ENVELOPE_SEGMENT" || draft.code === "MISSING_MANDATORY_SEGMENT";
    return {
      code: draft.code,
      segment: draft.segment,
      tag: missing ? (draft.expected ?? draft.tag) : draft.tag,
      element: draft.element ?? null,
      component: draft.component ?? null,
      repetition: draft.repetition ?? null,
      group: draft.group === true,
      offset: draft.offset,
    };
  }

  /** An interchange that could not be read at all: it is only known to have been there. */
  #unreadable(
    start: number,
    end: number = start,
    separators: Separators = DEFAULT_SEPARATORS,
    una = false,
  ): InterchangeRecord {
    const record: InterchangeRecord = {
      index: (this.#interchange?.index ?? -1) + 1,
      reference: null,
      sender: null,
      recipient: null,
      syntaxIdentifier: null,
      syntaxVersion: null,
      characterSet: null,
      separators,
      una,
      acknowledgementRequest: false,
      receiptRequest: false,
      testIndicator: false,
      groups: [],
      start,
      end,
      closed: false,
      messages: [],
      errorCount: 0,
      firstError: null,
    };
    this.list.push(record);
    this.records++;
    this.#interchange = record;
    this.#target = record;
    return record;
  }

  #enter(interchange: MessageInterchange, item: Message | Envelope): InterchangeRecord {
    const current = this.#interchange;
    if (current !== null && current.index === interchange.index) {
      return current;
    }
    const unb = interchange.unb;
    const record: InterchangeRecord = {
      index: interchange.index,
      reference: unb?.excerpt(5, 1, MAX_KEPT_TEXT) ?? null,
      sender: unb === null ? null : components(unb, 2),
      recipient: unb === null ? null : components(unb, 3),
      syntaxIdentifier: interchange.syntaxIdentifier,
      syntaxVersion: interchange.syntaxVersion,
      characterSet: interchange.characterSet,
      separators: interchange.separators,
      una: interchange.una !== null,
      acknowledgementRequest: unb?.excerpt(9, 1, MAX_KEPT_TEXT) === "1",
      receiptRequest: unb?.excerpt(9, 1, MAX_KEPT_TEXT) === "2",
      testIndicator: TEST.test(unb?.excerpt(11, 1, MAX_KEPT_TEXT) ?? ""),
      groups: [],
      start: interchange.una?.start ?? item.start,
      end: item.end,
      closed: false,
      messages: [],
      errorCount: 0,
      firstError: null,
    };
    this.list.push(record);
    this.records++;
    this.#interchange = record;
    this.#group = null;
    return record;
  }

  #about(draft: IssueDraft, note: ErrorNote): Counting | null {
    if (draft.code === "GROUPS_AND_MESSAGES_MIXED") {
      return this.#interchange; // found at a message, or a group, that has no fault of its own
    }
    if (draft.code !== "MISSING_ENVELOPE_SEGMENT") {
      // The data, the counts and the references of a group, and a group that is empty. A UNE that
      // closes nothing is in no group.
      const inGroup =
        draft.code !== "UNEXPECTED_SEGMENT" && (note.tag === "UNG" || note.tag === "UNE");
      return inGroup && this.#interchange !== null
        ? this.#groupOf(this.#interchange, draft.segment)
        : null;
    }
    // A missing UNB is found at the first message of the interchange, which is where it starts; the
    // others at the end of the interchange they close, which may be where the next one starts.
    const header = draft.expected === "UNB";
    // It is about the last interchange that started before it, or in front of it: the end of the
    // list is where to look, and only a few records are ever passed over.
    let owner: InterchangeRecord | null = null;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const record = this.list[i] as InterchangeRecord;
      if (header ? record.start <= draft.offset : record.start < draft.offset) {
        owner = record;
        break;
      }
    }
    if (owner !== null && draft.expected === "UNE") {
      // Of the group before the segment found in its place, which may be the UNG of the next one.
      return this.#groupOf(owner, draft.segment - 1) ?? owner;
    }
    if (owner === null || draft.expected !== "UNT") {
      return owner;
    }
    // The message that has no UNT is the last one that started before the segment that follows it.
    for (let i = owner.messages.length - 1; i >= 0; i--) {
      const message = owner.messages[i] as MessageRecord;
      if (message.start < draft.offset) {
        return message;
      }
    }
    return owner;
  }

  #drain(): void {
    // A UNG or a UNE that no item holds: the file stopped in it, and so did its interchange.
    for (const pending of this.#pendingInGroups.values()) {
      this.#merge(this.#pending, pending);
    }
    this.#pendingInGroups.clear();
    if (this.#pending.errorCount > 0 && this.#target !== null) {
      this.#merge(this.#target, this.#pending);
    }
    this.#pending = { errorCount: 0, firstError: null };
  }

  #merge(target: Counting, { errorCount, firstError }: Counting): void {
    target.errorCount += errorCount;
    this.#first(target, firstError);
  }

  #count(target: Counting | null, note: ErrorNote): void {
    if (target !== null) {
      target.errorCount++;
      this.#first(target, note);
    }
  }

  /** The first error is the one nearest the start of the file, whoever found it first. */
  #first(target: Counting, note: ErrorNote | null): void {
    if (note !== null && (target.firstError === null || note.offset < target.firstError.offset)) {
      target.firstError = note;
    }
  }
}
