/** The words of the worker's own codes, in French (WORKER_TITLES of plain.ts). */
export const WORKER_TITLES_FR: Readonly<Record<string, string>> = {
  PROCESSING_STOPPED: "Traitement arrêté : le worker a abandonné après ses nouvelles tentatives",
  ERP_FILE_NOT_WRITTEN: "Le fichier de l’ERP ne peut pas être écrit à partir de ce message",
  EINVOICE_NOT_WRITTEN:
    "La facture électronique n’est pas écrite\u00A0: il manque des données, ou des montants ne concordent pas",
  ERP_FILE_INVALID: "Le fichier de l’ERP ne peut pas être lu",
  ERP_FILE_EMPTY: "Le fichier de l’ERP ne contient aucun document",
  UNEXPECTED_MESSAGE: "Le message n’est pas du type que le flux lit",
  DELIVERY_FAILED: "La livraison a échoué",
  CONTRL_REJECTED: "Le partenaire a refusé l’interchange (CONTRL)",
  CONTRL_NOT_MATCHED: "Un accusé de réception qui ne s’applique pas à ce qui a été envoyé",
  NOT_A_CONTRL: "Pas un accusé de réception (CONTRL)",
  EDIFACT_NOT_WRITTEN: "Le fichier EDIFACT ne peut pas être écrit",
  DOCUMENT_NOT_EDIFACT: "Le mapping donne ce qui ne peut pas être un message EDIFACT",
  INVALID: "Le fichier n’est pas valide",
  FLOW_NOT_CONFIGURED: "Aucun flux n’est configuré pour ce message",
  SENDER_NOT_PARTNER: "L’expéditeur du fichier n’est pas le partenaire d’où il vient",
  CONTRL_NO_PARTNER: "Un accusé de réception (CONTRL) venu d’aucun partenaire",
  CONTRL_SENDER_NOT_PARTNER:
    "L’expéditeur de l’accusé de réception (CONTRL) n’est pas son partenaire",
  SENDER_AMBIGUOUS: "L’expéditeur du fichier pourrait être plus d’un partenaire",
  CONTRL_SENDER_AMBIGUOUS:
    "L’expéditeur de l’accusé de réception (CONTRL) pourrait être plus d’un partenaire",
  INTERCHANGE_RECEIVED_ALREADY: "Des interchanges du fichier ont déjà été reçus",
  TOO_MANY_INTERCHANGES:
    "Le fichier contient trop d’interchanges auxquels répondre (CONTRL)\u00A0: demandez au partenaire de le scinder",
  TEST_IN_PRODUCTION: "Un interchange de test, envoyé en production",
  MESSAGE_NOT_READ: "Le message contient ce que son répertoire ne prévoit pas",
  CONTRL_NOT_UNDERSTOOD: "Un accusé de réception (CONTRL) dont la réponse n’est pas claire",
  CONTRL_MIXED: "Le fichier mélange des accusés de réception (CONTRL) et d’autres messages",
  TOO_MANY_SENDERS: "Le fichier nomme plus d’expéditeurs qu’un partenaire n’en a",
  TOO_MANY_MESSAGES:
    "Le fichier contient trop de messages\u00A0: demandez au partenaire de le scinder",
  ARCHIVE_FILE_MISSING: "Un fichier du message manque dans l’archive\u00A0: restaurez-le",
  ARCHIVE_FILE_DAMAGED: "Un fichier du message est abîmé dans l’archive\u00A0: restaurez-le",
  TOO_MANY_DOCUMENTS:
    "Le fichier de l’ERP contient trop de documents\u00A0: écrivez-les dans plusieurs fichiers",
};
