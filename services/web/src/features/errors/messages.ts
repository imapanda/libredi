import { useCallback } from "react";
import { format, type Language, useI18n, type Values } from "../../i18n/i18n.tsx";
import { errorsFr } from "./messages.fr.ts";

/*
 * The texts of the error panel, kept with the feature; the French ones are in messages.fr.ts.
 * The rules of src/i18n apply, and messages.test.ts checks them.
 */

export const errorsEn = {
  "errors.title": "Problems",
  "errors.checking": "Checking the file…",
  "errors.none": "No problem found in the file.",
  "errors.counts": "Errors: {errors}. Warnings: {warnings}.",
  "errors.heading": "{severity}: {title}",
  "errors.more": "The first {shown} are listed; the file has {count}.",
  "errors.incomplete":
    "The check stopped at the first problem below: the file cannot be read after it, so what follows has not been checked.",
  "errors.scope":
    "Checked in this browser with the validator of the gateway: the file can be read, its character set and its envelopes (UNB, UNG, UNH and the segments that close them). The structure and the values of each message need the registry of its directory.",
  "errors.timeout": "The file took too long to check here; it is too large for the browser.",
  "errors.failed": "The file could not be checked here.",
  "errors.severity.error": "Error",
  "errors.severity.warning": "Warning",
  "errors.where.segment": "Segment {row} ({tag})",
  "errors.where.segmentOnly": "Segment {row}",
  "errors.where.element": "element {element}",
  "errors.where.component": "component {component}",
  "errors.where.file": "Whole file",
  "errors.where.notShown": "A segment beyond those shown",
  "errors.expected": "Expected",
  "errors.found": "Found",
  "errors.fix": "What to do",
  "errors.details": "Message of the validator",
  "errors.code": "Code",
  "errors.mapping.title": "Mapping",
  "errors.mapping.field": "Field {field}",
  "errors.mapping.document": "Whole document",
  "errors.mapping.position": "character {position} of the expression",
  "errors.mapping.details": "Message of the translator",
  "errors.row.marked": "Has a problem",
} as const;

export type ErrorsKey = keyof typeof errorsEn;
export type ErrorsMessages = Record<ErrorsKey, string>;

export const ERRORS_MESSAGES: Record<Language, ErrorsMessages> = { en: errorsEn, fr: errorsFr };

export type ErrorsTranslate = (key: ErrorsKey, values?: Values) => string;

/** The texts of the panel, in the language of the console. */
export function useErrorsText(): ErrorsTranslate {
  const { language } = useI18n();
  return useCallback(
    (key, values) => format(ERRORS_MESSAGES[language][key], values, language),
    [language],
  );
}
