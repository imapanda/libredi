import { useCallback } from "react";
import { format, type Language, useI18n, type Values } from "../../i18n/i18n.tsx";
import { bulkFr } from "./messages.fr.ts";

/*
 * The texts of the bulk replay of the message list (#124), kept with the feature; the French
 * ones are in messages.fr.ts. The rules of src/i18n apply, and messages.test.ts checks them.
 */

export const bulkEn = {
  "bulk.column": "Select",
  "bulk.selectAll": "Select every message shown that can be replayed",
  "bulk.select": "Select {name}",
  "bulk.title": "Replay the selected messages",
  "bulk.selected": "Selected: {count} of {limit} at most per replay.",
  "bulk.limit": "A replay takes {limit} messages at most: the others were not selected.",
  "bulk.intro":
    "Each selected message is replayed as a new one, from the same file, with the mapping version you choose. The messages stay as they are, and each new one is linked to its original.",
  "bulk.redeliver":
    "Some of them were delivered: deliver their files again too. Left unticked, they are refused, and the others go on.",
  "bulk.review": "Review the replay (selected: {count})",
  "bulk.clear": "Clear the selection",
  "bulk.confirmTitle": "Confirm the replay in {environment}",
  "bulk.confirmCount": "Messages to replay: {count}.",
  "bulk.confirmNames": "The files",
  "bulk.confirmText":
    "With version {version} of the mapping “{mapping}”. Each becomes a new message, linked to its original; the action and each replay go to the audit log.",
  "bulk.confirmFlow":
    "With the mapping versions each message's flow runs now. Each becomes a new message, linked to its original; the action and each replay go to the audit log.",
  "bulk.confirmAgain": "Files delivered already will be delivered again.",
  "bulk.confirmOnce": "No file is delivered twice: those delivered already are refused.",
  "bulk.confirm": "Replay now ({count})",
  "bulk.cancel": "Cancel",
  "bulk.error": "The messages could not be replayed.",
  "bulk.unknown":
    "The outcome is not known: no answer came in time. The messages may have been replayed. Send it again as it is: those already replayed are not replayed twice. With another selection or version, they may be.",
  "bulk.result":
    "Replayed: {replayed}. Already replayed by this action: {already}. Refused: {refused}.",
  "bulk.replayedAs": "{message} replayed as",
  "bulk.refusedBecause": "{message} refused:",
} as const;

export type BulkKey = keyof typeof bulkEn;
export type BulkMessages = Record<BulkKey, string>;

export const BULK_MESSAGES: Record<Language, BulkMessages> = { en: bulkEn, fr: bulkFr };

export type BulkTranslate = (key: BulkKey, values?: Values) => string;

/** The texts of the bulk replay, in the language of the console. */
export function useBulkText(): BulkTranslate {
  const { language } = useI18n();
  return useCallback(
    (key, values) => format(BULK_MESSAGES[language][key], values, language),
    [language],
  );
}
