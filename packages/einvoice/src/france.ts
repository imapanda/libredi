import type { Invoice } from "@libredi/contracts/canonical/v1";
import { LAW, OPERATIONS, REVERSE_CHARGE, VAT_ON_DEBITS } from "./mentions.fr.ts";
import { dateOf, idOf, isBlank, type Problems } from "./model.ts";

/*
 * The requirements `france`: the data the French tax code lists for an invoice (annexe II, article
 * 242 nonies A; annexe IV, article 41 septies D), as far as the canonical invoice can say them.
 * They come on top of what EN 16931 requires (check.ts), which already asks for the countries, the
 * VAT number of the seller, the currency, the totals and the VAT per rate.
 *
 * This is a check of presence and shape. It does not say that an invoice is compliant: the
 * README lists what it does not look at.
 */

/** From this day the date of the corrected invoice is asked for as well (41 septies D, II). */
const SECOND_LIST_FROM = "2027-09-01";

/** Adds to `problems` what the requirements `france` find missing, in the order of the document. */
export function checkFrance(invoice: Invoice, problems: Problems): void {
  const add = problems.add.bind(problems);
  const { parties } = invoice;

  for (const role of ["supplier", "buyer"] as const) {
    const who = role === "supplier" ? "seller" : "buyer";
    const party = parties[role];
    // Only a company registered in France has a SIREN: a buyer elsewhere is not asked for one.
    const french = role === "supplier" || party.address?.country === "FR";
    const siren = idOf(party, "siren");
    if (siren === undefined) {
      if (french) {
        add(
          "MISSING_SIREN",
          `parties.${role}.identifiers`,
          `the ${who}'s SIREN is required, or a SIRET that gives it`,
          LAW.parties,
        );
      }
    } else if (!/^\d{9}$/.test(siren)) {
      add(
        "INVALID_SIREN",
        `parties.${role}.identifiers`,
        `the ${who}'s SIREN is nine digits`,
        LAW.parties,
      );
    }
    const siret = idOf(party, "siret");
    if (siret !== undefined && !/^\d{14}$/.test(siret)) {
      add(
        "INVALID_SIRET",
        `parties.${role}.identifiers`,
        `the ${who}'s SIRET is fourteen digits`,
        LAW.parties,
      );
    }
    const missing = (["street", "postalCode", "city"] as const).filter((part) =>
      isBlank(party.address?.[part]),
    );
    if (missing.length > 0) {
      add(
        "MISSING_ADDRESS",
        `parties.${role}.address`,
        `the ${who}'s address is required, and has no ${missing.join(", no ")}`,
        LAW.parties,
      );
    }
  }

  const category = invoice.operationCategory;
  if (category === undefined) {
    add(
      "MISSING_OPERATION_CATEGORY",
      "operationCategory",
      "what is invoiced is required: goods, services or both (mixed)",
      LAW.operationCategory,
    );
  }
  // The address is asked for when it is not the buyer's: an invoice for goods without one does not
  // say whether that is so, and the format can (deliveredToBuyer).
  if (category !== "services") {
    const address = parties.shipTo?.address;
    const missing = (["street", "postalCode", "city"] as const).filter((part) =>
      isBlank(address?.[part]),
    );
    if (missing.length > 0) {
      add(
        "MISSING_DELIVERY_ADDRESS",
        "parties.shipTo.address",
        address === undefined
          ? "the address the goods are delivered to is needed when it is not the buyer's, and the invoice gives none: if it is the buyer's, the format says so (deliveredToBuyer)"
          : `the address the goods are delivered to has no ${missing.join(", no ")}`,
        LAW.deliveryAddress,
      );
    }
  }
  if (category !== undefined && category !== "goods" && invoice.vatOnDebits === undefined) {
    add(
      "MISSING_VAT_ON_DEBITS",
      "vatOnDebits",
      "an invoice for services says whether the seller opted to pay the VAT on debits: true or false",
      LAW.vatOnDebits,
    );
  }

  const corrected = (invoice.references ?? [])
    .map((reference, i) => ({ ...reference, path: `references[${i}]` }))
    .filter((reference) => reference.type === "invoice");
  if (invoice.invoiceKind === "creditNote") {
    if (corrected.length === 0) {
      add(
        "MISSING_CORRECTED_INVOICE",
        "references",
        "a credit note names the invoice it corrects",
        LAW.correctedInvoice,
      );
    }
    if (dateOf(invoice.issueDate) >= SECOND_LIST_FROM) {
      for (const { date, path } of corrected) {
        if (date !== undefined) continue;
        add(
          "MISSING_CORRECTED_INVOICE",
          `${path}.date`,
          "a credit note gives the date of the invoice it corrects",
          LAW.correctedInvoiceDate,
        );
      }
    }
  }

  for (const [i, line] of invoice.lines.entries()) {
    if (!isBlank(line.product.description)) continue;
    add(
      "MISSING_ITEM_NAME",
      `lines[${i}].product.description`,
      "the name of what is invoiced is required, an item number does not say it",
      LAW.itemName,
    );
  }

  for (const [i, subtotal] of invoice.taxSubtotals.entries()) {
    const given = subtotal.exemptionReason !== undefined;
    // `exempt` without a reason is refused by EN 16931 already (BR-E-10).
    if (given || !["intraCommunity", "export", "notSubject"].includes(subtotal.category)) continue;
    add(
      "MISSING_EXEMPTION_REASON",
      `taxSubtotals[${i}].exemptionReason`,
      "an operation without VAT gives the reason why it has none",
      LAW.exemption,
    );
  }
}

/** The invoice with what the article asks to mention: what is invoiced, the option, the reverse charge. */
export function addFrenchMentions(invoice: Invoice): Invoice {
  const mentions = [
    ...(invoice.operationCategory === undefined ? [] : [OPERATIONS[invoice.operationCategory]]),
    ...(invoice.vatOnDebits === true && invoice.operationCategory !== "goods"
      ? [VAT_ON_DEBITS]
      : []),
  ].filter((mention) => !(invoice.notes ?? []).includes(mention));
  // The place of this mention is the reason of the tax. When the message gives a reason of its own,
  // which stays, the mention is a note.
  const reasons = invoice.taxSubtotals.flatMap(({ category, exemptionReason }) =>
    category === "reverseCharge" && exemptionReason !== undefined ? [exemptionReason] : [],
  );
  const said = [...reasons, ...(invoice.notes ?? [])].some((text) =>
    text.toLowerCase().includes(REVERSE_CHARGE.toLowerCase()),
  );
  if (reasons.length > 0 && !said) mentions.push(REVERSE_CHARGE);
  return {
    ...invoice,
    ...(mentions.length === 0 ? {} : { notes: [...(invoice.notes ?? []), ...mentions] }),
    taxSubtotals: invoice.taxSubtotals.map((subtotal) =>
      subtotal.category === "reverseCharge" && subtotal.exemptionReason === undefined
        ? { ...subtotal, exemptionReason: REVERSE_CHARGE }
        : subtotal,
    ) as Invoice["taxSubtotals"],
  };
}
