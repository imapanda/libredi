import { ISSUE_CATALOGUE, type IssueCode } from "@libredi/edifact";
import type { Language } from "../../i18n/i18n.tsx";
import { MAPPING_GUIDE_FR, VALIDATION_GUIDE_FR } from "./catalogue.fr.ts";

/*
 * What each problem means and what to do about it, in the language of the console. The English
 * text of the validation codes is the catalogue of @libredi/edifact (docs/validation-errors.md),
 * so that the console says what the documentation says; the French one is a translation of it,
 * kept in catalogue.fr.ts. The mapping codes are those of @libredi/mapping, which the translator
 * returns (contracts/openapi/translator.yaml); catalogue.test.ts keeps both lists in step.
 */

export interface Guide {
  /** What is wrong, in a few words. */
  readonly title: string;
  /** What to do about it. */
  readonly hint: string;
}

/** The codes of a mapping that fails on a document, as @libredi/mapping names them. */
export const MAPPING_ERROR_CODES = [
  "INVALID_MAPPING",
  "INVALID_EXPRESSION",
  "UNAVAILABLE_FUNCTION",
  "EXPRESSION_FAILED",
  "TOO_DEEP",
  "TOO_LONG",
  "TIMEOUT",
  "OUT_OF_MEMORY",
  "WORKER_FAILED",
  "CANONICAL_INVALID",
] as const;

export type MappingErrorCode = (typeof MAPPING_ERROR_CODES)[number];

/** A mapping that failed on the message: what the translator answers (its problem details). */
export interface MappingProblem {
  readonly code: MappingErrorCode;
  /** The translator's sentence, in English. */
  readonly message: string;
  /** The output field being computed, such as `lines[2].unit`, or null for the whole document. */
  readonly field: string | null;
  /** Where in the expression, in characters from its start, when JSONata says. */
  readonly position: number | null;
}

export const MAPPING_GUIDE_EN: Record<MappingErrorCode, Guide> = {
  INVALID_MAPPING: {
    title: "The mapping is not built as a mapping must be",
    hint: "A field has either an expression or fields of its own, never both nor neither, and a lookup table holds texts only. Open the mapping in the editor, correct the field that is named, and run the fixtures again.",
  },
  INVALID_EXPRESSION: {
    title: "An expression of the mapping is not valid JSONata",
    hint: "Open the mapping in the editor: the field is marked, with the line and the column where the expression stops making sense. Correct it, and run the fixtures again.",
  },
  UNAVAILABLE_FUNCTION: {
    title: "An expression calls a function a mapping may not use",
    hint: "Mappings may not call functions that read the clock, draw random numbers or evaluate text as code, such as $now(), $random() or $eval(): the same message must always give the same output. Take the value from the message, or from a lookup table.",
  },
  EXPRESSION_FAILED: {
    title: "An expression failed on this message",
    hint: "The expression is valid, but this message gives it a value it cannot handle: a text where a number is expected, a missing segment, or an $error() of the mapping itself. Add this message to the fixtures of the mapping and adjust the field so that it handles it.",
  },
  TOO_DEEP: {
    title: "An expression recursed too deeply",
    hint: "A function of the mapping calls itself too many times. Look for a recursion that never ends, or write it as a loop over the values.",
  },
  TOO_LONG: {
    title: "An expression built a sequence that is too long",
    hint: "A range or a loop of the mapping produces more values than the limit. Check the bounds of ranges such as [1..n] against this message.",
  },
  TIMEOUT: {
    title: "The mapping took too long on this message",
    hint: "The message may be very large, or an expression may loop over the same values many times. Try the mapping on this message in the editor to find the slow field.",
  },
  OUT_OF_MEMORY: {
    title: "The mapping needed more memory than allowed",
    hint: "The message may be very large, or an expression may copy it many times. Split the file into messages if it holds many, or simplify the expression that builds large values.",
  },
  WORKER_FAILED: {
    title: "The translator stopped while it ran the mapping",
    hint: "This is not a problem of the message. Replay it; if it fails again, the logs of the translator say why.",
  },
  CANONICAL_INVALID: {
    title: "The document made from this file is not valid",
    hint: "The canonical document between the two sides of the flow lacks a value, or holds one its schema refuses: the message names the place and the rule, and nothing was sent. If the file lacks the value, or its amounts do not add up, ask whoever made it for a corrected file, under a new reference: the same one again is a duplicate. If the file is right, add the file to the fixtures of the mapping, correct the field, then replay the message with the new version.",
  },
};

function validationGuide(code: IssueCode, language: Language): Guide {
  if (language === "fr") return VALIDATION_GUIDE_FR[code];
  const { title, hint } = ISSUE_CATALOGUE[code];
  return { title, hint };
}

/** The title and the hint of a problem of the file, in a language of the console. */
export function explainIssue(code: IssueCode, language: Language): Guide {
  return validationGuide(code, language);
}

/** The title and the hint of a mapping that failed, in a language of the console. */
export function explainMappingError(code: MappingErrorCode, language: Language): Guide {
  return language === "fr" ? MAPPING_GUIDE_FR[code] : MAPPING_GUIDE_EN[code];
}
