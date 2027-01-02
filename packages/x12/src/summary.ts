import type { Delimiters } from "./delimiters.ts";
import { decode, type Encoding } from "./encoding.ts";
import { type EnvelopeListener, MAX_ENVELOPE_VALUE } from "./envelope.ts";
import { ISSUE_CATALOGUE, type IssueCode, type IssueDraft } from "./issues.ts";
import type { InterchangeHeader, Segment } from "./segments.ts";

/*
 * What a validation found, by interchange, group and transaction set: what an acknowledgement says. One
 * small record for each, and the first errors of each, so that the memory follows the number of
 * transaction sets and not the number of errors.
 */

/** An error as an acknowledgement tells it. Positions in a segment count from 1. */
export interface ErrorRecord {
  readonly code: IssueCode;
  /** What is at fault: the segment, or something in it. */
  readonly level: "segment" | "element";
  /** For a segment that is missing, its tag. */
  readonly tag: string;
  /** Number of the segment in its transaction set, ST being 1. */
  readonly position: number;
  readonly loop: string | null;
  readonly element: number | null;
  readonly component: number | null;
  readonly repetition: number | null;
  /** The identifier of the element in the schema. */
  readonly elementId: string | null;
}

/** What is wrong with something as a whole: how many errors, and the codes of the first ones. */
interface Faults {
  readonly errorCount: number;
  /** Each code once, in the order they were found. */
  readonly errors: readonly IssueCode[];
}

/** Its `errors` are those of ST, of SE and of the count; what is wrong inside it is in `details`. */
export interface TransactionSetSummary extends Faults {
  /** A schema describes it, and it was checked. False says that nobody looked at what is inside it. */
  readonly checked: boolean;
  /**
   * The first three elements of ST, at most 80 characters of each (more is an error); empty when they are
   * not there.
   */
  readonly type: string;
  readonly controlNumber: string;
  readonly convention: string;
  /**
   * The errors inside it, as the segments and elements they are in: the first 100, and 100,000 in all the
   * transaction sets of a file. `errorCount` counts them all.
   */
  readonly details: readonly ErrorRecord[];
  /** How many errors there are inside it, those that are not in `details` included. */
  readonly detailCount: number;
}

export interface GroupSummary extends Faults {
  /** False for the transaction sets that are in no group: nothing else is known of them then. */
  readonly opened: boolean;
  /** Elements 1, 2, 3, 6, 7 and 8 of GS, at most 80 characters of each. */
  readonly type: string;
  readonly sender: string;
  readonly receiver: string;
  readonly controlNumber: string;
  readonly agency: string;
  readonly version: string;
  /** The transaction sets that GE counts, as written; empty without a GE. */
  readonly declaredCount: string;
  readonly transactionSets: readonly TransactionSetSummary[];
}

export interface InterchangeSummary extends Faults {
  readonly index: number;
  readonly header: InterchangeHeader;
  readonly delimiters: Delimiters;
  readonly encoding: Encoding;
  /**
   * The file has more than 100,000 groups and transaction sets, and `groups` does not hold the ones of this
   * interchange after that. Their errors are still counted, in the group or the interchange they are in.
   */
  readonly truncated: boolean;
  readonly groups: readonly GroupSummary[];
}

/**
 * Most groups and transaction sets kept of a file. One takes 200 bytes of memory, and can be 6 bytes of a
 * file: without a limit, a small file that is made for it would fill the memory.
 */
export const MAX_RECORDS = 100_000;
/** Most interchanges kept of a file: one takes 2,000 bytes of memory, for 122 of the file. */
export const MAX_INTERCHANGES = 10_000;
/** Most codes kept of what is wrong with something as a whole. */
const MAX_CODES = 20;
/** Most errors kept with their place: in a transaction set, and in a file. */
const MAX_DETAILS = 100;
const MAX_DETAILS_IN_FILE = 100_000;

/**
 * The errors that can be found at each level, for an acknowledgement: a code given for another one would
 * never be written. What is wrong with an interchange is told of each of its groups.
 */
export const CODES_BY_LEVEL: Readonly<
  Record<"group" | "transactionSet" | "segment" | "element", ReadonlySet<IssueCode>>
