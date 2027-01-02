import type { MappingErrorReason } from "./explain.ts";

/*
 * The functions that Libredi adds to those of JSONata, because every EDI mapping needs them and
 * JSONata has nothing exact for them: dates as EDIFACT writes them, and decimals as texts.
 * contracts/mapping/README.md defines them ("Functions of Libredi"), for every runner.
 *
 * Each gives nothing when its first argument is missing, as those of JSONata do, and fails on a
 * value it cannot read: a wrong amount or a wrong date never goes through.
 */

/** What a function of the library throws: explain.ts writes the message around it. */
export interface LibraryError {
  readonly code: "LIBREDI";
  readonly reason: MappingErrorReason;
  /** What the function could not do, after its name: `cannot read a decimal number`. */
  readonly says: string;
  readonly hint: string;
  readonly value: unknown;
  /** The argument it is about, from 1. */
  readonly index: number;
}

const refuse = (
  reason: MappingErrorReason,
  says: string,
  hint: string,
  value: unknown,
  index: number,
): LibraryError => ({ code: "LIBREDI", reason, says, hint, value, index });

// Decimals

/** A decimal number: its digits as a whole number, and how many of them follow the point. */
interface Decimal {
  readonly digits: bigint;
  readonly scale: number;
}

/** Most digits of a decimal: far above any amount, and what is computed on them stays quick. */
const MOST_DIGITS = 60;
/** Most places after the point that a rounding may ask for. */
const MOST_PLACES = 20;

/**
 * A number of JSON as its text, when it has at most 15 digits, which a floating point number keeps:
 * it is then the one that was written. More digits are the mark of a computation (0.1 + 0.2).
 */
const faithful = (value: number): string | undefined => {
  const text = String(value);
  return text.replace(/\D/g, "").replace(/^0+/, "").length <= 15 ? text : undefined;
};

function decimalOf(value: unknown, index: number): Decimal {
  const text = typeof value === "number" ? faithful(value) : value;
  const parts = typeof text === "string" ? /^(-?)(\d+)(?:\.(\d+))?$/.exec(text) : null;
  if (parts === null || (text as string).length > MOST_DIGITS) {
    const hint =
      typeof value === "string" && /^-?[\d .']*,\d+$/.test(value)
        ? 'Turn the decimal comma into a point first, with $replace(..., ",", ".").'
        : typeof value === "number"
          ? "It was computed in floating point, or has more than 15 digits: compute with $decimalSum() and the others, from the texts of the message."
          : "A decimal is written as 12 or -12.50: no comma, no space, no exponent.";
    throw refuse("NOT_A_NUMBER", "cannot read a decimal number", hint, value, index);
  }
  const [, sign, whole, fraction = ""] = parts;
  const digits = BigInt(`${whole}${fraction}`);
  return { digits: sign === "-" ? -digits : digits, scale: fraction.length };
}

/** As a canonical decimal: a point, every place kept, no zero in front, no minus before zero. */
function textOf({ digits, scale }: Decimal): string {
  const sign = digits < 0n ? "-" : "";
  const text = String(digits < 0n ? -digits : digits).padStart(scale + 1, "0");
  const point = text.length - scale;
  return scale === 0 ? `${sign}${text}` : `${sign}${text.slice(0, point)}.${text.slice(point)}`;
}

const scaled = ({ digits, scale }: Decimal, to: number): bigint =>
  digits * 10n ** BigInt(to - scale);

function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { digits: scaled(a, scale) + scaled(b, scale), scale };
}

/** Half away from zero, as invoices round: 0.125 is 0.13, and -0.125 is -0.13. */
function dividedRounded(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const top = numerator < 0n ? -numerator : numerator;
  const bottom = denominator < 0n ? -denominator : denominator;
  const quotient = (2n * top + bottom) / (2n * bottom);
  return negative ? -quotient : quotient;
}

function placesOf(value: unknown, index: number): number {
  if (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MOST_PLACES) {
    return value as number;
  }
  const hint = `Give a whole number from 0 to ${MOST_PLACES}, such as 2.`;
  throw refuse("WRONG_ARGUMENT", "needs how many places to keep", hint, value, index);
}

export function decimalSum(values: unknown): string | undefined {
  if (values === undefined) return undefined;
  let sum: Decimal = { digits: 0n, scale: 0 };
  for (const value of Array.isArray(values) ? values : [values])
    sum = add(sum, decimalOf(value, 1));
  return textOf(sum);
}

export function decimalSubtract(from: unknown, value: unknown): string | undefined {
  if (from === undefined || value === undefined) return undefined;
  const { digits, scale } = decimalOf(value, 2);
  return textOf(add(decimalOf(from, 1), { digits: -digits, scale }));
}

export function decimalMultiply(a: unknown, b: unknown): string | undefined {
  if (a === undefined || b === undefined) return undefined;
  const [x, y] = [decimalOf(a, 1), decimalOf(b, 2)];
  return textOf({ digits: x.digits * y.digits, scale: x.scale + y.scale });
}

export function decimalDivide(a: unknown, b: unknown, places: unknown): string | undefined {
  if (a === undefined || b === undefined) return undefined;
  const [x, y, scale] = [decimalOf(a, 1), decimalOf(b, 2), placesOf(places, 3)];
  if (y.digits === 0n) {
    throw refuse("NOT_A_NUMBER", "cannot divide by zero", "Test the divisor first.", b, 2);
  }
  const top = x.digits * 10n ** BigInt(scale + y.scale);
  return textOf({ digits: dividedRounded(top, y.digits * 10n ** BigInt(x.scale)), scale });
}

