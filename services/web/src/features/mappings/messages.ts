import { useCallback } from "react";
import { format, type Language, useI18n, type Values } from "../../i18n/i18n.tsx";
import { mappingsFr } from "./messages.fr.ts";

/*
 * The texts of the mapping editor, kept with the feature so that it does not share a file with
 * the other pages while they change; the French ones are in messages.fr.ts. The same rules as src/i18n apply, and messages.test.ts
 * checks them: the same keys and placeholders in each language, and in French a non-breaking
 * space before : ; ? ! and inside « », and wording that does not assume a gender.
 */

export const mappingsEn = {
  "mappings.intro":
    "Review and adjust a mapping, often drafted by an AI assistant: each field, its JSONata expression, how sure its author was, and where the specification describes it. The preview runs the fixtures in this browser with the same code as the translator.",
  "mappings.file.open": "Open a mapping file",
  "mappings.file.example": "Open the example",
  "mappings.file.download": "Download",
  "mappings.file.name": "File: {name}",
  "mappings.file.unsaved": "Changed since it was opened",
  "mappings.file.discard":
    "The mapping has changes that were not downloaded. Leave them? They will be lost.",
  "mappings.file.storage":
    "This editor works on a file of this device: open it, and download it when it is done. Import the file with its flow (libredi flow import) to store it.",
  "mappings.file.notYaml": "This file is not valid YAML: {message}",
  "mappings.file.unreadable": "This file could not be read.",
  "mappings.empty": "No mapping is open.",
  "mappings.summary": "{name}, version {version}. Fields: {fields}. With low confidence: {low}.",
  "mappings.valid": "The mapping follows the contract.",
  "mappings.invalid": "The mapping does not follow the contract:",
  "mappings.problem": "{where}: {message}",
  "mappings.problem.document": "the document",
  "mappings.fields.title": "Fields",
  "mappings.fields.filterLow": "Show only the fields with low confidence",
  "mappings.column.field": "Field",
  "mappings.column.expression": "Expression",
  "mappings.column.confidence": "Confidence",
  "mappings.column.spec": "Specification",
  "mappings.column.note": "Note",
  "mappings.kind.group": "group",
  "mappings.kind.repeat": "repeated for each {forEach}",
  "mappings.confidence.none": "Not given",
  "mappings.confidence.high": "High",
  "mappings.confidence.medium": "Medium",
  "mappings.confidence.low": "Low",
  "mappings.edit": "Edit {field}",
  "mappings.findings.count": "Probable mistakes: {count}.",
  "mappings.findings.hint":
    "They stop nothing. Those of a field are under it, and the others just below.",
  "mappings.findings.labelOf": "Probable mistakes of {field}",
  "mappings.findings.label": "Probable mistakes",
  "mappings.findings.at": "Line {line}, column {column}:",
  "mappings.editor.title": "Field {field}",
  "mappings.editor.expression": "JSONata expression",
  "mappings.editor.forEach": "Repeat for each (JSONata expression)",
  "mappings.editor.syntaxError": "Line {line}, column {column}: {message}",
  "mappings.editor.error": "{message}",
  "mappings.editor.ok": "The expression is valid.",
  "mappings.editor.note": "Note for the next reader",
  "mappings.editor.specSource": "Specification: document",
  "mappings.editor.specLocation": "Specification: section, table or segment",
  "mappings.editor.specUrl": "Specification: link",
  "mappings.editor.close": "Close",
  "mappings.preview.title": "Preview",
  "mappings.preview.fixture": "Fixture",
  "mappings.preview.input": "Input (JSON)",
  "mappings.preview.expected": "Expected output (JSON)",
  "mappings.preview.output": "Output",
  "mappings.preview.notJson": "Not valid JSON: {message}",
  "mappings.preview.running": "Running…",
  "mappings.preview.pass": "The output is what the fixture expects.",
  "mappings.preview.fail": "{count} differences with what the fixture expects.",
  "mappings.preview.failOne": "1 difference with what the fixture expects.",
  "mappings.preview.error": "The mapping fails on this input: {message}",
  "mappings.preview.errorField": "The mapping fails on this input, at {field}: {message}",
  "mappings.preview.noFixture": "This mapping has no fixture.",
  "mappings.preview.useOutput": "Use the output as the expected output",
  "mappings.diff.path": "Path",
  "mappings.diff.kind": "Difference",
  "mappings.diff.expected": "Expected",
  "mappings.diff.actual": "Output",
  "mappings.diff.changed": "Different value",
  "mappings.diff.missing": "Missing from the output",
  "mappings.diff.unexpected": "Not expected",
  "mappings.diff.lowConfidence": "low confidence",
  "mappings.diff.nothing": "nothing",
  "mappings.complete.label": "Names of the input",
  "mappings.complete.keys":
    "Names of the input of the first fixture are offered as a path is typed, or on Ctrl+Space: arrows to choose, Enter or Tab to insert, Escape to close.",
  "mappings.complete.count": "Names offered: {count}.",
} as const;

export type MappingsKey = keyof typeof mappingsEn;
export type MappingsMessages = Record<MappingsKey, string>;

export { mappingsFr };

export const MAPPINGS_MESSAGES: Record<Language, MappingsMessages> = {
  en: mappingsEn,
  fr: mappingsFr,
};

export type MappingsTranslate = (key: MappingsKey, values?: Values) => string;

/** The texts of the feature, in the language of the console. */
export function useMappingsText(): MappingsTranslate {
  const { language } = useI18n();
  return useCallback(
    (key, values) => format(MAPPINGS_MESSAGES[language][key], values, language),
    [language],
  );
}