> = {
  group: new Set<IssueCode>([
    "UNEXPECTED_END_OF_FILE",
    "INVALID_SEGMENT_TAG",
    "SEGMENT_TOO_LARGE",
    "INVALID_CHARACTER",
    "MISSING_ENVELOPE_SEGMENT",
    "UNEXPECTED_SEGMENT",
    "EMPTY_GROUP",
    "GE_COUNT_MISMATCH",
    "GE_CONTROL_NUMBER_MISMATCH",
    "IEA_COUNT_MISMATCH",
    "IEA_CONTROL_NUMBER_MISMATCH",
    "MISSING_MANDATORY_ELEMENT",
    "INVALID_DATA_TYPE",
    "VALUE_TOO_LONG",
  ]),
  transactionSet: new Set<IssueCode>([
    "INVALID_CHARACTER",
    "MISSING_ENVELOPE_SEGMENT",
    "SE_COUNT_MISMATCH",
    "SE_CONTROL_NUMBER_MISMATCH",
    "WRONG_GROUP",
    "TRANSACTION_SET_NOT_CHECKED",
    "MISSING_MANDATORY_ELEMENT",
    "INVALID_DATA_TYPE",
    "VALUE_TOO_LONG",
  ]),
  segment: new Set<IssueCode>([
    "MISSING_MANDATORY_SEGMENT",
    "TOO_MANY_REPETITIONS",
    "SEGMENT_OUT_OF_ORDER",
    "UNKNOWN_SEGMENT",
  ]),
  element: new Set<IssueCode>([
    "INVALID_CHARACTER",
    "MISSING_MANDATORY_ELEMENT",
    "INVALID_DATA_TYPE",
    "VALUE_TOO_LONG",
    "VALUE_TOO_SHORT",
    "UNEXPECTED_ELEMENT",
    "UNEXPECTED_COMPONENT",
    "ELEMENT_REPEATED_TOO_OFTEN",
    "ELEMENT_RULE_BROKEN",
    "UNKNOWN_CODE",
  ]),
};

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type OpenSet = Mutable<Omit<TransactionSetSummary, "errors" | "details">> & {
  readonly errors: IssueCode[];
  readonly details: ErrorRecord[];
  /** Number of its ST in the interchange. */
  readonly first: number;
};
type OpenGroup = Mutable<Omit<GroupSummary, "errors" | "transactionSets">> & {
  readonly errors: IssueCode[];
  readonly transactionSets: TransactionSetSummary[];
};
type OpenInterchange = Mutable<Omit<InterchangeSummary, "errors" | "groups">> & {
  readonly errors: IssueCode[];
  readonly groups: GroupSummary[];
};

const ENVELOPE: ReadonlySet<string> = new Set(["ISA", "GS", "ST", "SE", "GE", "IEA"]);

/** Element `n` of an envelope segment, as text, cut between two characters. */
function fact(segment: Segment | null, n: number): string {
  const element = segment?.element(n);
  if (segment === null || element === undefined) {
    return "";
  }
  // Only the bytes that are needed are decoded: a part of a text keeps the whole of it in memory.
  const { source, encoding } = segment.interchange;
  const end = Math.min(element.end, element.start + 4 * MAX_ENVELOPE_VALUE);
  const text = decode(source, element.start, end, encoding).slice(0, MAX_ENVELOPE_VALUE);
  return text.replace(/[\ud800-\udbff]$/, "");
}

/** Listens to the envelope checker and to the issues, and files each error where it belongs. */
export class Summaries implements EnvelopeListener {
  readonly list: InterchangeSummary[] = [];
  /** False when something of the file is not in the list, for want of room. */
  complete = true;
  #interchange: OpenInterchange | null = null;
  #group: OpenGroup | null = null;
  #set: OpenSet | null = null;
  #details = 0;
  #records = 0;

  openInterchange(isa: Segment): void {
    this.#group = null;
    this.#set = null;
    if (this.list.length === MAX_INTERCHANGES) {
      this.#interchange = null;
      this.complete = false;
      return;
    }
    const { index, header, delimiters, encoding } = isa.interchange;
    this.#interchange = {
      index,
      header,
      delimiters,
      encoding,
      truncated: false,
      errorCount: 0,
      errors: [],
      groups: [],
    };
    this.list.push(this.#interchange);
  }

