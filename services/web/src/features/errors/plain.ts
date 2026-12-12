import { ISSUE_CODES, type IssueCode } from "@libredi/edifact";
import type { Language } from "../../i18n/i18n.tsx";
import {
  explainIssue,
  explainMappingError,
  MAPPING_ERROR_CODES,
  type MappingErrorCode,
} from "./catalogue.ts";

/*
 * Why a message failed, in a few words of the console's language, for the lists that show many
 * messages (#120): the title of the catalogue for a problem of the file or of a mapping, and of
 * the worker's own codes below; the worker's sentence (English) for any other code.
 */

/** The codes the worker records when a message fails for another reason than its file. */
const WORKER_TITLES: Record<Language, Readonly<Record<string, string>>> = {
  en: {
    PROCESSING_STOPPED: "Processing stopped: the worker gave up after its retries",
    ERP_FILE_NOT_WRITTEN: "The ERP file cannot be written from this message",
    ERP_FILE_INVALID: "The ERP file cannot be read",
    ERP_FILE_EMPTY: "The ERP file holds no document",
    UNEXPECTED_MESSAGE: "The message is not of the type the flow reads",
    DELIVERY_FAILED: "The delivery failed",
    CONTRL_REJECTED: "The partner refused the interchange (CONTRL)",
    CONTRL_NOT_MATCHED: "An acknowledgement that matches nothing sent",
    NOT_A_CONTRL: "Not an acknowledgement (CONTRL)",
    EDIFACT_NOT_WRITTEN: "The EDIFACT file cannot be written",
    DOCUMENT_NOT_EDIFACT: "The mapping gives what cannot be an EDIFACT message",
    INVALID: "The file is not valid",
    FLOW_NOT_CONFIGURED: "No flow is set up for this message",
    SENDER_NOT_PARTNER: "The sender of the file is not the partner it came from",
    CONTRL_NO_PARTNER: "An acknowledgement (CONTRL) that came from no partner",
    CONTRL_SENDER_NOT_PARTNER: "The sender of the acknowledgement (CONTRL) is not its partner",
  },
  fr: {
    PROCESSING_STOPPED: "Traitement arrêté : le worker a abandonné après ses nouvelles tentatives",
    ERP_FILE_NOT_WRITTEN: "Le fichier de l’ERP ne peut pas être écrit à partir de ce message",
    ERP_FILE_INVALID: "Le fichier de l’ERP ne peut pas être lu",
    ERP_FILE_EMPTY: "Le fichier de l’ERP ne contient aucun document",
    UNEXPECTED_MESSAGE: "Le message n’est pas du type que le flux lit",
    DELIVERY_FAILED: "La livraison a échoué",
    CONTRL_REJECTED: "Le partenaire a refusé l’interchange (CONTRL)",
    CONTRL_NOT_MATCHED: "Un accusé de réception qui ne correspond à rien d’envoyé",
    NOT_A_CONTRL: "Pas un accusé de réception (CONTRL)",
    EDIFACT_NOT_WRITTEN: "Le fichier EDIFACT ne peut pas être écrit",
    DOCUMENT_NOT_EDIFACT: "Le mapping donne ce qui ne peut pas être un message EDIFACT",
    INVALID: "Le fichier n’est pas valide",
    FLOW_NOT_CONFIGURED: "Aucun flux n’est configuré pour ce message",
    SENDER_NOT_PARTNER: "L’expéditeur du fichier n’est pas le partenaire d’où il vient",
    CONTRL_NO_PARTNER: "Un accusé de réception (CONTRL) venu d’aucun partenaire",
    CONTRL_SENDER_NOT_PARTNER:
      "L’expéditeur de l’accusé de réception (CONTRL) n’est pas son partenaire",
  },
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

/** The worker's codes the console has words for, for the tests of both languages. */
export const WORKER_CODES = Object.keys(WORKER_TITLES.en);
export const WORKER_TITLES_FOR_TESTS = WORKER_TITLES;
