import type { Message, Segment } from "./tree.ts";

/** A problem of a party, by position in the file: the shape of the issues of a failed message. */
export interface PartyIssue {
  readonly code: PartyCode;
  readonly severity: "error";
  readonly message: string;
  readonly expected: null;
  readonly found: null;
  readonly tag: "NAD";
  readonly element: number;
  readonly component: number | null;
  /** Offset in the file of the segment at fault, or of the UNH of a message that lacks a party. */
  readonly offset: number;
}

/*
 * Checks the parties of a message against the flow's expected parties: an option of a flow, off
 * unless its settings list parties for its environment (`settings.parties.<environment>`,
 * contracts/flow, "In the database"). Each expected party is a party function of NAD (3035, BY
 * for the buyer...) and the identifiers it may have (C082 3039), with their agency (3055) when
 * given. A message that names no such party, when it is required, or names one by another
 * identifier, is refused. What is refused is said by codes and positions, never by the values of
 * the file (ADR 14).
 */

/** A party the flow expects in each of its messages. */
export interface PartyExpectation {
  /** The party function code of NAD (3035): BY, SU, DP, IV... */
  readonly function: string;
  /** The identifiers it may have (C082 3039). */
  readonly identifiers: readonly string[];
  /** The code list agency of the identifier (C082 3055), such as 9 for GS1; any when absent. */
  readonly agency?: string;
  /** A message that names no such party is refused, unless false: then only one named is checked. */
  readonly required?: boolean;
}

export type PartyCode = "MISSING_PARTY" | "UNEXPECTED_PARTY";

export interface PartyProblem {
  readonly code: PartyCode;
  readonly message: string;
  readonly issue: PartyIssue;
}

/** The names of the most frequent party functions, for the messages; the code otherwise. */
const NAMES: Readonly<Record<string, string>> = {
  BY: "buyer",
  SU: "supplier",
  SE: "seller",
  DP: "delivery party",
  ST: "ship-to party",
  IV: "invoicee",
  II: "issuer of the invoice",
  CN: "consignee",
  CZ: "consignor",
  PE: "payee",
  PR: "payer",
  UC: "ultimate consignee",
  OB: "ordered-by party",
  MF: "manufacturer",
};

const nameOf = (code: string) => NAMES[code] ?? `party ${code}`;
const article = (name: string) => (/^[aeiou]/.test(name) ? "an" : "a");

/** The problems of the messages of a file: none when every expected party is there, as expected. */
export function checkParties(
  messages: Iterable<Message>,
  expected: readonly PartyExpectation[],
  file = "the file",
): PartyProblem[] {
  const problems: PartyProblem[] = [];
  let i = -1;
  for (const message of messages) {
    i += 1;
    const which = `Message ${i + 1} of ${file}`;
    // The NAD segments of the message, read once, with their place in it: segment by segment,
    // without the list of every segment being built.
    const nads: { segment: Segment; index: number; function: string | undefined }[] = [];
    for (let index = 0; index < message.segmentCount; index++) {
      const segment = message.segment(index);
      if (segment?.tag === "NAD") nads.push({ segment, index, function: segment.text(1) });
    }
    for (const party of expected) {
      const name = nameOf(party.function);
      const named = nads.filter((nad) => nad.function === party.function);
      if (named.length === 0 && party.required !== false) {
        const message_ = `${which} names no ${name} (NAD with party function ${party.function}), which the flow expects.`;
        problems.push({
          code: "MISSING_PARTY",
          message: message_,
          issue: issue("MISSING_PARTY", message_, 1, null, message.unh.start),
        });
      }
      for (const { segment, index } of named) {
        const identifier = segment.text(2, 1);
        const agency = segment.text(2, 3);
        const expectedOne =
          identifier !== undefined &&
          party.identifiers.includes(identifier) &&
          (party.agency === undefined || agency === party.agency);
        if (expectedOne) continue;
        const message_ = `${which} names ${article(name)} ${name} (NAD with party function ${party.function}, segment ${index + 1} of the message) that is not one of the flow's expected parties.`;
        problems.push({
          code: "UNEXPECTED_PARTY",
          message: message_,
          issue: issue("UNEXPECTED_PARTY", message_, 2, 1, segment.start),
        });
      }
    }
  }
  return problems;
}

/** The error of a message refused for its parties: the first problem, and each by position. */
export function partyError(problems: readonly PartyProblem[]) {
  const [first] = problems;
  const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
  return {
    code: first?.code ?? "UNEXPECTED_PARTY",
    message: `${first?.message ?? "The parties of the message are not the flow's."}${more}`,
    issues: problems.slice(0, 10).map((problem) => problem.issue),
    issueCount: problems.length,
  };
}

function issue(
  code: PartyCode,
  message: string,
  element: number,
  component: number | null,
  offset: number,
): PartyIssue {
  return {
    code,
    severity: "error",
    message,
    expected: null,
    found: null,
    tag: "NAD",
    element,
    component,
    offset,
  };
}

/**
 * The expected parties of `settings.parties` for an environment: undefined when it lists none
 * (the check is off), or the reason they cannot be used.
 */
export function partiesOf(
  settings: Readonly<Record<string, unknown>>,
  environment: string,
): { parties?: readonly PartyExpectation[]; problem?: string } {
  const all = settings["parties"];
  if (all === undefined) return {};
  if (typeof all !== "object" || all === null || Array.isArray(all)) {
    return { problem: "settings.parties is an object, by environment" };
  }
  const listed = (all as Record<string, unknown>)[environment];
  if (listed === undefined) return {};
  const problem = partiesProblem(listed, `settings.parties.${environment}`);
  return problem === undefined ? { parties: listed as PartyExpectation[] } : { problem };
}

const CODE = /^[A-Z0-9]{1,3}$/;

/** Why a list of expected parties cannot be used, or undefined when it can. */
export function partiesProblem(value: unknown, where: string): string | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) {
    return `${where} is a list of 1 to 20 expected parties`;
  }
  for (const [i, party] of value.entries()) {
    const at = `${where}[${i}]`;
    if (typeof party !== "object" || party === null || Array.isArray(party)) {
      return `${at} is { function, identifiers, agency?, required? }`;
    }
    const {
      function: code,
      identifiers,
      agency,
      required,
      ...rest
    } = party as Record<string, unknown>;
    const unknown = Object.keys(rest);
    if (unknown.length > 0) return `${at} has no ${unknown[0]}`;
    if (typeof code !== "string" || !CODE.test(code)) {
      return `${at}.function is a party function code of NAD (3035), such as BY`;
    }
    if (
      !Array.isArray(identifiers) ||
      identifiers.length === 0 ||
      identifiers.length > 100 ||
      !identifiers.every((id) => typeof id === "string" && id.length >= 1 && id.length <= 35)
    ) {
      return `${at}.identifiers is a list of 1 to 100 identifiers of 1 to 35 characters`;
    }
    if (agency !== undefined && (typeof agency !== "string" || !CODE.test(agency))) {
      return `${at}.agency is a code list agency (3055), such as 9`;
    }
    if (required !== undefined && typeof required !== "boolean") {
      return `${at}.required is true or false`;
    }
    // Every NAD of a function must name one of its identifiers: two entries of one function would
    // each refuse the other's identifiers.
    if (
      value.slice(0, i).some((earlier) => (earlier as { function?: unknown }).function === code)
    ) {
      return `${at}.function ${code} is listed twice: give its identifiers in one entry`;
    }
  }
  return undefined;
}
