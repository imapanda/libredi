import { FormatError, type Position, shown } from "./errors.ts";

export type DecimalMark = "." | ",";
export type ThousandsSeparator = "." | "," | " " | "\u00a0" | "\u202f" | "'" | "\u2019";
export type SignPlace = "leading" | "trailing";
export type ColumnType = "string" | "decimal" | "integer" | "date" | "boolean";

/** How the numbers of a column are written. */
export interface NumberStyle {
  decimalMark: DecimalMark;
  /** Between the groups of three digits of the whole part; none by default. */
  thousandsSeparator?: ThousandsSeparator;
  /** Side of the minus sign: `-12.50` (leading, the default) or `12.50-`. */
  sign?: SignPlace;
}

/** A value of a document: what JSON can hold. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

/** The property names of a path such as product.gtin. */
export function segments(path: string): string[] {
  const names = path.split(".");
  for (const name of names) {
    if (name === "" || FORBIDDEN.has(name)) throw new Error(`invalid path ${path}`);
  }
  return names;
}

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The value at `path` in `root`, or undefined when a property on the way is missing. A path that
 * runs into an array or a scalar is an error: a record source, not a path, iterates.
 */
export function getPath(root: unknown, path: string, where: Position): unknown {
  let value = root;
  let walked = "";
  for (const name of segments(path)) {
    if (value === undefined || value === null) return undefined;
    if (!isObject(value)) {
      const kind = Array.isArray(value) ? "an array" : `a ${typeof value}`;
      throw new FormatError(`${walked || "the item"} is ${kind}, not an object`, where);
    }
    value = Object.hasOwn(value, name) ? value[name] : undefined;
    walked = walked ? `${walked}.${name}` : name;
  }
  return value;
}

