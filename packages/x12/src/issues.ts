import type { LineColumn } from "./line-index.ts";

/*
 * The error model of the X12 validator, in the shape of the EDIFACT one (packages/edifact): an issue
 * says what is wrong (`code`, `message`), where (`position`, `line`, `column`), what was expected and
 * found, and what to do about it (`hint`). The codes are stable, a program may switch on them; the
 * messages and hints are English text for people and may be improved without notice.
 *
 * The catalogue below is the single source of the codes. docs/x12-validation-errors.md is written from
 * it, and a test keeps the two in step. It reproduces no text, dictionary or code list of the X12
 * standard (ADR 7): it names the segments of the envelope and the positions in them, in our own words.
 */

/** The layers are those of EDIFACT, so that a program that shows issues treats both alike. */
export type ValidationLayer = "tokenizer" | "envelope" | "structure" | "element" | "code";

/** `error`: the data cannot be trusted as it is. `warning`: it can, but something is off. */
export type Severity = "error" | "warning";

/**
 * Where an issue is. `segment` is the 1-based number of the segment in the interchange (ISA is 1);
 * for a segment that is missing it is the first segment after the gap, or the one after the last when
 * the file ends. `element` and `component` are 1-based, and null when the issue concerns the whole
 * segment or the whole element. `repetition` is the 1-based number of the repetition, counted from the
 * second: null means the element itself, which is its first. `tag` is null when there is no segment.
 */
export interface IssuePosition {
  readonly segment: number;
  readonly tag: string | null;
  readonly element: number | null;
  readonly component: number | null;
  readonly repetition: number | null;
}

export interface ValidationIssue {
  readonly code: IssueCode;
  readonly severity: Severity;
  readonly layer: ValidationLayer;
  /** Number of the interchange in the file, from 0: `position` counts within it. */
  readonly interchange: number;
  readonly position: IssuePosition;
  /** What the rules ask for, as a short phrase; null when there is nothing to compare. */
  readonly expected: string | null;
  /** What the file has, as a short phrase; null when there is nothing to show. */
  readonly found: string | null;
  readonly message: string;
  readonly hint: string;
  /** Offset in the file of the byte at fault, from 0. */
  readonly offset: number;
  /** Line and column of that byte, both from 1; the column counts bytes. */
  readonly line: number;
  readonly column: number;
}

/** The words in braces of a message. */
interface Words {
  readonly tag?: string;
  readonly expected?: string;
  readonly found?: string;
  readonly name?: string;
}

interface CodeInfo {
  readonly layer: ValidationLayer;
  readonly severity: Severity;
  /** A few words for lists and headings. */
  readonly title: string;
  /** For the catalogue: when the code is raised. */
  readonly meaning: string;
  /** The message, with `{expected}`, `{found}`, `{tag}` and `{name}` filled in. */
  readonly message: string;
  readonly hint: string;
  /** What to put in the braces when the documentation shows the message. */
  readonly example?: Words;
}

