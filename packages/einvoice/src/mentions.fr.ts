import type { OperationCategory } from "./format.ts";

/*
 * French words that the invoices of the requirements `france` carry, and the references of the
 * texts that ask for them. The two mentions the article gives in quotes (11° bis, 13°) are copied as
 * they are; the words for what is invoiced are ours.
 *
 * Source: code général des impôts, annexe II, article 242 nonies A, version in force since
 * 1 January 2025 (LEGIARTI000050811276), read in the open data of the DILA (LEGI, Licence Ouverte).
 */

const ARTICLE = "CGI, annexe II, art. 242 nonies A, I";

/** Where each datum is asked for. */
export const LAW = {
  parties: `${ARTICLE}-1°`,
  deliveryAddress: `${ARTICLE}-7° bis`,
  itemName: `${ARTICLE}-8°`,
  operationCategory: `${ARTICLE}-8° bis`,
  vatOnDebits: `${ARTICLE}-11° bis`,
  exemption: `${ARTICLE}-12°`,
  taxInEuros: "CGI, art. 289, IV ; BOI-TVA-DECLA-30-20-20-10, § 380",
  correctedInvoice: "CGI, annexe IV, art. 41 septies D, I",
  correctedInvoiceDate: "CGI, annexe IV, art. 41 septies D, II",
} as const;

/** What is invoiced (8° bis): the article asks for the information and gives no wording. */
export const OPERATIONS: Readonly<Record<OperationCategory, string>> = {
  goods: "Livraisons de biens",
  services: "Prestations de services",
  mixed: "Livraisons de biens et prestations de services",
};

/** The supplier opted to pay the tax on debits (11° bis). */
export const VAT_ON_DEBITS = "Option pour le paiement de la taxe d'après les débits";

/** The customer pays the tax (13°). */
export const REVERSE_CHARGE = "Autoliquidation";
