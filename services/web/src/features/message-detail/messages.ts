import { useCallback } from "react";
import { format, type Language, useI18n, type Values } from "../../i18n/i18n.tsx";
import { detailFr } from "./messages.fr.ts";

/*
 * The texts of the detail page of a message (#122), kept with the feature; the French ones are in
 * messages.fr.ts. The rules of src/i18n apply, and messages.test.ts checks them.
 */

export const detailEn = {
  "detail.tabs": "Views of the message",
  "detail.tab.timeline": "What happened",
  "detail.tab.raw": "File as received",
  "detail.tab.documents": "Documents",
  "detail.tab.outputs": "Outputs",
  "detail.history.loading": "Loading what happened to the message…",
  "detail.history.error": "What happened to the message could not be loaded.",
  "detail.failure.title": "Why it failed",
  "detail.failure.code": "Code",
  "detail.failure.where": "See where in the file",
  "detail.failure.stopped":
    "The worker gave up on this message after its retries: a service it needs, or the disk, was most likely unavailable. Once the cause is fixed, replay it with the versions of its flow: it runs again from its file, as a new message.",
  "detail.failure.fixThenReplay":
    "Once the cause is fixed, replay this message (operators in test, administrators of production in production): the same file sent again is recorded as a duplicate of this one, and does not run. A file the partner corrects is a new message.",
  "detail.failure.fileProblem":
    "The problem is in the file itself: a replay would fail the same way. Ask the partner for a corrected file, which comes as a new message.",
  "detail.failure.partlyReceived":
    "An interchange of this file was processed before, or is in the file twice. Do not replay it: a replay processes the whole file, and delivers that interchange again. Ask the partner for the new interchanges, each once, in a file of their own, which comes as a new message.",
  "detail.failure.sendersReading": "Reading the sender from the file…",
  "detail.failure.sendersUnread":
    "The sender could not be read from the file here: see its UNB segment in the file.",
  "detail.failure.senders": "The file names as its sender (UNB): {senders}.",
  "detail.failure.party": "{id} (qualifier {qualifier})",
  "detail.failure.sendersHint":
    "If this identifier is the partner's, add it to the partner's identifiers on Partners, then replay this message. If it is not, the file came through the endpoint of another partner.",
  "detail.replays": "Replayed as",
  "detail.processedWith": "Processed with",
  "detail.processed.flow": "the flow “{name}”",
  "detail.processed.flowId": "the flow {id}",
  "detail.processed.versions": "mapping versions {versions}",
  "detail.replayedWith": "Replayed with",
  "detail.replayedWith.none": "versions not recorded",
  "detail.event.received": "Received.",
  "detail.event.duplicate": "Recorded as a duplicate: not processed.",
  "detail.event.from": "from {state}",
  "detail.event.by": "by the {component}",
  "detail.event.versions": "Mapping versions: {versions}.",
  "detail.event.output": "Output {version} written: {files}.",
  "detail.event.delivered": "File {file} delivered.",
  "detail.event.shadow":
    "In shadow mode: the files were written to the shadow folder, and nobody received them.",
  "detail.event.replayed": "Replayed as a new message:",
  "detail.timeline.waiting": "The worker has not processed the message yet.",
  "detail.timeline.truncated":
    "Only the first {count} moves are shown: the message has more, in the database.",
  "detail.worker.scope":
    "Found by the worker, with the rules of the flow, when it processed the message.",
  "detail.documents.cut":
    "The first {count} documents are listed: the file may have more, which were processed too.",
  "detail.documents.none":
    "No document recorded yet: they appear once the worker has read the file.",
  "detail.documents.intro":
    "Each document of the file in its two forms, side by side: open one to load it.",
  "detail.documents.heading": "Document {position}",
  "detail.documents.edifactIn": "EDIFACT message, read from the file",
  "detail.documents.canonicalIn": "Canonical document, given by the mappings",
  "detail.documents.canonicalOut": "Canonical document, read from the ERP file",
  "detail.documents.edifactOut": "EDIFACT message, written by the mappings",
  "detail.documents.reference": "reference {reference}",
  "detail.documents.missing":
    "Not recorded: the step that makes it has not run or did not succeed.",
  "detail.documents.loading": "Loading the document…",
  "detail.documents.error": "The document could not be loaded.",
  "detail.documents.notJson": "This document is not JSON: it is shown as text.",
  "detail.download": "Download {name}",
  "detail.outputs.cut": "The first {count} files are listed: the message may have more.",
  "detail.outputs.none": "No output yet: files appear once the mappings have run.",
  "detail.outputs.heading": "Output {version}, written on {date}",
  "detail.outputs.versions": "(mapping versions: {versions})",
  "detail.outputs.file": "File",
  "detail.outputs.size": "Size",
  "detail.outputs.delivered": "Delivered",
  "detail.outputs.notDelivered": "Not yet",
  "detail.outputs.actions": "Actions",
  "detail.outputs.show": "Show {name}",
  "detail.outputs.hide": "Hide {name}",
  "detail.outputs.loading": "Loading the file…",
  "detail.outputs.error": "The file could not be loaded.",
  "detail.receipt": "The partner's signed receipt",
  "detail.receipt.at": "Received on",
  "detail.receipt.disposition": "Its answer",
  "detail.receipt.mic": "Digest of what it received",
  "detail.receipt.messageId": "AS2 Message-ID",
  "detail.text.truncated":
    "Only the first {count} characters are shown: download the file to see it all.",
  "detail.tree.label": "{name}, as a tree",
  "detail.tree.tooLarge": "The rest is not shown here: download the document to see it all.",
} as const;

export type DetailKey = keyof typeof detailEn;
export type DetailMessages = Record<DetailKey, string>;

export const DETAIL_MESSAGES: Record<Language, DetailMessages> = { en: detailEn, fr: detailFr };

export type DetailTranslate = (key: DetailKey, values?: Values) => string;

/** The texts of the page, in the language of the console. */
export function useDetailText(): DetailTranslate {
  const { language } = useI18n();
  return useCallback(
    (key, values) => format(DETAIL_MESSAGES[language][key], values, language),
    [language],
  );
}