export const ISSUE_CATALOGUE = {
  MISSING_ISA: {
    layer: "tokenizer",
    severity: "error",
    title: "An interchange does not start with ISA",
    meaning:
      "The file is empty, does not start with an ISA segment, or goes on after an IEA segment with anything but another ISA. ISA declares the delimiters, so nothing can be read without it.",
    message: 'The file does not start with an ISA segment, but with "U".',
    hint: "Check that this is an X12 file, that it was not cut at the start, and that nothing was put in front of it. A file in UTF-16 is not read: have it written in UTF-8.",
  },
  INVALID_ISA: {
    layer: "tokenizer",
    severity: "error",
    title: "The ISA segment cannot be read",
    meaning:
      "ISA is the one segment with fixed widths, 106 characters with its terminator, and declares the delimiters by using them. An element is shorter or longer than its width, a line break stands inside the segment, a delimiter is a letter, a digit, a space or a character used twice, or a value holds one of the delimiters.",
    message:
      "The ISA segment cannot be read: ISA06 (the sender) has 9 characters, and always takes 15: fill it with spaces.",
    hint: "Ask the sender to fill every element of ISA with spaces up to its width. A file whose lines were all cut at the same length went through a tool that wraps lines: get it without.",
  },
  UNEXPECTED_END_OF_FILE: {
    layer: "tokenizer",
    severity: "error",
    title: "The file ends too early",
    meaning:
      "The file ends inside a segment. Everything before it is still checked, and what the cut took away is not reported as missing.",
    message:
      'The file ends inside the SE segment (segment 9): the segment terminator "~" is missing.',
    hint: "The file was probably cut off. Check that all of it was received or copied, and that every segment ends with the terminator, the last one too.",
  },
  INVALID_SEGMENT_TAG: {
    layer: "tokenizer",
    severity: "error",
    title: "A segment does not start with a valid tag",
    meaning:
      "A segment does not begin with a capital letter and one or two capital letters or digits, followed by the element separator or the terminator.",
    message:
      'Segment 5 does not start with a valid tag: a tag is a capital letter and one or two capital letters or digits, followed by the element separator "*" or the segment terminator "~", but found "q".',
    hint: "X12 has no escape character: a value that holds the terminator cuts its segment in two, and the rest looks like a segment without a tag. Look at the end of the segment before this one.",
  },
  SEGMENT_TOO_LARGE: {
    layer: "tokenizer",
    severity: "error",
    title: "A segment is too long",
    meaning:
      "A segment is longer than the limit (`maxSegmentBytes`, 1 MiB by default). The check stops there.",
    message:
      'The QTX segment is longer than maxSegmentBytes (1048576 bytes): raise it if the segment really is that long, or check that the segments end with "~", the terminator that ISA declares.',
    hint: "The character after the sixteenth element of ISA ends every segment: check that the file really uses it.",
  },
  INVALID_CHARACTER: {
    layer: "tokenizer",
    severity: "error",
    title: "A value holds a character that cannot be in one",
    meaning:
      "A value holds a control character (a line break inside a segment is one), or bytes that are not text in the encoding the file is read with. Reported once for each value.",
    message: "The {tag} segment has {found} in a value, where there can only be {expected}.",
    hint: "For a line break, look for a tool that wraps lines. For a letter with an accent, read the file as iso-8859-1, or have the sender write it in UTF-8.",
    example: { tag: "QPT", found: "byte 0xE9", expected: "utf-8 text without control characters" },
  },
  MISSING_ENVELOPE_SEGMENT: {
    layer: "envelope",
    severity: "error",
    title: "An envelope segment is missing",
    meaning:
      "A transaction set has no SE, a group no GE, an interchange no IEA, or a transaction set is not in a group opened by GS. The position is the segment found where the missing one belongs, or the one after the last when the file ends.",
    message: "The {expected} segment is missing.",
    hint: "Every ISA is closed by IEA, every GS by GE and every ST by SE, and transaction sets are always in a group. Add the missing segment, or check that the file was not cut off.",
    example: { expected: "SE" },
  },
  UNEXPECTED_SEGMENT: {
    layer: "envelope",
    severity: "error",
    title: "A segment is where no segment can be",
    meaning:
      "A segment that is not part of a transaction set stands between transaction sets, or SE or GE has nothing to close. TA1, which answers another interchange, may stand between ISA and the first GS; it is not read.",
    message:
      "The {tag} segment is between transaction sets, where only the envelope segments can be.",
    hint: "Segments of data belong between an ST and its SE. Move the segment into its transaction set, or remove it.",
    example: { tag: "QLN" },
  },
  EMPTY_INTERCHANGE: {
    layer: "envelope",
    severity: "error",
    title: "An interchange holds nothing",
    meaning: "An interchange holds no group between its ISA and IEA, and no TA1 either.",
    message: "The interchange holds no group.",
    hint: "Send an interchange only with the transaction sets it carries.",
  },
  EMPTY_GROUP: {
    layer: "envelope",
    severity: "error",
    title: "A group holds no transaction set",
    meaning: "A group holds no transaction set between its GS and GE.",
    message: "The group holds no transaction set.",
    hint: "Send a group only with the transaction sets it carries.",
  },
  SE_COUNT_MISMATCH: {
    layer: "envelope",
    severity: "error",
    title: "SE counts the wrong number of segments",
    meaning:
      "The first element of SE is not the number of segments of the transaction set, ST and SE included.",
    message:
      "SE01 gives the number of segments as {found}, but the transaction set has {expected} (ST and SE included).",
    hint: "Count the segments from ST to SE inclusive and write that number in the first element of SE.",
    example: { expected: "12", found: "13" },
  },
  SE_CONTROL_NUMBER_MISMATCH: {
    layer: "envelope",
    severity: "error",
    title: "SE closes another transaction set than ST opened",
    meaning:
      "The control number in the second element of SE is not the one in the second element of ST, compared as written: 0001 is not 1.",
    message: "SE02 closes transaction set {found}, but ST02 opened {expected}.",
    hint: "Write the control number of ST, its second element, as the second element of SE.",
    example: { expected: "0001", found: "0002" },
  },
  GE_COUNT_MISMATCH: {
    layer: "envelope",
    severity: "error",
    title: "GE counts the wrong number of transaction sets",
    meaning: "The first element of GE is not the number of transaction sets in the group.",
    message:
      "GE01 gives the number of transaction sets in the group as {found}, but the group has {expected}.",
    hint: "Write the number of transaction sets between GS and GE in the first element of GE.",
    example: { expected: "2", found: "3" },
  },
  GE_CONTROL_NUMBER_MISMATCH: {
    layer: "envelope",
    severity: "error",
    title: "GE closes another group than GS opened",
    meaning:
      "The control number in the second element of GE is not the one in the sixth element of GS. They are compared as numbers.",
    message: "GE02 closes group {found}, but GS06 opened {expected}.",
    hint: "Write the control number of GS, its sixth element, as the second element of GE.",
    example: { expected: "1", found: "2" },
  },
  IEA_COUNT_MISMATCH: {
    layer: "envelope",
    severity: "error",
    title: "IEA counts the wrong number of groups",
    meaning: "The first element of IEA is not the number of groups in the interchange.",
    message:
      "IEA01 gives the number of groups in the interchange as {found}, but it has {expected}.",
    hint: "Write the number of groups between ISA and IEA in the first element of IEA: groups, not transaction sets.",
    example: { expected: "1", found: "2" },
  },
  IEA_CONTROL_NUMBER_MISMATCH: {
    layer: "envelope",
    severity: "error",
    title: "IEA closes another interchange than ISA opened",
    meaning:
      "The control number in the second element of IEA is not the one in the thirteenth element of ISA. They are compared as numbers.",
    message: "IEA02 closes interchange {found}, but ISA13 opened {expected}.",
    hint: "Write the control number of ISA, its thirteenth element, as the second element of IEA.",
    example: { expected: "000000001", found: "000000009" },
  },
  DUPLICATE_CONTROL_NUMBER: {
    layer: "envelope",
    severity: "warning",
    title: "A control number is used twice",
    meaning:
      "Two transaction sets of a group, or two groups of an interchange, have the same control number. An acknowledgement names them by that number, and could not tell them apart. Only the first 100,000 numbers of a group, and of an interchange, are compared, and none of more than 32 characters.",
    message: "{name} {found} is used twice in the same {expected}.",
    hint: "Give each transaction set of a group, and each group of an interchange, a control number of its own.",
    example: { name: "The transaction set control number", found: "0001", expected: "group" },
  },
  MISSING_MANDATORY_ELEMENT: {
    layer: "element",
    severity: "error",
    title: "A mandatory element is empty",
    meaning:
      "An element that the segment cannot do without has no value, or only spaces. The envelope segments (ISA, GS, ST, SE, GE, IEA) are checked without a schema: for them the issue has the layer `envelope`.",
    message: "{name} of the {tag} segment is empty.",
    hint: "Give the element a value: a mandatory element cannot be left out.",
    example: { name: "The group control number (GS06)", tag: "GS" },
  },
  INVALID_DATA_TYPE: {
    layer: "element",
    severity: "error",
    title: "A value is not of the right type",
    meaning:
      "A value does not match the type of its element. The dates, times, counts and control numbers of the envelope are checked without a schema: for them the issue has the layer `envelope`.",
    message: "The {tag} segment has {found} for {name}, but the value must be {expected}.",
    hint: "Check the value against the type of its element.",
    example: {
      tag: "SE",
      found: "TEN",
      name: "the number of segments (SE01)",
      expected: "a whole number",
    },
  },
} as const satisfies Record<string, CodeInfo>;

