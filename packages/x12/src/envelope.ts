import { elementName, ISA_FIELDS } from "./delimiters.ts";
import { type IssueCode, type IssueDraft, shown } from "./issues.ts";
import { holdsDelimiter, type Interchange, type Segment } from "./segments.ts";

/*
 * Envelope validation: the segments that wrap the data, checked without a schema. ISA and IEA wrap an
 * interchange, GS and GE a group, ST and SE a transaction set. Each closing segment repeats the control
 * number of the one that opened, and counts what is in between.
 *
 * The checker reads the segments in file order and keeps a few numbers, and the control numbers of the
 * open group and interchange, up to a limit: its memory does not depend on the size of the file.
 */

/** Where a checker puts what it finds. */
export interface IssueSink {
  add(draft: IssueDraft, interchange: Interchange): void;
}

/** An element of an envelope segment that must have a value, and what the value must look like. */
interface Field {
  readonly element: number;
  readonly name: string;
  readonly pattern?: RegExp;
  /** The pattern in words. */
  readonly expected?: string;
}

const WHOLE_NUMBER = /^[0-9]+$/;
const number = { pattern: WHOLE_NUMBER, expected: "a whole number" } as const;

/** The elements of ISA whose value has a form; the widths are the reader's business. */
const ISA_PATTERNS: Readonly<Record<number, Pick<Field, "pattern" | "expected">>> = {
  9: { pattern: /^[0-9]{6}$/, expected: "a date of 6 digits" },
  10: { pattern: /^[0-9]{4}$/, expected: "a time of 4 digits" },
  13: { pattern: /^[0-9]{9}$/, expected: "a number of 9 digits" },
};

const FIELDS: Readonly<Record<string, readonly Field[]>> = {
  ISA: ISA_FIELDS.flatMap(({ name, optional }, i) =>
    optional === true ? [] : [{ element: i + 1, name, ...ISA_PATTERNS[i + 1] }],
  ),
  GS: [
    { element: 1, name: "the kind of group" },
    { element: 2, name: "the sending application" },
    { element: 3, name: "the receiving application" },
    {
      element: 4,
      name: "the date",
      pattern: /^([0-9]{2})?[0-9]{6}$/,
      expected: "a date of 6 or 8 digits",
    },
    { element: 5, name: "the time", pattern: /^[0-9]{4,8}$/, expected: "a time of 4 to 8 digits" },
    { element: 6, name: "the group control number", ...number },
    { element: 7, name: "who publishes the version" },
    { element: 8, name: "the version of the data" },
  ],
  ST: [
    { element: 1, name: "the kind of transaction set" },
    { element: 2, name: "the transaction set control number" },
  ],
  SE: [
    { element: 1, name: "the number of segments", ...number },
    { element: 2, name: "the transaction set control number" },
  ],
  GE: [
    { element: 1, name: "the number of transaction sets", ...number },
    { element: 2, name: "the group control number", ...number },
  ],
  IEA: [
    { element: 1, name: "the number of groups", ...number },
    { element: 2, name: "the interchange control number", ...number },
  ],
};

/** Most control numbers remembered in a group, and in an interchange, and most characters of one. */
const MAX_REMEMBERED = 100_000;
const MAX_REMEMBERED_LENGTH = 32;

interface Group {
  /** Null when the group was opened by a transaction set, its GS being missing. */
  readonly gs: Segment | null;
  sets: number;
  readonly numbers: Set<string>;
}

interface State {
  readonly interchange: Interchange;
  groups: number;
  readonly groupNumbers: Set<string>;
  group: Group | null;
  /** The ST of the open transaction set, and the number of segments since, ST included. */
  st: Segment | null;
  setSegments: number;
  /** A TA1 stood before the first group: the interchange is not empty without one. */
  answers: boolean;
  /** The last segment seen: what is missing when the file ends belongs after it. */
  last: Segment;
}

export class EnvelopeChecker {
  readonly #sink: IssueSink;
  #state: State | null = null;

  constructor(sink: IssueSink) {
    this.#sink = sink;
  }

  /** The next segment of the file. */
  feed(segment: Segment): void {
    const { tag } = segment;
    if (tag === "ISA") {
      this.#endOfInterchange();
      this.#open(segment);
      return;
    }
    // The reader starts every interchange with its ISA, and gives nothing after IEA but another ISA.
    const state = this.#state as State;
    state.last = segment;
    switch (tag) {
      case "GS":
        this.#closeOpen(state, segment, true);
        this.#openGroup(state, segment);
        break;
      case "ST":
        this.#closeOpen(state, segment, false);
        this.#openSet(state, segment);
        break;
      case "SE":
        this.#closeSet(state, segment);
        break;
      case "GE":
        this.#closeOpen(state, segment, false);
        this.#closeGroup(state, segment);
        break;
      case "IEA":
        this.#closeOpen(state, segment, true);
        this.#close(state, segment);
        break;
      default:
        this.#data(state, segment);
    }
  }

