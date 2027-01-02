/*
 * What may differ between the interchanges that two tools write for the same document, without
 * being a difference: each as a rule with a name, its reason, and whether it is on by default.
 *
 * A rule is only as wide as what it is for. None may hide a difference that a partner would see:
 * compare-edifact.test.ts holds, for each rule, real-looking differences that it must let through.
 * What needs a judgment on the document itself (a time in it, an order) is off until someone turns
 * it on with a reason.
 */

export interface Rule {
  readonly on: boolean;
  /** What it takes as equal, and why that is no difference. */
  readonly text: string;
}

export const RULES = {
  separators: {
    on: true,
    text: "the service characters (UNA), the line breaks between segments and the release characters: the values are compared as read",
  },
  "trailing-separators": {
    on: true,
    text: "separators written for empty elements and components at the end of a segment or a composite",
  },
  "interchange-reference": {
    on: true,
    text: "the control reference of the interchange and of the group (UNB, UNZ, UNG, UNE): each tool numbers its own; a missing one, or one over 14 characters, is a difference",
  },
  "message-reference": {
    on: true,
    text: "the reference of the message in its interchange (UNH, UNT): each tool numbers its own; a missing one, or one over 14 characters, is a difference",
  },
  "preparation-time": {
    on: true,
    text: "the date and time of preparation of the interchange (UNB, UNG): when each tool wrote it; what is not a date and a time is a difference",
  },
  batching: {
    on: true,
    text: "how many messages an interchange holds: the messages are compared one by one, and the counts of each side with what it holds",
  },
  numbers: {
    on: true,
    text: "the zeros that do not count and the decimal mark of quantities, prices, amounts, percentages, measures, counts and rates; not a number whose mark may be a thousands separator",
  },
  "document-time": {
    on: false,
    text: "the time of day of the date of the document (DTM+137): the same day with another time, or without one; another day, or any other date, is a difference",
  },
  "qualified-order": {
    on: false,
    text: "the order of DTM, RFF, MOA, QTY, PIA and MEA segments that follow each other directly, by qualifier; two of the same qualifier, one under another segment, or another one just before a segment that says more about it, are a difference",
  },
} as const satisfies Record<string, Rule>;

export type RuleName = keyof typeof RULES;
export type Rules = Readonly<Record<RuleName, boolean>>;

export const RULE_NAMES = Object.keys(RULES) as RuleName[];
export const isRule = (name: string): name is RuleName => Object.hasOwn(RULES, name);

/** The rules on by default, with those turned on and off. */
export function rulesWith(on: readonly RuleName[], off: readonly RuleName[]): Rules {
  return Object.fromEntries(
    RULE_NAMES.map((name) => [
      name,
      off.includes(name) ? false : on.includes(name) ? true : RULES[name].on,
    ]),
  ) as Record<RuleName, boolean>;
}

/** Tags whose first component says what the segment is: the order date, the invoiced quantity. */
export const QUALIFIED: ReadonlySet<string> = new Set(
  (
    "AGR AJT ALC ALI CCI CNT COM CTA CUX DTM FTX GIN HAN IDE IMD LOC MEA MOA NAD PAT PCD PCI " +
    "PIA PRI QTY RFF RNG STS TAX TDT TOD TMD"
  ).split(" "),
);

/** Tags whose segments, when they follow each other directly, say the same in any order. */
export const ORDERED_BY_QUALIFIER: ReadonlySet<string> = new Set(
  "DTM RFF MOA QTY PIA MEA".split(" "),
);

/**
 * Segments that start something of their own after such a run. Any other one may say more about the
 * last segment of the run (the DTM after an RFF is the date of that reference), which then counts.
 */
export const STARTS_ANOTHER: ReadonlySet<string> = new Set(
  "NAD LIN CPS UNS UNT TAX PRI PAC ALC PAT RFF MOA CNT".split(" "),
);

/** The places that hold a number, as TAG.element.component. */
export const NUMBERS: ReadonlySet<string> = new Set([
  "QTY.1.2",
  "PRI.1.2",
  "PRI.1.5",
  "MOA.1.2",
  "PCD.1.2",
  "CNT.1.2",
  "MEA.3.2",
  "MEA.3.3",
  "MEA.3.4",
  "PAC.1.1",
  "QVR.1.1",
  "TAX.4.1",
  "TAX.5.4",
  "CUX.3.1",
]);

/** A control reference: an..14, and something. */
export const isReference = (text: string) => text.trim() !== "" && text.length <= 14;

const isDate = (text: string) => {
  // YYMMDD in syntax 1 to 3, CCYYMMDD in syntax 4.
  const match = /^([0-9]{2}|[0-9]{4})([0-9]{2})([0-9]{2})$/.exec(text);
  if (!match) return false;
  const year = Number(match[1]) + (match[1]?.length === 2 ? 2000 : 0);
  const [month, day] = [Number(match[2]), Number(match[3])];
  return (
    month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
  );
};
const isTime = (text: string) => /^([01][0-9]|2[0-3])[0-5][0-9]$/.test(text);

/** Component `component` of S004: a date of the calendar, then a time of the day. */
export const isPreparationTime = (component: number, text: string) =>
  component === 1 ? isDate(text) : component === 2 && isTime(text);

/** The formats of DTM (2379) that hold a day, with a time of the day or not, and their digits. */
const DAY_FORMATS: Readonly<Record<string, number>> = { "102": 8, "203": 12, "204": 14 };
export const isDayFormat = (format: string) => Object.hasOwn(DAY_FORMATS, format);
/** Whether a value of DTM is a day, and the time of the day when its format has one. */
export const isDay = (text: string, format: string | undefined) =>
  format !== undefined &&
  isDayFormat(format) &&
  /^[0-9]+$/.test(text) &&
  text.length === DAY_FORMATS[format] &&
  isDate(text.slice(0, 8));

/** Why a number is not read as one: see canonicalNumber. */
export const GROUPED =
  "written with the other decimal mark than the one the interchange declares, which may also be a thousands separator: not read as a number";

/**
 * A number without the zeros that do not count, with a point as decimal mark; undefined for what is
 * not a number. Both marks are decimal marks in EDIFACT, and a thousands separator is never allowed: a
 * mark that the interchange does not declare, before exactly three digits (1,500 where the mark is
 * a point), may be one written by mistake. It is then not read as a number, with the reason, as
 * `libredi compare` does (#536).
 */
export function canonicalNumber(
  text: string,
  decimalMark: string,
): { readonly value: string } | { readonly reason: string } | undefined {
  const match = /^(-?)([0-9]*)(?:([.,])([0-9]*))?$/.exec(text);
  const whole = match?.[2] ?? "";
  const decimals = match?.[4] ?? "";
  if (!match || (whole === "" && decimals === "")) return undefined;
  if (
    match[3] !== undefined &&
    match[3] !== decimalMark &&
    decimals.length === 3 &&
    whole.length >= 1 &&
    whole.length <= 3 &&
    whole[0] !== "0"
  ) {
    return { reason: GROUPED };
  }
  // By hand: no pattern here can backtrack on a long value.
  let first = 0;
  while (first < whole.length - 1 && whole[first] === "0") first++;
  let last = decimals.length;
  while (last > 0 && decimals[last - 1] === "0") last--;
  const digits = whole.slice(first) || "0";
  const fraction = decimals.slice(0, last);
  const sign = match[1] === "-" && (digits !== "0" || fraction !== "") ? "-" : "";
  return { value: `${sign}${digits}${fraction === "" ? "" : `.${fraction}`}` };
}