export function decimalRound(value: unknown, places: unknown): string | undefined {
  if (value === undefined) return undefined;
  const scale = placesOf(places, 2);
  const number = decimalOf(value, 1);
  if (number.scale <= scale) return textOf({ digits: scaled(number, scale), scale });
  const divisor = 10n ** BigInt(number.scale - scale);
  return textOf({ digits: dividedRounded(number.digits, divisor), scale });
}

// Dates

/**
 * The formats of a date that a mapping can read and write, by their qualifier in EDIFACT (the third
 * component of DTM): what each character is. A year of two digits is one of 2000 to 2099.
 */
const FORMATS: Readonly<Record<string, string>> = {
  "101": "yyMMdd",
  "102": "yyyyMMdd",
  "201": "yyMMddHHmm",
  "203": "yyyyMMddHHmm",
  "204": "yyyyMMddHHmmss",
};

const KNOWN = Object.keys(FORMATS).join(", ");

interface Moment {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const two = (value: number): string => String(value).padStart(2, "0");

/** Whether the parts are those of a day and a time that exist. */
function exists({ year, month, day, hour, minute, second }: Moment): boolean {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    hour < 24 &&
    minute < 60 &&
    second < 60
  );
}

function formatOf(format: unknown, index: number): string {
  const layout =
    typeof format === "string" && Object.hasOwn(FORMATS, format) ? FORMATS[format] : undefined;
  if (layout === undefined) {
    const hint = `It knows ${KNOWN}: read another format with $toMillis() and a picture.`;
    throw refuse("NOT_A_DATE", "does not know the format of the date", hint, format, index);
  }
  return layout;
}

const isComposite = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function fromEdiDate(date: unknown, format: unknown, offset: unknown): string | undefined {
  if (date === undefined) return undefined;
  // The composite of a DTM holds its own format: the second argument is then the offset.
  const composite = isComposite(date);
  const text = composite ? date["c2"] : date;
  if (text === undefined) return undefined;
  const layout = formatOf(composite ? date["c3"] : format, composite ? 1 : 2);
  const zone = composite ? format : offset;
  const wrong = (): LibraryError =>
    refuse(
      "NOT_A_DATE",
      `cannot read a date that exists, written as ${layout}`,
      "Check the date that the partner sent, and its format.",
      text,
      1,
    );
  if (typeof text !== "string" || text.length !== layout.length || !/^\d+$/.test(text)) {
    throw wrong();
  }
  const part = (letter: string): number => {
    const from = layout.indexOf(letter);
    return from === -1 ? 0 : Number(text.slice(from, layout.lastIndexOf(letter) + 1));
  };
  const year = part("y") + (layout.startsWith("yyyy") ? 0 : 2000);
  const moment = {
    year,
    month: part("M"),
    day: part("d"),
    hour: part("H"),
    minute: part("m"),
    second: part("s"),
  };
  if (!exists(moment)) throw wrong();
  const day = `${String(year).padStart(4, "0")}-${two(moment.month)}-${two(moment.day)}`;
  if (!layout.includes("H")) return day;
  if (typeof zone !== "string" || !/^(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(zone)) {
    const hint =
      'A date with a time needs the offset of the partner from UTC: give it last, such as "+01:00" or "Z".';
    throw refuse("NOT_A_DATE", "needs an offset", hint, zone, composite ? 2 : 3);
  }
  return `${day}T${two(moment.hour)}:${two(moment.minute)}:${two(moment.second)}${zone}`;
}

const ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

export function toEdiDate(date: unknown, format: unknown): string | undefined {
  if (date === undefined) return undefined;
  const layout = formatOf(format, 2);
  const parts = typeof date === "string" ? ISO.exec(date) : null;
  const [year, month, day, hour = 0, minute = 0, second = 0] = (parts ?? [])
    .slice(1)
    .map((part) => (part === undefined ? undefined : Number(part))) as [
    number,
    number,
    number,
    number?,
    number?,
    number?,
  ];
  const moment = { year, month, day, hour, minute, second };
  if (parts === null || !exists(moment)) {
    const hint = "It reads 2030-10-15 or 2030-10-15T08:30:00+01:00.";
    throw refuse("NOT_A_DATE", "cannot read a date that exists", hint, date, 1);
  }
  if (layout.includes("H") && parts[4] === undefined) {
    const hint = "The date has no time: write it in format 102.";
    throw refuse("NOT_A_DATE", `cannot write a time, as ${layout} asks`, hint, date, 1);
  }
  if (!layout.startsWith("yyyy") && (year < 2000 || year > 2099)) {
    const hint = "Two digits are read as a year from 2000 to 2099: write it in format 102.";
    throw refuse("NOT_A_DATE", "cannot write its year in two digits", hint, date, 1);
  }
  const century = layout.startsWith("yyyy") ? String(year).padStart(4, "0") : two(year % 100);
  const all = `${century}${two(month)}${two(day)}${two(hour)}${two(minute)}${two(second)}`;
  return all.slice(0, layout.length);
}

/** Every function of the library, by the name a mapping calls it, with its JSONata signature. */
export const LIBRARY = {
  fromEdiDate: [fromEdiDate, "<(so)-s?s?:s>"],
  toEdiDate: [toEdiDate, "<s-s:s>"],
  decimalSum: [decimalSum, "<a:s>"],
  decimalSubtract: [decimalSubtract, "<(sn)(sn):s>"],
  decimalMultiply: [decimalMultiply, "<(sn)(sn):s>"],
  decimalDivide: [decimalDivide, "<(sn)(sn)n:s>"],
  decimalRound: [decimalRound, "<(sn)n:s>"],
} as const;