export type IssueCode = keyof typeof ISSUE_CATALOGUE;

/** Every code of the catalogue, in catalogue order. */
export const ISSUE_CODES = Object.keys(ISSUE_CATALOGUE) as IssueCode[];

export function isIssueCode(value: string): value is IssueCode {
  return Object.hasOwn(ISSUE_CATALOGUE, value);
}

/** What a finder knows about an issue; the rest comes from the catalogue. */
export interface IssueDraft {
  readonly code: IssueCode;
  readonly segment: number;
  readonly tag: string | null;
  readonly element?: number | null;
  readonly component?: number | null;
  readonly repetition?: number | null;
  readonly expected?: string | null;
  readonly found?: string | null;
  /** How the message names the element, "the group control number (GS06)". */
  readonly name?: string;
  /** The layer, where it is not the one of the catalogue. */
  readonly layer?: ValidationLayer;
  /** The message, when the finder has a better one. */
  readonly message?: string;
  readonly offset: number;
}

const PLACEHOLDER = /\{(expected|found|tag|name)\}/g;

function filled(message: string, words: Words): string {
  return message.replace(PLACEHOLDER, (_all, word: keyof Words) => words[word] ?? "something else");
}

/** A message that starts with a name, or comes from the reader, made a sentence. */
function sentence(text: string): string {
  const capital = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

const MAX_SHOWN = 32;

/** Characters that act on the text around them: control, format (direction, width zero), line breaks. */
const ACTING = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Text from the file, fit to be quoted in a message: cut after 32 characters, with "?" for what acts on a
 * terminal or on the text around it. A control number in a file can hold anything, and must not forge a
 * line of a log or reorder one.
 */
export function shown(text: string): string {
  const cut = text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}...` : text;
  return cut.replace(ACTING, "?");
}

/** Makes an issue of a draft: the position, the text of the catalogue, and where in the file. */
export function makeIssue(
  draft: IssueDraft,
  interchange: number,
  locate: (offset: number) => LineColumn,
): ValidationIssue {
  const info: CodeInfo = ISSUE_CATALOGUE[draft.code];
  const { line, column } = locate(draft.offset);
  const words: Words = {
    ...(draft.expected == null ? {} : { expected: draft.expected }),
    ...(draft.found == null ? {} : { found: draft.found }),
    ...(draft.tag === null ? {} : { tag: draft.tag }),
    ...(draft.name === undefined ? {} : { name: draft.name }),
  };
  return {
    code: draft.code,
    severity: info.severity,
    layer: draft.layer ?? info.layer,
    interchange,
    position: {
      segment: draft.segment,
      tag: draft.tag,
      element: draft.element ?? null,
      component: draft.component ?? null,
      repetition: draft.repetition ?? null,
    },
    expected: draft.expected ?? null,
    found: draft.found ?? null,
    message: sentence(draft.message ?? filled(info.message, words)),
    hint: info.hint,
    offset: draft.offset,
    line,
    column,
  };
}

/** The message of a code with the example of the catalogue in the place of its words in braces. */
export function exampleMessage(code: IssueCode): string {
  const info: CodeInfo = ISSUE_CATALOGUE[code];
  return sentence(filled(info.message, info.example ?? {}));
}

/**
 * An issue as one readable block, for a terminal or a log:
 *
 * ```text
 * error SE_COUNT_MISMATCH at line 9, column 4 (segment 9 SE, element 1)
 *   SE01 gives the number of segments as 13, but the transaction set has 12 (ST and SE included).
 *   Hint: Count the segments from ST to SE inclusive ...
 * ```
 */
export function formatIssue(issue: ValidationIssue): string {
  const { segment, tag, element, component, repetition } = issue.position;
  const where = [
    ...(issue.interchange === 0 ? [] : [`interchange ${issue.interchange + 1}`]),
    `segment ${segment}${tag === null ? "" : ` ${tag}`}`,
    ...(element === null ? [] : [`element ${element}`]),
    ...(repetition === null ? [] : [`repetition ${repetition}`]),
    ...(component === null ? [] : [`component ${component}`]),
  ].join(", ");
  return [
    `${issue.severity} ${issue.code} at line ${issue.line}, column ${issue.column} (${where})`,
    `  ${issue.message}`,
    `  Hint: ${issue.hint}`,
  ].join("\n");
}
