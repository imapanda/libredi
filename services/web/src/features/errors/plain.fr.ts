/** The words of the worker's own codes, in French (WORKER_TITLES of plain.ts). */
export const WORKER_TITLES_FR: Readonly<Record<string, string>> = {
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
};
