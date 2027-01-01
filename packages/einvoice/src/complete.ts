import type { Invoice, Party, TaxCategory } from "@libredi/contracts/canonical/v1";
import type { EInvoiceData } from "./format.ts";
import { type EInvoiceProblem, idOf, plainId } from "./model.ts";

/*
 * Completes an invoice with what the company knows and the message does not say: who the parties
 * are (a retail INVOIC often names them by GLN only), what is invoiced, where it is delivered.
 * Everything added comes from the format's `data`, or is another way to write what the invoice
 * says (the SIREN inside a SIRET, the address of a place that is the buyer). What the invoice
 * says is never replaced: where the two disagree on who a company is, the invoice is refused.
 */

/** What was added to an invoice, and from where. */
export interface Addition {
  /** As a path in the canonical invoice. */
  readonly path: string;
  /** `data`: the format's data; `invoice`: the invoice says it in another place. */
  readonly from: "data" | "invoice";
}

export interface Completed {
  readonly invoice: Invoice;
  readonly added: readonly Addition[];
  /** What the invoice and the data disagree on, or leave open. */
  readonly problems: readonly EInvoiceProblem[];
}

type Role = "supplier" | "buyer" | "shipTo";
type Identifier = NonNullable<Party["identifiers"]>[number];

const sameText = (a: string, b: string) =>
  a.trim().replace(/\s+/g, " ").toUpperCase() === b.trim().replace(/\s+/g, " ").toUpperCase();

const shareIdentifier = (a: Party, b: Party) =>
  (a.identifiers ?? []).some((mine) =>
    (b.identifiers ?? []).some(
      (theirs) => mine.scheme === theirs.scheme && plainId(mine.value) === plainId(theirs.value),
    ),
  );

/**
 * The record of a party: the one of its GLN; else, when one of the two has no GLN, the only one
 * that shares an identifier with it. Two records that could be it are none: nothing is guessed.
 */
function recordOf(party: Party, records: readonly Party[]): Party | undefined {
  if (party.gln !== undefined) {
    const found = records.find((record) => record.gln === party.gln);
    if (found !== undefined) return found;
  }
  const close = records.filter(
    (record) =>
      (party.gln === undefined || record.gln === undefined) && shareIdentifier(party, record),
  );
  return close.length === 1 ? close[0] : undefined;
}

/** Schemes that say who a company is for the administration: two values are two companies. */
const LEGAL = ["siren", "siret", "vat"] as const;

/** `party` with what it lacks of `record`, a description of the same company or place. */
function complete(
  party: Party,
  record: Party,
  path: string,
  from: Addition["from"],
  skip: ReadonlySet<string>,
): { party: Party; added: Addition[]; problems: EInvoiceProblem[] } {
  const added: Addition[] = [];
  const problems: EInvoiceProblem[] = [];
  const result: Party = { ...party };
  const note = (what: string) => added.push({ path: `${path}.${what}`, from });
  if (result.gln === undefined && record.gln !== undefined) {
    result.gln = record.gln;
    note("gln");
  }
  if (result.name === undefined && record.name !== undefined) {
    result.name = record.name;
    note("name");
  }
  if (record.address !== undefined) {
    const mine = party.address ?? {};
    const theirs = record.address;
    const parts = ["street", "postalCode", "city", "country"] as const;
    // The missing parts of an address come from the record only when the parts the invoice gives
    // are the record's: half of one address and half of another is no address.
    const same = parts.every((part) => {
      const a = mine[part];
      const b = theirs[part];
      return a === undefined || b === undefined || sameText(a, b);
    });
    if (same) {
      const address = { ...mine };
      for (const part of parts) {
        const value = theirs[part];
        if (address[part] !== undefined || value === undefined) continue;
        address[part] = value;
        note(`address.${part}`);
      }
      result.address = address;
    }
  }
  const identifiers: Identifier[] = [...(party.identifiers ?? [])];
  for (const identifier of record.identifiers ?? []) {
    if (skip.has(identifier.scheme)) continue;
    const mine = idOf(party, identifier.scheme);
    if (mine === undefined) {
      identifiers.push(identifier);
      note(`identifiers.${identifier.scheme}`);
    } else if (
      LEGAL.some((scheme) => scheme === identifier.scheme) &&
      mine !== plainId(identifier.value)
    ) {
      problems.push({
        code: "PARTY_DATA_CONFLICT",
        path: `${path}.identifiers`,
        message: `the invoice and the data of its format give two ${identifier.scheme.toUpperCase()} numbers for the same party: correct the one that is wrong`,
      });
    }
  }
  if (identifiers.length > 0) result.identifiers = identifiers;
  return { party: result, added, problems };
}

/** Whether two parties of an invoice are the same: by GLN when both have one. */
const sameParty = (a: Party, b: Party) =>
  a.gln !== undefined && b.gln !== undefined ? a.gln === b.gln : shareIdentifier(a, b);

