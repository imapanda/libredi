import type { Invoice, Party, TaxCategory } from "@libredi/contracts/canonical/v1";
import type { EInvoiceData } from "./format.ts";
import { type EInvoiceProblem, idOf, plainId, sameParty, shareIdentifier } from "./model.ts";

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
  /** What the invoice and the data disagree on. */
  readonly problems: readonly EInvoiceProblem[];
  /** The parties whose address is not that of their record, which was not used then. */
  readonly otherAddress: readonly Role[];
}

type Role = "supplier" | "buyer" | "shipTo";
type Identifier = NonNullable<Party["identifiers"]>[number];

const sameText = (a: string, b: string) =>
  a.trim().replace(/\s+/g, " ").toUpperCase() === b.trim().replace(/\s+/g, " ").toUpperCase();

/**
 * The record of a party, or none when it is not certain:
 *
 * - the record of its GLN;
 * - else, among the records it could be (one of the two has no GLN), the only one of its SIRET: both
 *   name one establishment;
 * - else, for a company that the invoice names by neither, the only record that shares another
 *   number with it. Two establishments of a company share its SIREN and VAT number, so these never
 *   tell where goods are delivered, nor replace a GLN or a SIRET that no record has.
 */
function recordOf(party: Party, records: readonly Party[], role: Role): Party | undefined {
  const only = (found: readonly Party[]) => (found.length === 1 ? found[0] : undefined);
  if (party.gln !== undefined) {
    const found = records.find((record) => record.gln === party.gln);
    if (found !== undefined) return found;
  }
  const siret = idOf(party, "siret");
  if (siret !== undefined) {
    return only(
      records.filter(
        (record) =>
          (party.gln === undefined || record.gln === undefined) && idOf(record, "siret") === siret,
      ),
    );
  }
  if (party.gln !== undefined || role === "shipTo") return undefined;
  return only(records.filter((record) => shareIdentifier(party, record)));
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
): { party: Party; added: Addition[]; problems: EInvoiceProblem[]; otherAddress: boolean } {
  let otherAddress = false;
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
    } else {
      otherAddress = true;
    }
  }
  const identifiers: Identifier[] = [...(party.identifiers ?? [])];
  for (const identifier of record.identifiers ?? []) {
    if (skip.has(identifier.scheme)) continue;
    const mine = idOf(party, identifier.scheme);
    if (mine === undefined) {
      identifiers.push({ ...identifier });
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
  return { party: result, added, problems, otherAddress };
}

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
  const otherAddress: Role[] = [];
  const parties: Invoice["parties"] = { ...invoice.parties };
  const { buyer, invoicee } = parties;

  const fill = (role: Role, record: Party | undefined, from: Addition["from"]) => {
    const party = parties[role];
    if (party === undefined || record === undefined) return;
    const completed = complete(party, record, `parties.${role}`, from, skip);
    parties[role] = completed.party;
    added.push(...completed.added);
    problems.push(...completed.problems);
    if (completed.otherAddress) otherAddress.push(role);
  };

  // EN 16931 has one customer, the buyer, where a message may name two: who ordered and who is
  // invoiced. The format says which one the invoice is for; without it the invoicee stays, and the
  // check refuses the invoice (CUSTOMER_AMBIGUOUS): neither is dropped unsaid.
  if (invoicee !== undefined && (sameParty(buyer, invoicee) || data.customer !== undefined)) {
    delete parties.invoicee;
    if (sameParty(buyer, invoicee)) {
      fill("buyer", invoicee, "invoice");
    } else if (data.customer === "invoicee") {
      parties.buyer = invoicee;
      added.push({ path: "parties.buyer", from: "invoice" });
    }
  }

  for (const role of ["supplier", "buyer", "shipTo"] as const) {
    const party = parties[role];
    if (party !== undefined) fill(role, recordOf(party, records, role), "data");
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

  // Goods go to the buyer the message names, also when the invoice is for its invoicee.
  const replaced =
    invoicee !== undefined && data.customer === "invoicee" && !sameParty(buyer, invoicee);
  const orderer = replaced
    ? complete(buyer, recordOf(buyer, records, "buyer") ?? {}, "parties.buyer", "data", skip).party
    : parties.buyer;
  const place: Party = {
    ...(orderer.gln && { gln: orderer.gln }),
    ...(orderer.name && { name: orderer.name }),
    ...(orderer.address && { address: { ...orderer.address } }),
  };
  if (parties.shipTo === undefined) {
    if (data.deliveredToBuyer === true && place.address !== undefined) {
      parties.shipTo = place;
      added.push({ path: "parties.shipTo", from: "data" });
    }
  } else if (parties.shipTo.gln !== undefined && parties.shipTo.gln === place.gln) {
    fill("shipTo", place, "invoice");
  }

  const completed: Invoice = { ...invoice, parties };
  if (completed.operationCategory === undefined && data.operationCategory !== undefined) {
    completed.operationCategory = data.operationCategory;
    added.push({ path: "operationCategory", from: "data" });
  }
  // The option is about services: the format's says nothing of an invoice for goods.
  if (
    completed.vatOnDebits === undefined &&
    data.vatOnDebits !== undefined &&
    completed.operationCategory !== "goods"
  ) {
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
  return { invoice: completed, added, problems, otherAddress };
}
