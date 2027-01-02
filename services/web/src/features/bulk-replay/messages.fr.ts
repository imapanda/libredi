import type { BulkMessages } from "./messages.ts";

export const bulkFr: BulkMessages = {
  "bulk.column": "Sélection",
  "bulk.selectAll": "Sélectionner tous les messages affichés qui peuvent être rejoués",
  "bulk.select": "Sélectionner {name}",
  "bulk.title": "Rejouer les messages sélectionnés",
  "bulk.selected": "Sélectionnés : {count} sur {limit} au plus par rejeu.",
  "bulk.limit": "Un rejeu prend {limit} messages au plus : les autres n’ont pas été sélectionnés.",
  "bulk.intro":
    "Chaque message sélectionné est rejoué comme un nouveau message, à partir du même fichier, avec la version de mapping choisie. Les messages restent tels quels, et chaque nouveau message est lié à son original.",
  "bulk.redeliver":
    "Certains ont été livrés\u00A0: livrer aussi leurs fichiers à nouveau. Sans cocher, ils sont refusés, et les autres sont rejoués.",
  "bulk.review": "Vérifier le rejeu (sélection : {count})",
  "bulk.clear": "Vider la sélection",
  "bulk.confirmTitle": "Confirmer le rejeu en {environment}",
  "bulk.confirmCount": "Messages à rejouer : {count}.",
  "bulk.confirmNames": "Les fichiers",
  "bulk.confirmText":
    "Avec la version {version} du mapping « {mapping} ». Chacun devient un nouveau message, lié à son original ; l’action et chaque rejeu vont au journal d’audit.",
  "bulk.confirmFlow":
    "Avec les versions de mapping que le flux de chaque message exécute aujourd’hui. Chacun devient un nouveau message, lié à son original ; l’action et chaque rejeu vont au journal d’audit.",
  "bulk.confirmAgain": "Les fichiers déjà livrés seront livrés à nouveau.",
  "bulk.confirmOnce": "Aucun fichier n’est livré deux fois\u00A0: ceux déjà livrés sont refusés.",
  "bulk.confirm": "Rejouer maintenant ({count})",
  "bulk.cancel": "Annuler",
  "bulk.error": "Les messages n’ont pas pu être rejoués.",
  "bulk.unknown":
    "Le résultat n’est pas connu\u00A0: aucune réponse n’est arrivée à temps. Les messages ont peut-être été rejoués. Renvoyez la demande telle quelle\u00A0: ceux qui l’ont déjà été ne le sont pas deux fois. Avec une autre sélection ou une autre version, ils peuvent l’être.",
  "bulk.result":
    "Rejoués : {replayed}. Déjà rejoués par cette action : {already}. Refusés : {refused}.",
  "bulk.replayedAs": "{message} rejoué comme",
  "bulk.refusedBecause": "{message} refusé :",
};