  /**
   * The end of the file. With `cut`, the reader stopped on an error in the open interchange: what is missing
   * then is a consequence of that error, which has been reported, not a second problem.
   */
  finish(cut: boolean): void {
    if (!cut) {
      this.#endOfInterchange();
    }
    this.#state = null;
  }

  // --- Opening and closing ----------------------------------------------------------------

  #open(isa: Segment): void {
    this.#state = {
      interchange: isa.interchange,
      groups: 0,
      groupNumbers: new Set(),
      group: null,
      st: null,
      setSegments: 0,
      answers: false,
      last: isa,
    };
    this.#fields(isa);
  }

  #openGroup(state: State, gs: Segment): void {
    state.groups++;
    state.group = { gs, sets: 0, numbers: new Set() };
    this.#fields(gs);
    this.#unique(state.groupNumbers, gs, 6, "The group control number", "interchange");
  }

  #openSet(state: State, st: Segment): void {
    if (state.group === null) {
      // One issue for the group, not one for each of its transaction sets: it counts as open from here.
      this.#missing(state, "GS", st);
      state.groups++;
      state.group = { gs: null, sets: 0, numbers: new Set() };
    }
    state.group.sets++;
    state.st = st;
    state.setSegments = 1;
    this.#fields(st);
    this.#unique(state.group.numbers, st, 2, "The transaction set control number", "group");
  }

  #closeSet(state: State, se: Segment): void {
    if (state.st === null) {
      this.#unexpected(
        state,
        se,
        "The SE segment closes a transaction set, but none is open here: its ST is missing, or SE is there twice",
      );
      return;
    }
    this.#fields(se);
    this.#count(se, state.setSegments + 1, "SE_COUNT_MISMATCH");
    this.#controlNumber(se, state.st, 2, "SE_CONTROL_NUMBER_MISMATCH");
    state.st = null;
  }

  #closeGroup(state: State, ge: Segment): void {
    const { group } = state;
    if (group === null) {
      this.#unexpected(
        state,
        ge,
        "The GE segment closes a group, but none is open here: its GS is missing, or GE is there twice",
      );
      return;
    }
    this.#fields(ge);
    this.#count(ge, group.sets, "GE_COUNT_MISMATCH");
    this.#controlNumber(ge, group.gs, 6, "GE_CONTROL_NUMBER_MISMATCH");
    if (group.sets === 0) {
      this.#add({ code: "EMPTY_GROUP", offset: ge.start }, ge);
    }
    state.group = null;
  }

  #close(state: State, iea: Segment): void {
    this.#fields(iea);
    this.#count(iea, state.groups, "IEA_COUNT_MISMATCH");
    this.#controlNumber(iea, state.interchange.isa, 13, "IEA_CONTROL_NUMBER_MISMATCH");
    if (state.groups === 0 && !state.answers) {
      this.#add({ code: "EMPTY_INTERCHANGE", offset: iea.start }, iea);
    }
    this.#state = null;
  }

  /** What `next` finds open and cannot be inside: a transaction set, and with `group` a group too. */
  #closeOpen(state: State, next: Segment, group: boolean): void {
    if (state.st !== null) {
      this.#missing(state, "SE", next);
      state.st = null;
    }
    if (group && state.group !== null) {
      this.#missing(state, "GE", next);
      state.group = null;
    }
  }

  /** The file ends, or another ISA comes, and the interchange has not been closed. */
  #endOfInterchange(): void {
    const state = this.#state;
    if (state === null) {
      return;
    }
    const open = [
      ...(state.st === null ? [] : ["SE"]),
      ...(state.group === null ? [] : ["GE"]),
      "IEA",
    ];
    for (const expected of open) {
      this.#missing(state, expected, null);
    }
  }

  #data(state: State, segment: Segment): void {
    if (state.st !== null) {
      state.setSegments++;
    } else if (segment.tag === "TA1" && state.groups === 0) {
      state.answers = true;
    } else {
      this.#unexpected(state, segment);
    }
  }

  // --- What is checked --------------------------------------------------------------------

  /** The elements that must have a value have one, of the right form. */
  #fields(segment: Segment): void {
    for (const { element, name, pattern, expected } of FIELDS[segment.tag] ?? []) {
      if (segment.tag === "ISA" && holdsDelimiter(element, segment.interchange.delimiters)) {
        continue;
      }
      const view = segment.element(element);
      const text = view?.text() ?? "";
      const label = `${name} (${elementName(segment.tag, element)})`;
      const offset = view?.start ?? segment.end - 1;
      if (text.trim() === "") {
        this.#add(
          {
            code: "MISSING_MANDATORY_ELEMENT",
            element,
            name: label,
            expected: name,
            found: "nothing",
            layer: "envelope",
            offset,
          },
          segment,
        );
      } else if (pattern !== undefined && expected !== undefined && !pattern.test(text)) {
        this.#add(
          {
            code: "INVALID_DATA_TYPE",
            element,
            name: label,
            expected,
            found: shown(text),
            layer: "envelope",
            offset,
          },
          segment,
        );
      }
    }
  }

  /** The count in the first element of a closing segment is what was counted. */
  #count(closing: Segment, counted: number, code: IssueCode): void {
    const text = closing.element(1)?.text() ?? "";
    if (!WHOLE_NUMBER.test(text) || Number(text) === counted) {
      return; // missing, or not a number: reported with the fields
    }
    this.#add(
      {
        code,
        element: 1,
        expected: String(counted),
        found: shown(withoutZeros(text)),
        offset: closing.element(1)?.start ?? closing.start,
      },
      closing,
    );
  }

  /**
   * The control number in the second element of a closing segment is the one of the opening segment,
   * its element `from`. Those of groups and interchanges are numbers, and 1 is 01; the one of a
   * transaction set is text. One that is missing, or is not a number where it must be, is not compared: it
   * has been reported with the fields.
   */
  #controlNumber(closing: Segment, opening: Segment | null, from: number, code: IssueCode): void {
    const expected = opening?.element(from)?.text() ?? "";
    const found = closing.element(2)?.text() ?? "";
    const isText = closing.tag === "SE";
    if (isText ? expected.trim() === "" || found.trim() === "" : !areNumbers(expected, found)) {
      return;
    }
    if (isText ? expected === found : withoutZeros(expected) === withoutZeros(found)) {
      return;
    }
    this.#add(
      {
        code,
        element: 2,
        expected: shown(expected),
        found: shown(found),
        offset: closing.element(2)?.start ?? closing.start,
      },
      closing,
    );
  }

  /** The control number of an opening segment was not used before in what contains it. */
  #unique(
    seen: Set<string>,
    opening: Segment,
    element: number,
    name: string,
    container: string,
  ): void {
    const view = opening.element(element);
    const text = view?.text() ?? "";
    if (view === undefined || text.trim() === "" || text.length > MAX_REMEMBERED_LENGTH) {
      return;
    }
    // The number of a group is a number, and 01 is 1; the one of a transaction set is text.
    const key = opening.tag === "GS" ? withoutZeros(text) : text;
    if (seen.has(key)) {
      this.#add(
        {
          code: "DUPLICATE_CONTROL_NUMBER",
          element,
          name,
          expected: container,
          found: shown(text),
          offset: view.start,
        },
        opening,
      );
    } else if (seen.size < MAX_REMEMBERED) {
      seen.add(key);
    }
  }

  // --- Reporting --------------------------------------------------------------------------

  #add(draft: Omit<IssueDraft, "segment" | "tag">, segment: Segment): void {
    this.#sink.add({ ...draft, segment: segment.number, tag: segment.tag }, segment.interchange);
  }

  /** A segment is missing just before `next`, or after the last one when nothing comes next. */
  #missing(state: State, expected: string, next: Segment | null): void {
    this.#sink.add(
      {
        code: "MISSING_ENVELOPE_SEGMENT",
        segment: next?.number ?? state.last.number + 1,
        tag: next?.tag ?? null,
        expected,
        found: next?.tag ?? null,
        offset: next?.start ?? state.last.end,
      },
      state.interchange,
    );
  }

  #unexpected(state: State, segment: Segment, message?: string): void {
    this.#sink.add(
      {
        code: "UNEXPECTED_SEGMENT",
        segment: segment.number,
        tag: segment.tag,
        found: segment.tag,
        ...(message === undefined ? {} : { message }),
        offset: segment.start,
      },
      state.interchange,
    );
  }
}

const areNumbers = (...texts: string[]): boolean => texts.every((text) => WHOLE_NUMBER.test(text));

const withoutZeros = (digits: string): string => digits.replace(/^0+(?=[0-9])/, "");
