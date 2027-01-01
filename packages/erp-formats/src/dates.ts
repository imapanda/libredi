import { FormatError, type Position, shown } from "./errors.ts";

/*
 * Dates as an ERP writes them, described by an explicit pattern: dd/MM/yyyy, yyyyMMdd,
 * d.M.yy HH:mm. A document always holds ISO 8601 (2030-10-15, or 2030-10-15T08:30:00 when the
 * pattern has a time), and a date is checked against the calendar in both directions: 31/02 is
 * refused, never moved to March.
 */

type Field = "year" | "month" | "day" | "hour" | "minute" | "second";

interface Token {
  readonly field: Field;
  /** Digits written; a reader takes exactly as many, or one or two when `variable`. */
  readonly width: number;
  readonly variable: boolean;
}

const TOKENS: Readonly<Record<string, Token>> = {
  yyyy: { field: "year", width: 4, variable: false },
  yy: { field: "year", width: 2, variable: false },
  MM: { field: "month", width: 2, variable: false },
  M: { field: "month", width: 1, variable: true },
  dd: { field: "day", width: 2, variable: false },
  d: { field: "day", width: 1, variable: true },
  HH: { field: "hour", width: 2, variable: false },
  H: { field: "hour", width: 1, variable: true },
  mm: { field: "minute", width: 2, variable: false },
  ss: { field: "second", width: 2, variable: false },
};

/** A date pattern, checked and cut into its parts. */
export interface DatePattern {
  /** The pattern as the format writes it, for the messages. */
  readonly text: string;
  readonly parts: readonly (Token | string)[];
  readonly hasTime: boolean;
  /** First year of the hundred that `yy` stands for. */
  readonly twoDigitYearsFrom?: number;
}

/** A pattern that cannot be used: the message says why. */
export class DatePatternError extends Error {}

const isDigit = (char: string | undefined) => char !== undefined && char >= "0" && char <= "9";

/** Cuts a pattern into its parts. Throws a DatePatternError when it does not name one date. */
export function compileDatePattern(text: string, twoDigitYearsFrom?: number): DatePattern {
  const bare = text.replaceAll("'", "");
  if (bare !== bare.trim()) {
    throw new DatePatternError("starts or ends with a space, which a reader takes for padding");
  }
  const parts: (Token | string)[] = [];
  for (let index = 0; index < text.length; ) {
    const char = text[index] as string;
    if (char === "'") {
      const close = text.indexOf("'", index + 1);
      if (close < 0) throw new DatePatternError("has an apostrophe that is never closed");
      parts.push(text.slice(index + 1, close));
      index = close + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(char)) {
      parts.push(char);
      index++;
      continue;
    }
    let end = index;
    while (text[end] === char) end++;
    const letters = text.slice(index, end);
    const token = Object.hasOwn(TOKENS, letters) ? TOKENS[letters] : undefined;
    if (!token) {
      throw new DatePatternError(
        `has ${letters}, which means nothing: use ${Object.keys(TOKENS).join(", ")}, and put other letters between apostrophes`,
      );
    }
    if (parts.some((part) => typeof part !== "string" && part.field === token.field)) {
      throw new DatePatternError(`gives the ${token.field} twice`);
    }
    parts.push(token);
    index = end;
  }
  const has = (field: Field) =>
    parts.some((part) => typeof part !== "string" && part.field === field);
  for (const field of ["year", "month", "day"] as const) {
    if (!has(field)) throw new DatePatternError(`gives no ${field}`);
  }
  if (has("hour") !== has("minute")) {
    throw new DatePatternError("gives the hour or the minute without the other");
  }
  if (has("second") && !has("hour"))
    throw new DatePatternError("gives the second without the hour");
  parts.forEach((part, index) => {
    if (typeof part === "string" || !part.variable) return;
    const next = parts.slice(index + 1).find((other) => other !== "");
    if (next !== undefined && (typeof next !== "string" || isDigit(next[0]))) {
      throw new DatePatternError(
        `has a ${part.field} of one or two digits followed by another digit: a reader could not tell where it ends`,
      );
    }
  });
  const twoDigits = parts.some((part) => typeof part !== "string" && part === TOKENS["yy"]);
  if (twoDigits && twoDigitYearsFrom === undefined) {
    throw new DatePatternError(
      "has a year of two digits: twoDigitYearsFrom must say the first of the hundred years it stands for, such as 1980",
    );
  }
  return {
    text,
    parts,
    hasTime: has("hour"),
    ...(twoDigits && twoDigitYearsFrom !== undefined ? { twoDigitYearsFrom } : {}),
  };
}

/** The most characters a date written with the pattern has. */
export const widthOf = (pattern: DatePattern): number =>
  pattern.parts.reduce(
    (total, part) =>
      total + (typeof part === "string" ? part.length : part.variable ? 2 : part.width),
    0,
  );

