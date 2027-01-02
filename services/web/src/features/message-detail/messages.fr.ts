import type { DetailMessages } from "./messages.ts";

export const detailFr: DetailMessages = {
  "detail.tabs": "Vues du message",
  "detail.tab.timeline": "Ce qui s’est passé",
  "detail.tab.raw": "Fichier tel que reçu",
  "detail.tab.documents": "Documents",
  "detail.tab.outputs": "Sorties",
  "detail.history.loading": "Chargement de ce qui est arrivé au message…",
  "detail.history.error": "Ce qui est arrivé au message n’a pas pu être chargé.",
  "detail.failure.title": "Pourquoi il a échoué",
  "detail.failure.code": "Code",
  "detail.failure.where": "Voir où dans le fichier",
  "detail.failure.stopped":
    "Le worker a abandonné ce message après ses nouvelles tentatives : un service dont il a besoin, ou le disque, était sans doute indisponible. Une fois la cause corrigée, rejouez-le avec les versions de son flux : il repart de son fichier, comme un nouveau message.",
  "detail.failure.fixThenReplay":
    "Une fois la cause corrigée, rejouez ce message (les opérateurs en test, les administrateurs de la production en production)\u00A0: le même fichier envoyé à nouveau est enregistré comme un doublon de celui-ci, et rien ne s’exécute. Un fichier corrigé par le partenaire est un nouveau message.",
  "detail.failure.fileProblem":
    "Le problème est dans le fichier lui-même\u00A0: un rejeu échouerait de la même façon. Demandez au partenaire un fichier corrigé, qui arrivera comme un nouveau message.",
  "detail.failure.partlyReceived":
    "Un interchange de ce fichier a déjà été traité, ou y figure deux fois. Ne le rejouez pas\u00A0: un rejeu traite tout le fichier, et livre cet interchange une seconde fois. Demandez au partenaire les nouveaux interchanges, une fois chacun, dans un fichier à part, qui arrivera comme un nouveau message.",
  "detail.failure.sendersReading": "Lecture de l’expéditeur dans le fichier…",
  "detail.failure.sendersUnread":
    "L’expéditeur n’a pas pu être lu dans le fichier ici\u00A0: voyez son segment UNB dans le fichier.",
  "detail.failure.senders": "Le fichier donne comme expéditeur (UNB)\u00A0: {senders}.",
  "detail.failure.party": "{id} (qualifiant {qualifier})",
  "detail.failure.sendersHint":
    "Si cet identifiant est celui du partenaire, ajoutez-le à ses identifiants dans Partenaires, puis rejouez ce message. Sinon, le fichier est arrivé par le point d’échange d’un autre partenaire.",
  "detail.replays": "Rejoué comme",
  "detail.processedWith": "Traité avec",
  "detail.processed.flow": "le flux « {name} »",
  "detail.processed.flowId": "le flux {id}",
  "detail.processed.versions": "les versions de mapping {versions}",
  "detail.replayedWith": "Rejoué avec",
  "detail.replayedWith.none": "versions non enregistrées",
  "detail.event.received": "Reçu.",
  "detail.event.duplicate": "Enregistré comme doublon : non traité.",
  "detail.event.from": "depuis {state}",
  "detail.event.by": "par le service {component}",
  "detail.event.versions": "Versions de mapping : {versions}.",
  "detail.event.output": "Sortie {version} écrite : {files}.",
  "detail.event.delivered": "Fichier {file} livré.",
  "detail.event.shadow":
    "En mode fantôme\u00A0: les fichiers ont été écrits dans le dossier fantôme, et personne ne les a reçus.",
  "detail.event.replayed": "Rejoué comme un nouveau message :",
  "detail.timeline.waiting": "Le worker n’a pas encore traité le message.",
  "detail.timeline.truncated":
    "Seuls les {count} premiers passages sont affichés : le message en a d’autres, dans la base de données.",
  "detail.worker.scope":
    "Trouvés par le worker, avec les règles du flux, quand il a traité le message.",
  "detail.documents.cut":
    "Les {count} premiers documents sont listés\u00A0: le fichier en a peut-être d’autres, traités eux aussi.",
  "detail.documents.none":
    "Aucun document enregistré pour l’instant : ils apparaissent une fois le fichier lu par le worker.",
  "detail.documents.intro":
    "Chaque document du fichier sous ses deux formes, côte à côte : ouvrez-en un pour le charger.",
  "detail.documents.heading": "Document {position}",
  "detail.documents.edifactIn": "Message EDIFACT, lu dans le fichier",
  "detail.documents.canonicalIn": "Document canonique, donné par les mappings",
  "detail.documents.canonicalOut": "Document canonique, lu dans le fichier de l’ERP",
  "detail.documents.edifactOut": "Message EDIFACT, écrit par les mappings",
  "detail.documents.reference": "référence {reference}",
  "detail.documents.missing":
    "Non enregistré : l’étape qui le produit n’a pas tourné ou n’a pas abouti.",
  "detail.documents.loading": "Chargement du document…",
  "detail.documents.error": "Le document n’a pas pu être chargé.",
  "detail.documents.notJson": "Ce document n’est pas du JSON : il est affiché comme texte.",
  "detail.download": "Télécharger {name}",
  "detail.outputs.cut":
    "Les {count} premiers fichiers sont listés\u00A0: le message en a peut-être d’autres.",
  "detail.outputs.none":
    "Pas encore de sortie : les fichiers apparaissent une fois les mappings exécutés.",
  "detail.outputs.heading": "Sortie {version}, écrite le {date}",
  "detail.outputs.versions": "(versions de mapping : {versions})",
  "detail.outputs.file": "Fichier",
  "detail.outputs.size": "Taille",
  "detail.outputs.delivered": "Livré",
  "detail.outputs.notDelivered": "Pas encore",
  "detail.outputs.actions": "Actions",
  "detail.outputs.show": "Afficher {name}",
  "detail.outputs.hide": "Masquer {name}",
  "detail.outputs.loading": "Chargement du fichier…",
  "detail.outputs.error": "Le fichier n’a pas pu être chargé.",
  "detail.receipt": "L’accusé de réception signé du partenaire",
  "detail.receipt.at": "Reçu le",
  "detail.receipt.disposition": "Sa réponse",
  "detail.receipt.mic": "Empreinte de ce qu’il a reçu",
  "detail.receipt.messageId": "Message-ID AS2",
  "detail.text.truncated":
    "Seuls les {count} premiers caractères sont affichés : téléchargez le fichier pour le voir en entier.",
  "detail.tree.label": "{name}, en arbre",
  "detail.tree.tooLarge":
    "La suite n’est pas affichée ici : téléchargez le document pour le voir en entier.",
};