/**
 * The invoice completed with the data of its format. The result is checked by nobody here: what
 * is still missing is for `checkEn16931` and the requirements (france.ts) to say.
 */
export function completeInvoice(invoice: Invoice, data: EInvoiceData = {}): Completed {
  const added: Addition[] = [];
  const problems: EInvoiceProblem[] = [];
  const records = data.parties ?? [];
  // An invoice outside VAT gives no VAT number (BR-O-02): none is added to it.
  const outsideVat = invoice.taxSubtotals.every((subtotal) => subtotal.category === "notSubject");
  const skip = new Set(outsideVat ? ["vat"] : []);
  const { supplier, buyer, invoicee, shipTo } = invoice.parties;
  const parties: Invoice["parties"] = { supplier, buyer, ...(shipTo && { shipTo }) };

  const fill = (role: Role, record: Party | undefined, from: Addition["from"]) => {
    const party = parties[role];
    if (party === undefined || record === undefined) return;
    const completed = complete(party, record, `parties.${role}`, from, skip);
    parties[role] = completed.party;
    added.push(...completed.added);
    problems.push(...completed.problems);
  };

  // EN 16931 has one customer, the buyer, where a message may name two: who ordered and who is
  // invoiced. The format says which one the invoice is for; without it, neither is dropped unsaid.
  if (invoicee !== undefined) {
    if (sameParty(buyer, invoicee)) {
      fill("buyer", invoicee, "invoice");
    } else if (data.customer === "invoicee") {
      parties.buyer = invoicee;
      added.push({ path: "parties.buyer", from: "invoice" });
    } else if (data.customer === undefined) {
      problems.push({
        code: "CUSTOMER_AMBIGUOUS",
        path: "parties.invoicee",
        message:
          "the invoice names an invoicee that is not its buyer, and an electronic invoice has one customer: say which in the data of the format (customer: buyer or invoicee)",
      });
    }
  }

  for (const role of ["supplier", "buyer", "shipTo"] as const) {
    const party = parties[role];
    if (party !== undefined) fill(role, recordOf(party, records), "data");
  }
  for (const role of ["supplier", "buyer"] as const) {
    const party = parties[role] as Party;
    const siret = idOf(party, "siret");
    // A SIRET is the SIREN of the company and the five digits of the establishment.
    if (siret === undefined || !/^\d{14}$/.test(siret)) continue;
    const siren = idOf(party, "siren");
    const own = siret.slice(0, 9);
    if (siren === undefined) {
      parties[role] = {
        ...party,
        identifiers: [...(party.identifiers ?? []), { scheme: "siren", value: own }],
      };
      added.push({ path: `parties.${role}.identifiers.siren`, from: "invoice" });
    } else if (siren !== own) {
      problems.push({
        code: "PARTY_DATA_CONFLICT",
        path: `parties.${role}.identifiers`,
        message: "the SIRET does not start with the SIREN: they are not of the same company",
      });
    }
  }

  const address = parties.buyer.address;
  if (parties.shipTo === undefined) {
    if (data.deliveredToBuyer === true && address !== undefined) {
      const { gln, name } = parties.buyer;
      parties.shipTo = { ...(gln && { gln }), ...(name && { name }), address };
      added.push({ path: "parties.shipTo", from: "data" });
    }
  } else if (parties.shipTo.gln !== undefined && parties.shipTo.gln === parties.buyer.gln) {
    const { name } = parties.buyer;
    fill("shipTo", { ...(name && { name }), ...(address && { address }) }, "invoice");
  }

  const completed: Invoice = { ...invoice, parties };
  if (completed.operationCategory === undefined && data.operationCategory !== undefined) {
    completed.operationCategory = data.operationCategory;
    added.push({ path: "operationCategory", from: "data" });
  }
  if (completed.vatOnDebits === undefined && data.vatOnDebits !== undefined) {
    completed.vatOnDebits = data.vatOnDebits;
    added.push({ path: "vatOnDebits", from: "data" });
  }
  const reasons: Partial<Record<TaxCategory, string>> = data.exemptionReasons ?? {};
  completed.taxSubtotals = invoice.taxSubtotals.map((subtotal, i) => {
    const reason = reasons[subtotal.category];
    if (subtotal.exemptionReason !== undefined || reason === undefined) return subtotal;
    added.push({ path: `taxSubtotals[${i}].exemptionReason`, from: "data" });
    return { ...subtotal, exemptionReason: reason };
  }) as Invoice["taxSubtotals"];
  const notes = (data.notes ?? []).filter((text) => !(invoice.notes ?? []).includes(text));
  if (notes.length > 0) {
    completed.notes = [...(invoice.notes ?? []), ...notes];
    added.push({ path: "notes", from: "data" });
  }
  return { invoice: completed, added, problems };
}
