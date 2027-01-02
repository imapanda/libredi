import type { Language } from "../../i18n/i18n.tsx";
import { MESSAGE_TYPE_NAMES_FR } from "./names.fr.ts";

/*
 * What a message type is, in words: a person who does not know EDIFACT reads "receiving advice"
 * where the file says RECADV. The types are those of the reference flows (examples/flows) and the
 * acknowledgement; any other type shows its code alone. The French names are in names.fr.ts.
 */

export const MESSAGE_TYPE_NAMES_EN = {
  ORDERS: "order",
  ORDCHG: "order change",
  ORDRSP: "order response",
  DESADV: "despatch advice",
  RECADV: "receiving advice",
  INVOIC: "invoice or credit note",
  PRICAT: "price catalogue",
  INVRPT: "inventory report",
  SLSRPT: "sales report",
  REMADV: "remittance advice",
  PARTIN: "party information",
  IFTMIN: "transport instruction",
  CONTRL: "acknowledgement",
} as const;

export type NamedMessageType = keyof typeof MESSAGE_TYPE_NAMES_EN;

const NAMES: Record<Language, Readonly<Record<NamedMessageType, string>>> = {
  en: MESSAGE_TYPE_NAMES_EN,
  fr: MESSAGE_TYPE_NAMES_FR,
};

/** The types that have a name, in the order of a trade: the order first. */
export const NAMED_MESSAGE_TYPES = Object.keys(MESSAGE_TYPE_NAMES_EN) as NamedMessageType[];

/** What a message type is, in the language of the console; undefined for a type it does not know. */
export function messageTypeName(type: string | null, language: Language): string | undefined {
  return type !== null && Object.hasOwn(MESSAGE_TYPE_NAMES_EN, type)
    ? NAMES[language][type as NamedMessageType]
    : undefined;
}
