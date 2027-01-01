import type { IssueCode } from "./issues.ts";

/*
 * The syntax error codes (service data element 0085) that a CONTRL carries, in one place: what
 * Libredi writes for each issue (contrl.ts), and what it says of a code when it reads a partner's
 * CONTRL (the worker). Writing and reading must agree, or Libredi would describe its own CONTRL
 * wrongly.
 *
 * Only the numbers are the standard's; the words are this module's own, saying what Libredi means
 * by each (ADR 7: the code list is not copied here). 28 and 29 are those of the sample corpus, 39
 * the one a partner's translator expects for a value too long; 22, 23, 32, 35, 36 and 37 were
 * checked against the service code list in the review of #549. The others are written from memory
 * of ISO 9735: check them before relying on a CONTRL in production, and change this table, its tests
 * and the CONTRL samples of the corpus together.
 */

/** The syntax error code written for each issue code that can reject. */
export const CONTRL_ERROR_CODES: Readonly<Partial<Record<IssueCode, string>>> = {
  UNT_REFERENCE_MISMATCH: "28",
  UNE_REFERENCE_MISMATCH: "28",
  UNZ_REFERENCE_MISMATCH: "28",
  UNT_COUNT_MISMATCH: "29",
  UNE_COUNT_MISMATCH: "29",
  UNZ_COUNT_MISMATCH: "29",
  // Lower level empty: an interchange or a group without messages.
  EMPTY_INTERCHANGE: "32",
  EMPTY_GROUP: "32",
  UNSUPPORTED_SYNTAX_VERSION: "2",
  UNSUPPORTED_CHARSET: "2",
  MISSING_MANDATORY_ELEMENT: "13",
  MISSING_MANDATORY_SEGMENT: "13",
  MISSING_ENVELOPE_SEGMENT: "13",
  GROUPS_AND_MESSAGES_MIXED: "30",
  // A character of a type the data element does not take (a letter in a numeric one).
  INVALID_DATA_TYPE: "37",
  AMBIGUOUS_NUMBER: "12",
  VALUE_TOO_LONG: "39",
  VALUE_TOO_SHORT: "40",
  INVALID_CHARACTER: "21",
  UNKNOWN_CODE: "14",
  SEGMENT_OUT_OF_ORDER: "15",
  UNKNOWN_SEGMENT: "15",
  UNEXPECTED_SEGMENT: "15",
  REPETITION_NOT_ALLOWED: "15",
  UNEXPECTED_ELEMENT: "16",
  UNEXPECTED_COMPONENT: "16",
  // Too many repetitions: of a segment, or of a data element. A segment group repeated too often
  // has a code of its own, 36, but the issue does not say whether its node is a group yet.
  TOO_MANY_REPETITIONS: "35",
  ELEMENT_REPEATED_TOO_OFTEN: "35",
};

/** What is written for an issue that has no code in the table (a file that could not be read...): invalid value. */
export const DEFAULT_CONTRL_ERROR_CODE = "12";

/**
 * Each syntax error code in plain words, as Libredi means it: every code of
 * {@link CONTRL_ERROR_CODES}, and others a partner's CONTRL may carry.
 */
export const SYNTAX_ERROR_WORDS: Readonly<Record<string, string>> = {
  "2": "the syntax level or version is not supported",
  "7": "the interchange recipient is not the actual recipient",
  "12": "a value is not valid",
  "13": "a mandatory segment or data element is missing",
  "14": "the value of a data element is not supported in this position",
  "15": "a segment, data element or repetition is not allowed in this position",
  "16": "a segment or data element has more constituents than allowed",
  "18": "an unspecified error",
  "21": "a character is not valid in the character set",
  "22": "a service character (a separator, the release character or the terminator) is not valid",
  "23": "the sender of the interchange is not known",
  "26": "a duplicate interchange or message was detected",
  "28": "the control references do not match",
  "29": "the control count does not match what was received",
  "30": "the interchange has groups and messages outside them",
  "32": "a level holds nothing: an interchange or a group without messages",
  "35": "a segment or data element repeats too often",
  "36": "a segment group repeats too often",
  "37": "a character is not of the type the data element takes",
  "39": "a data element is too long",
  "40": "a data element is too short",
};

/** A syntax error code in plain words, with the code: "a data element is too long (code 39)". */
export function syntaxErrorWords(code: string | null): string {
  return code === null
    ? "no reason given"
    : `${SYNTAX_ERROR_WORDS[code] ?? "an error"} (code ${code})`;
}