/** Sets `path` in `root`, creating the objects on the way. */
export function setPath(root: JsonObject, path: string, value: JsonValue): void {
  const names = segments(path);
  let target = root;
  for (const name of names.slice(0, -1)) {
    const next = Object.hasOwn(target, name) ? target[name] : undefined;
    if (isObject(next)) {
      target = next;
    } else {
      const created: JsonObject = {};
      Object.defineProperty(target, name, {
        value: created,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      target = created;
    }
  }
  const last = names[names.length - 1] as string;
  Object.defineProperty(target, last, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

const DECIMAL = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const INTEGER = /^-?(0|[1-9][0-9]*)$/;
const DIGITS = /^[0-9]+$/;

/** Writes the sign and the thousands separators of a number whose digits are known. */
function styled(whole: string, decimals: string, negative: boolean, style: NumberStyle): string {
  let grouped = whole;
  if (style.thousandsSeparator !== undefined) {
    const groups: string[] = [];
    for (let end = whole.length; end > 0; end -= 3)
      groups.unshift(whole.slice(Math.max(0, end - 3), end));
    grouped = groups.join(style.thousandsSeparator);
  }
  const digits = decimals === "" ? grouped : `${grouped}${style.decimalMark}${decimals}`;
  if (!negative) return digits;
  return style.sign === "trailing" ? `${digits}-` : `-${digits}`;
}

/**
 * Cuts a number as written into its sign and its digits, without its thousands separators. The
 * decimal mark is not read in a whole number, where it is a character like any other.
 */
function unstyled(
  text: string,
  style: NumberStyle,
  wholeOnly = false,
): { negative: boolean; whole: string; decimals: string | undefined } | undefined {
  let digits = text;
  let negative = false;
  const signAt = style.sign === "trailing" ? text.length - 1 : 0;
  if (text[signAt] === "-" || text[signAt] === "+") {
    negative = text[signAt] === "-";
    digits = signAt === 0 ? text.slice(1) : text.slice(0, -1);
  }
  const mark = wholeOnly ? -1 : digits.indexOf(style.decimalMark);
  let whole = mark < 0 ? digits : digits.slice(0, mark);
  const decimals = mark < 0 ? undefined : digits.slice(mark + 1);
  if (whole === "" && !decimals) return undefined;
  const separator = style.thousandsSeparator;
  if (separator !== undefined && whole.includes(separator)) {
    // Every group but the first has three digits, and a grouped number does not start with a zero:
    // 1.23 or 0.500 is not a thousand of anything, but a number written with another decimal mark.
    const groups = whole.split(separator);
    const wellFormed = groups.every((group, index) =>
      index === 0 ? group.length >= 1 && group.length <= 3 && group[0] !== "0" : group.length === 3,
    );
    if (!wellFormed) return undefined;
    whole = groups.join("");
  }
  if (whole !== "" && !DIGITS.test(whole)) return undefined;
  if (decimals !== undefined && decimals !== "" && !DIGITS.test(decimals)) return undefined;
  return { negative, whole: whole === "" ? "0" : whole, decimals: decimals || undefined };
}

/** Digits without the zeros in front that do not count. Linear: no pattern to backtrack. */
function withoutLeadingZeros(digits: string): string {
  let first = 0;
  while (first < digits.length - 1 && digits[first] === "0") first++;
  return digits.slice(first);
}

function describeStyle(style: NumberStyle, decimals: boolean): string {
  const parts: string[] = [];
  if (decimals) parts.push(`"${style.decimalMark}" as decimal mark`);
  if (style.thousandsSeparator !== undefined) {
    parts.push(`${JSON.stringify(style.thousandsSeparator)} between thousands`);
  }
  if (style.sign === "trailing") parts.push("its sign at the end");
  return parts.length === 0 ? "" : ` with ${parts.join(", ")}`;
}

/**
 * Writes a decimal string of a document in the style of the file. With a scale, adds the missing
 * zeros, drops extra zeros and refuses to drop any other digit: nothing is rounded.
 */
export function formatDecimal(
  value: string,
  style: NumberStyle,
  scale: number | undefined,
  where: Position,
): string {
  if (!DECIMAL.test(value)) {
    throw new FormatError(`${shown(value)} is not a decimal number such as 12 or -2.50`, where);
  }
  const negative = value.startsWith("-");
  const [whole, rest = ""] = (negative ? value.slice(1) : value).split(".") as [string, string?];
  let decimals = rest;
  if (scale !== undefined) {
    const kept = decimals.slice(0, scale);
    if (/[1-9]/.test(decimals.slice(scale))) {
      throw new FormatError(
        `${shown(value)} has ${decimals.length} decimals, the format writes ${scale}: it would be rounded`,
        where,
      );
    }
    decimals = kept.padEnd(scale, "0");
  }
  return styled(whole, decimals, negative, style);
}

/**
 * The decimal string of a document that a text written in `style` stands for, or undefined when
 * it is not one. Zero has no sign: -0.00 is what some programs write for a small amount once
 * rounded, and a canonical document refuses a quantity with a sign.
 */
export function readDecimal(text: string, style: NumberStyle): string | undefined {
  const number = unstyled(text, style);
  if (number === undefined) return undefined;
  const { decimals } = number;
  const whole = withoutLeadingZeros(number.whole);
  const value = decimals === undefined ? whole : `${whole}.${decimals}`;
  return number.negative && /[1-9]/.test(value) ? `-${value}` : value;
}

/** Reads a decimal number written in `style`, as a decimal string of a document. */
export function parseDecimal(text: string, style: NumberStyle, where: Position): string {
  const value = readDecimal(text, style);
  if (value === undefined) {
    throw new FormatError(
      `${shown(text)} is not a decimal number${describeStyle(style, true)}`,
      where,
    );
  }
  return value;
}

/** Writes a whole number of a document: a safe JSON integer, or a string of digits. */
export function formatInteger(value: unknown, style: NumberStyle, where: Position): string {
  const text =
    typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : typeof value === "string" && INTEGER.test(value) && Number.isSafeInteger(Number(value))
        ? value
        : undefined;
  if (text === undefined) {
    throw new FormatError(
      `${typeof value === "string" ? shown(value) : JSON.stringify(value)} is not a whole number`,
      where,
    );
  }
  const negative = text.startsWith("-");
  return styled(negative ? text.slice(1) : text, "", negative, style);
}

/** Reads a whole number as a JSON number, refusing one that a double cannot hold exactly. */
export function parseInteger(text: string, style: NumberStyle, where: Position): number {
  const number = unstyled(text, style, true);
  const value = number && Number(`${number.negative ? "-" : ""}${number.whole}`);
  if (value === undefined || !Number.isSafeInteger(value)) {
    throw new FormatError(
      `${shown(text)} is not a whole number between -${Number.MAX_SAFE_INTEGER} and ${Number.MAX_SAFE_INTEGER}${describeStyle(style, false)}`,
      where,
    );
  }
  return value === 0 ? 0 : value;
}

/** What implied decimals need of a column. */
interface Implied extends NumberStyle {
  scale?: number;
  impliedDecimals?: boolean;
}

/** The text of a number without its decimal mark, for a column with implied decimals. */
export const withoutMark = (column: Implied, text: string): string =>
  column.impliedDecimals ? text.replace(column.decimalMark, "") : text;

/**
 * The inverse of withoutMark: puts back the mark before the last `scale` digits. `asWritten` is
 * the text as the file has it, for the message.
 */
export function withMark(
  column: Implied,
  text: string,
  where: () => Position,
  asWritten = text,
): string {
  if (!column.impliedDecimals) return text;
  const number = unstyled(text, column, true);
  if (number === undefined) {
    throw new FormatError(
      `${shown(asWritten)} is not a number written with implied decimals`,
      where(),
    );
  }
  const scale = column.scale ?? 0;
  const digits = number.whole.padStart(scale + 1, "0");
  const marked = `${digits.slice(0, -scale)}${column.decimalMark}${digits.slice(-scale)}`;
  if (!number.negative) return marked;
  return column.sign === "trailing" ? `${marked}-` : `-${marked}`;
}

/** A text without the spaces around it: spaces only, and linear whatever the text. */
export function trimSpaces(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === " ") start++;
  while (end > start && text[end - 1] === " ") end--;
  return text.slice(start, end);
}

/** Whether a text holds nothing but spaces. A tab or a no-break space is a character. */
export function isBlank(text: string): boolean {
  for (let index = 0; index < text.length; index++) if (text[index] !== " ") return false;
  return true;
}

/** A text without the spaces, tabs and line breaks around it: what XML and JSON call white space. */
export function trimBlanks(text: string): string {
  const blank = (char: string | undefined) =>
    char === " " || char === "\n" || char === "\t" || char === "\r";
  let start = 0;
  let end = text.length;
  while (start < end && blank(text[start])) start++;
  while (end > start && blank(text[end - 1])) end--;
  return text.slice(start, end);
}

/**
 * The same text, kept as one piece. A parser adds up a long text from pieces, one for each escape
 * or line end, and V8 keeps the pieces of more than 12 characters, which take many times the room of
 * the text. Looking for a character makes it put them together.
 */
export function inOnePiece(text: string): string {
  if (text.length > 12) text.includes("\0");
  return text;
}