  /** Whether there is room for one more; what it would have held is then told of what it is in. */
  #hasRoom(): boolean {
    if (this.#interchange === null) {
      return false;
    }
    if (this.#records < MAX_RECORDS) {
      this.#records++;
      return true;
    }
    this.#interchange.truncated = true;
    this.complete = false;
    return false;
  }

  openGroup(gs: Segment | null): void {
    if (!this.#hasRoom()) {
      this.#group = null;
      return;
    }
    this.#group = {
      opened: gs !== null,
      type: fact(gs, 1),
      sender: fact(gs, 2),
      receiver: fact(gs, 3),
      controlNumber: fact(gs, 6),
      agency: fact(gs, 7),
      version: fact(gs, 8),
      declaredCount: "",
      errorCount: 0,
      errors: [],
      transactionSets: [],
    };
    this.#interchange?.groups.push(this.#group);
  }

  openSet(st: Segment): void {
    if (!this.#hasRoom()) {
      this.#set = null;
      return;
    }
    this.#set = {
      first: st.number,
      checked: false,
      type: fact(st, 1),
      controlNumber: fact(st, 2),
      convention: fact(st, 3),
      errorCount: 0,
      errors: [],
      details: [],
      detailCount: 0,
    };
    this.#group?.transactionSets.push(this.#set);
  }

  /** A schema describes the transaction set that has just opened. */
  setIsChecked(): void {
    if (this.#set !== null) {
      this.#set.checked = true;
    }
  }

  closeSet(): void {
    this.#set = null;
  }

  closeGroup(ge: Segment | null): void {
    if (this.#group !== null) {
      this.#group.declaredCount = fact(ge, 1);
    }
    this.#group = null;
  }

  /** An error, which is about what is open now: see {@link EnvelopeListener}. */
  note(draft: IssueDraft): void {
    const set = this.#set;
    const info = ISSUE_CATALOGUE[draft.code];
    // What is missing at the end of a transaction set is found at its SE, and is not about it.
    const isEnvelope =
      (draft.layer ?? info.layer) === "envelope" ||
      (info.layer === "tokenizer" && ENVELOPE.has(draft.tag ?? ""));
    if (set !== null && !isEnvelope) {
      set.errorCount++;
      set.detailCount++;
      if (set.details.length < MAX_DETAILS && this.#details < MAX_DETAILS_IN_FILE) {
        this.#details++;
        set.details.push({
          code: draft.code,
          level: info.layer === "structure" ? "segment" : "element",
          tag: draft.missing?.tag ?? draft.tag ?? "",
          position: draft.segment - set.first + 1,
          loop: (draft.missing ?? draft).loop ?? null,
          element: draft.element ?? null,
          component: draft.component ?? null,
          repetition: draft.repetition ?? null,
          elementId: draft.id ?? null,
        });
      }
      return;
    }
    const about = this.#about(draft);
    if (about !== null) {
      about.errorCount++;
      if (about.errors.length < MAX_CODES && !about.errors.includes(draft.code)) {
        about.errors.push(draft.code);
      }
    }
  }

  /** The error that stopped the reader in an interchange: nothing that is open there is whole. */
  stop(code: IssueCode, index: number): void {
    const interchange = this.#interchange;
    if (interchange !== null && interchange.index === index) {
      interchange.errorCount++;
      interchange.errors.push(code);
    }
  }

  /** What an error of the envelope is about: the transaction set, the group or the interchange. */
  #about({
    code,
    tag,
    expected,
  }: IssueDraft): Mutable<Pick<OpenSet, "errorCount" | "errors">> | null {
    // A segment that is missing is found at another one, whose tag says nothing of what is at fault.
    const subject = code === "MISSING_ENVELOPE_SEGMENT" ? expected : tag;
    if (subject === "ST" || subject === "SE") {
      return this.#set ?? this.#group ?? this.#interchange;
    }
    return subject === "ISA" || subject === "IEA"
      ? this.#interchange
      : (this.#group ?? this.#interchange);
  }
}