/** Whether the pattern has a two-digit year, which twoDigitYearsFrom explains. */
export const hasTwoDigitYear = (text: string): boolean => {
  const letters = text.replace(/'[^']*'/g, " ");
  return /(^|[^y])yy([^y]|$)/.test(letters);
};

type Fields = Record<Field, number>;

const daysIn = (year: number, month: number) =>
  month === 2
    ? (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
      ? 29
      : 28
    : [4, 6, 9, 11].includes(month)
      ? 30
      : 31;

const exists = ({ year, month, day, hour, minute, second }: Fields): boolean =>
  year >= 1 &&
  month >= 1 &&
  month <= 12 &&
  day >= 1 &&
  day <= daysIn(year, month) &&
  hour <= 23 &&
  minute <= 59 &&
  second <= 59;

const pad = (value: number, width: number) => String(value).padStart(width, "0");

const ISO =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.0+)?)?(Z|[+-][0-9]{2}:[0-9]{2})?)?$/;

/** Writes an ISO 8601 date of a document as the pattern says. */
export function formatDate(value: string, pattern: DatePattern, where: Position): string {
  const match = ISO.exec(value);
  const number = (group: number) => Number(match?.[group] ?? 0);
  const fields: Fields = {
    year: number(1),
    month: number(2),
    day: number(3),
    hour: number(4),
    minute: number(5),
    second: number(6),
  };
  if (!match || !exists(fields)) {
    throw new FormatError(
      `${shown(value)} is not a date such as 2030-10-15${pattern.hasTime ? "T08:30:00" : ""}`,
      where,
    );
  }
  const hasTime = match[4] !== undefined;
  if (match[7] !== undefined) {
    throw new FormatError(
      `"${value}" has a UTC offset, which ${pattern.text} does not write: a mapping gives the local date or time`,
      where,
    );
  }
  if (hasTime && !pattern.hasTime) {
    throw new FormatError(
      `"${value}" has a time, which ${pattern.text} does not write: a mapping keeps the date`,
      where,
    );
  }
  if (!hasTime && pattern.hasTime) {
    throw new FormatError(`"${value}" has no time, which ${pattern.text} writes`, where);
  }
  const has = (field: Field) =>
    pattern.parts.some((part) => typeof part !== "string" && part.field === field);
  if (pattern.hasTime && !has("second") && fields.second !== 0) {
    throw new FormatError(`"${value}" has seconds, which ${pattern.text} does not write`, where);
  }
  const from = pattern.twoDigitYearsFrom;
  if (from !== undefined && (fields.year < from || fields.year > from + 99)) {
    throw new FormatError(
      `"${value}" is not between ${from} and ${from + 99}, the years that two digits stand for`,
      where,
    );
  }
  return pattern.parts
    .map((part) => {
      if (typeof part === "string") return part;
      if (part.field === "year" && part.width === 2) return pad(fields.year % 100, 2);
      return pad(fields[part.field], part.width);
    })
    .join("");
}

/** The date a text holds, in ISO 8601, or undefined when it does not follow the pattern. */
export function readDate(text: string, pattern: DatePattern): string | undefined {
  const fields: Fields = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  let index = 0;
  for (const part of pattern.parts) {
    if (typeof part === "string") {
      if (!text.startsWith(part, index)) return undefined;
      index += part.length;
      continue;
    }
    let end = index;
    const most = part.variable ? 2 : part.width;
    while (end < index + most && isDigit(text[end])) end++;
    if (end === index || (!part.variable && end !== index + part.width)) return undefined;
    fields[part.field] = Number(text.slice(index, end));
    index = end;
  }
  if (index !== text.length) return undefined;
  const from = pattern.twoDigitYearsFrom;
  if (from !== undefined) {
    const year = from - (from % 100) + fields.year;
    fields.year = year < from ? year + 100 : year;
  }
  if (!exists(fields)) return undefined;
  const date = `${pad(fields.year, 4)}-${pad(fields.month, 2)}-${pad(fields.day, 2)}`;
  return pattern.hasTime
    ? `${date}T${pad(fields.hour, 2)}:${pad(fields.minute, 2)}:${pad(fields.second, 2)}`
    : date;
}

/** Reads a date written as the pattern says, as the ISO 8601 date of a document. */
export function parseDate(text: string, pattern: DatePattern, where: Position): string {
  const date = readDate(text, pattern);
  if (date !== undefined) return date;
  const hint = /^[0 ./:-]*$/.test(text)
    ? ` (if the file writes ${shown(text)} for no date, say so with emptyAs)`
    : "";
  throw new FormatError(
    `${shown(text)} is not a date of the calendar written ${pattern.text}${hint}`,
    where,
  );
}
