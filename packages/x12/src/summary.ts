import type { Delimiters } from "./delimiters.ts";
import type { Encoding } from "./encoding.ts";
import type { EnvelopeListener } from "./envelope.ts";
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
  /** The segment at fault, and the element of it. */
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

export interface TransactionSetSummary extends Faults {
  /** The first three elements of ST; empty when they are not there. */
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
  /** Elements 1, 2, 3, 6, 7 and 8 of GS. */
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
   * The file has more than 500,000 groups and transaction sets, and `groups` does not hold the ones of this
   * interchange after that. Their errors are still counted, in the group or the interchange they are in.
   */
  readonly truncated: boolean;
  readonly groups: readonly GroupSummary[];
}

/**
 * Most groups and transaction sets kept of a file. One takes 150 bytes of memory, and can be 6 bytes of a
 * file: without a limit, a small file that is made for it would fill the memory.
 */
export const MAX_RECORDS = 500_000;
/** Most codes kept of what is wrong with something as a whole. */
const MAX_CODES = 20;
/** Most errors kept with their place: in a transaction set, and in a file. */
const MAX_DETAILS = 100;
const MAX_DETAILS_IN_FILE = 100_000;
/** Most characters kept of an element of the envelope: a file can put a megabyte in one. */
const MAX_FACT = 80;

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

/** Element `n` of an envelope segment, as text. */
const fact = (segment: Segment | null, n: number): string =>
  (segment?.element(n)?.text() ?? "").slice(0, MAX_FACT);

/** Listens to the envelope checker and to the issues, and files each error where it belongs. */
export class Summaries implements EnvelopeListener {
  readonly list: InterchangeSummary[] = [];
  #interchange: OpenInterchange | null = null;
  #group: OpenGroup | null = null;
  #set: OpenSet | null = null;
  #details = 0;
  #records = 0;

  openInterchange(isa: Segment): void {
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
    this.#group = null;
    this.#set = null;
    this.list.push(this.#interchange);
  }

  /** Whether there is room for one more; what it would have held is then told of what it is in. */
  #hasRoom(): boolean {
    if (this.#records < MAX_RECORDS) {
      this.#records++;
      return true;
    }
    if (this.#interchange !== null) {
      this.#interchange.truncated = true;
    }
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
