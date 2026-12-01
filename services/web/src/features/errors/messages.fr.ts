import type { ErrorsMessages } from "./messages.ts";

export const errorsFr: ErrorsMessages = {
  "errors.title": "Problèmes",
  "errors.checking": "Vérification du fichier…",
  "errors.none": "Aucun problème trouvé dans le fichier.",
  "errors.counts": "Erreurs : {errors}. Avertissements : {warnings}.",
  "errors.heading": "{severity} : {title}",
  "errors.more": "Les {shown} premiers sont listés ; le fichier en compte {count}.",
  "errors.incomplete":
    "La vérification s’est arrêtée au premier problème ci-dessous : le fichier ne peut plus être lu après lui, et la suite n’a donc pas été vérifiée.",
  "errors.scope":
    "Vérifié dans ce navigateur avec le validateur de la passerelle : la lecture du fichier, son jeu de caractères et ses enveloppes (UNB, UNG, UNH et les segments qui les ferment). La structure et les valeurs de chaque message demandent le registre de son répertoire.",
  "errors.timeout":
    "La vérification du fichier a pris trop de temps ici : il est trop grand pour le navigateur.",
  "errors.failed": "Le fichier n’a pas pu être vérifié ici.",
  "errors.severity.error": "Erreur",
  "errors.severity.warning": "Avertissement",
  "errors.where.segment": "Segment {row} ({tag})",
  "errors.where.segmentOnly": "Segment {row}",
  "errors.where.element": "élément {element}",
  "errors.where.component": "composant {component}",
  "errors.where.file": "Tout le fichier",
  "errors.where.notShown": "Un segment au-delà de ceux affichés",
  "errors.expected": "Attendu",
  "errors.found": "Trouvé",
  "errors.fix": "Que faire",
  "errors.details": "Message du validateur (en anglais)",
  "errors.code": "Code",
  "errors.mapping.title": "Mapping",
  "errors.mapping.field": "Champ {field}",
  "errors.mapping.document": "Tout le document",
  "errors.mapping.position": "caractère {position} de l’expression",
  "errors.mapping.details": "Message du traducteur (en anglais)",
  "errors.row.marked": "Contient un problème",
};
