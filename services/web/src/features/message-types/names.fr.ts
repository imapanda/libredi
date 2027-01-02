import type { NamedMessageType } from "./names.ts";

/** What each message type is, in French (MESSAGE_TYPE_NAMES_EN of names.ts). */
export const MESSAGE_TYPE_NAMES_FR: Readonly<Record<NamedMessageType, string>> = {
  ORDERS: "commande",
  ORDCHG: "modification de commande",
  ORDRSP: "réponse à la commande",
  DESADV: "avis d’expédition",
  RECADV: "avis de réception",
  INVOIC: "facture ou avoir",
  CONTRL: "accusé de réception technique",
};
