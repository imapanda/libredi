import { ISSUE_CODES, type IssueCode } from "@libredi/edifact";
import type { Language } from "../../i18n/i18n.tsx";
import {
  explainIssue,
  explainMappingError,
  MAPPING_ERROR_CODES,
  type MappingErrorCode,
} from "./catalogue.ts";
import { WORKER_TITLES_FR } from "./plain.fr.ts";

/*
 * Why a message failed, in a few words of the console's language, for the lists that show many
 * messages (#120): the title of the catalogue for a problem of the file or of a mapping, and of
 * the worker's own codes below; the worker's sentence (English) for any other code.
 */

/** The codes the worker records when a message fails for another reason than its file. */
const WORKER_TITLES: Record<Language, Readonly<Record<string, string>>> = {
  en: {
    PROCESSING_STOPPED: "Processing stopped: the worker gave up after its retries",
    RECOVERED: "Back after a recovery of the database: look whether it was delivered",
    ERP_FILE_NOT_WRITTEN: "The ERP file cannot be written from this message",
    EINVOICE_NOT_WRITTEN:
      "The electronic invoice is not written: data is missing, or amounts do not add up",
    ERP_FILE_INVALID: "The ERP file cannot be read",
    ERP_FILE_EMPTY: "The ERP file holds no document",
    UNEXPECTED_MESSAGE: "The message is not of the type the flow reads",
    DELIVERY_FAILED: "The delivery failed",
    CONTRL_REJECTED: "The partner refused the interchange (CONTRL)",
    CONTRL_NOT_MATCHED: "An acknowledgement that does not apply to what was sent",
    NOT_A_CONTRL: "Not an acknowledgement (CONTRL)",
    EDIFACT_NOT_WRITTEN: "The EDIFACT file cannot be written",
    DOCUMENT_NOT_EDIFACT: "The mapping gives what cannot be an EDIFACT message",
    INVALID: "The file is not valid",
    FLOW_NOT_CONFIGURED: "No flow is set up for this message",
    SENDER_NOT_PARTNER: "The sender of the file is not the partner it came from",
    CONTRL_NO_PARTNER: "An acknowledgement (CONTRL) that came from no partner",
    CONTRL_SENDER_NOT_PARTNER: "The sender of the acknowledgement (CONTRL) is not its partner",
    SENDER_AMBIGUOUS: "The sender of the file could be more than one partner",
    CONTRL_SENDER_AMBIGUOUS:
      "The sender of the acknowledgement (CONTRL) could be more than one partner",
    INTERCHANGE_RECEIVED_ALREADY: "Some interchanges of the file were received already",
    TOO_MANY_INTERCHANGES:
      "The file holds too many interchanges to answer (CONTRL): ask the partner to split it",
    TOO_MANY_MESSAGES: "The file holds too many messages: ask the partner to split it",
    ARCHIVE_FILE_MISSING: "A file of the message is missing from the archive: restore it",
    ARCHIVE_FILE_DAMAGED: "A file of the message is damaged in the archive: restore it",
    TOO_MANY_DOCUMENTS: "The ERP file holds too many documents: write them in several files",
    TOO_MANY_SENDERS: "The file names more senders than one partner has",
    TEST_IN_PRODUCTION: "A test interchange, sent to production",
    MESSAGE_NOT_READ: "The message has what its directory gives no place to",
    CONTRL_NOT_UNDERSTOOD: "An acknowledgement (CONTRL) whose answer is not clear",
    CONTRL_MIXED: "The file mixes acknowledgements (CONTRL) and other messages",
    // The connectors' codes of a failed delivery (services/connectors, classify).
    HOST_KEY_MISMATCH: "Not delivered: the server's host key changed",
    TLS_UNTRUSTED: "Not delivered: the server's certificate is not trusted",
    AUTHENTICATION_FAILED: "Not delivered: the server refused the login",
    FOLDER_MISSING: "Not delivered: the folder does not exist there",
    PERMISSION_DENIED: "Not delivered: the account may not write there",
    DISK_FULL: "Not delivered: the disk there is full",
    CONFLICT: "Not delivered: another file has that name there",
    DESTINATION_FORBIDDEN: "Not delivered: the destination is not allowed",
    REJECTED: "Not delivered: the destination refused the file",
    UNAVAILABLE: "Not delivered: the destination could not take the file",
    UNREACHABLE: "Not delivered: the destination could not be reached",
    FILE_UNAVAILABLE: "Not delivered: the file is missing from the archive",
    ARCHIVE_UNAVAILABLE: "Not delivered: the archive could not be read",
  },
  fr: WORKER_TITLES_FR,
};

const isIssue = (code: string): code is IssueCode =>
  (ISSUE_CODES as readonly string[]).includes(code);
const isMapping = (code: string): code is MappingErrorCode =>
  (MAPPING_ERROR_CODES as readonly string[]).includes(code);

/**
 * The few words that say why a message failed: `known` when they are the console's, in its
 * language; otherwise the worker's own sentence, which is English.
 */
export function plainError(
  error: { readonly code: string; readonly message: string },
  language: Language,
): { readonly text: string; readonly known: boolean } {
  if (isIssue(error.code)) return { text: explainIssue(error.code, language).title, known: true };
  if (isMapping(error.code)) {
    return { text: explainMappingError(error.code, language).title, known: true };
  }
  const title = WORKER_TITLES[language][error.code];
  return title === undefined ? { text: error.message, known: false } : { text: title, known: true };
}

/**
 * Whether the failure is in the file itself (its syntax, its envelopes, its size): a replay runs
 * the same bytes and fails the same way, so the partner has to send a corrected file.
 */
export function isFileProblem(code: string): boolean {
  return (
    isIssue(code) ||
    code === "INVALID" ||
    code === "TOO_MANY_MESSAGES" ||
    code === "TOO_MANY_INTERCHANGES" ||
    code === "TOO_MANY_SENDERS" ||
    code === "CONTRL_MIXED" ||
    code === "CONTRL_NOT_UNDERSTOOD"
  );
}

/**
 * Whether the file mixes interchanges processed before with new ones (#665): a replay, which takes
 * the whole file, would deliver those again. The partner has to send the new ones on their own.
 */
export function isPartlyReceived(error: { readonly code: string } | null): boolean {
  return error?.code === "INTERCHANGE_RECEIVED_ALREADY";
}

/** The worker's codes the console has words for, for the tests of both languages. */
export const WORKER_CODES = Object.keys(WORKER_TITLES.en);
export const WORKER_TITLES_FOR_TESTS = WORKER_TITLES;
