/*
 * The functions of Libredi, as contracts/mapping/README.md defines them, for the reference evaluator.
 * Written apart from those of the runner (@libredi/mapping), and in another way, so that the tests
 * that compare the two check the definition and not one copy of it.
 */

type Json = unknown;

const fail = (why: string): never => {
  throw new Error(why);
};

/** A decimal as a whole number of units of 10^-120: two decimals of 60 digits multiplied fit. */
const PLACES = 120;
const UNIT = 10n ** BigInt(PLACES);

const shape = (value: Json): RegExpExecArray => {
  // Fifteen digits are the most that a floating point number gives back as they were written.
  const exact =
    typeof value === "number" && Math.abs(value) < 1e15 && Number(value.toPrecision(15)) === value;
  const text = exact ? `${value}` : value;
  const match =
    typeof text === "string" && text.length <= 60 ? /^-?\d+(?:\.(\d+))?$/.exec(text) : null;
  return match ?? fail("not a decimal");
};
const placesOf = (value: Json): number => shape(value)[1]?.length ?? 0;
function units(value: Json): bigint {
  const [text] = shape(value);
  const [whole = "", fraction = ""] = text.replace("-", "").split(".");
  const size = BigInt(whole) * UNIT + BigInt(fraction.padEnd(PLACES, "0"));
  return text.startsWith("-") ? -size : size;
}

/** The text of a number of units, which has no digit after `places`. */
function written(size: bigint, places: number): string {
  const positive = size < 0n ? -size : size;
  const whole = `${positive / UNIT}`;
  const fraction = `${positive % UNIT}`.padStart(PLACES, "0").slice(0, places);
  const isZero = positive / 10n ** BigInt(PLACES - places) === 0n;
  return `${size < 0n && !isZero ? "-" : ""}${whole}${places === 0 ? "" : `.${fraction}`}`;
}

/** To the nearest multiple of 10^-places, half away from zero. `of` is how many units one is. */
function nearest(size: bigint, of: bigint, places: number): bigint {
  const step = (of * UNIT) / 10n ** BigInt(places);
  const negative = size < 0n !== of < 0n;
  const [top, bottom] = [size < 0n ? -size : size, step < 0n ? -step : step];
  const count = top / bottom + ((top % bottom) * 2n >= bottom ? 1n : 0n);
  return ((negative ? -count : count) * UNIT) / 10n ** BigInt(places);
}

const checkedPlaces = (value: Json): number =>
  [...Array(21).keys()].includes(value as number)
    ? (value as number)
    : fail("not a number of places");

const LAYOUTS: Record<string, [RegExp, time: boolean]> = {
  "101": [/^(?<y>\d\d)(?<M>\d\d)(?<d>\d\d)$/, false],
  "102": [/^(?<y>\d{4})(?<M>\d\d)(?<d>\d\d)$/, false],
  "201": [/^(?<y>\d\d)(?<M>\d\d)(?<d>\d\d)(?<H>\d\d)(?<m>\d\d)$/, true],
  "203": [/^(?<y>\d{4})(?<M>\d\d)(?<d>\d\d)(?<H>\d\d)(?<m>\d\d)$/, true],
  "204": [/^(?<y>\d{4})(?<M>\d\d)(?<d>\d\d)(?<H>\d\d)(?<m>\d\d)(?<s>\d\d)$/, true],
};
const layoutOf = (format: Json) =>
  (typeof format === "string" ? LAYOUTS[format] : undefined) ?? fail("not a known format");

/** A day and a time that exist, as `YYYY-MM-DDTHH:MM:SS`: written back, they are the same. */
function existing(text: string): string {
  const date = new Date(`${text}Z`);
  const same = !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
  return same ? text : fail("not a date that exists");
}

function fromEdiDate(date: Json, second: Json, third: Json): string | undefined {
  const element = typeof date === "object" ? (date as { c2?: Json; c3?: Json }) : undefined;
  const text = element === undefined ? date : element.c2;
  if (text === undefined) return undefined;
  if (typeof text !== "string") return fail("not a text");
  const [layout, time] = layoutOf(element === undefined ? second : element.c3);
  const offset = element === undefined ? third : second;
  const {
    y,
    M,
    d,
    H = "00",
    m = "00",
    s = "00",
  } = layout.exec(String(text))?.groups ?? fail("format");
  const moment = existing(`${y?.padStart(4, "20")}-${M}-${d}T${H}:${m}:${s}`);
  if (!time) return moment.slice(0, 10);
  const known = /^(Z|[+-](0\d|1[0-4]):[0-5]\d)$/.test(String(offset));
  return known ? `${moment}${offset}` : fail("no offset");
}

function toEdiDate(date: Json, format: Json): string | undefined {
  if (date === undefined) return undefined;
  const [, time] = layoutOf(format);
  const match =
    /^(\d{4}-\d\d-\d\d)(?:T(\d\d:\d\d)(:\d\d)?(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?)?$/.exec(
      String(date),
    ) ?? fail("not a date");
  const [, day, clock, second = ":00"] = match;
  if (time && clock === undefined) fail("no time");
  const all = existing(`${day}T${clock ?? "00:00"}${second}`).replace(/\D/g, "");
  const short = format === "101" || format === "201";
  if (short && !all.startsWith("20")) fail("not a year of this century");
  const length = { "101": 6, "102": 8, "201": 10, "203": 12, "204": 14 }[String(format)];
  return (short ? all.slice(2) : all).slice(0, length);
}

/** By name, with the JSONata signature of each. */
export const REFERENCE_FUNCTIONS: Readonly<
  Record<string, readonly [(...given: Json[]) => Json, signature: string]>
> = {
  fromEdiDate: [fromEdiDate, "<(so)-s?s?:s>"],
  toEdiDate: [toEdiDate, "<s-s:s>"],
  decimalSum: [
    (values) =>
      values === undefined
        ? undefined
        : written(
            (values as Json[]).reduce<bigint>((sum, value) => sum + units(value), 0n),
            Math.max(0, ...(values as Json[]).map(placesOf)),
          ),
    "<a:s>",
  ],
  decimalSubtract: [
    (a, b) =>
      a === undefined || b === undefined
        ? undefined
        : written(units(a) - units(b), Math.max(placesOf(a), placesOf(b))),
    "<(sn)(sn):s>",
  ],
  decimalMultiply: [
    (a, b) =>
      a === undefined || b === undefined
        ? undefined
        : written((units(a) * units(b)) / UNIT, placesOf(a) + placesOf(b)),
    "<(sn)(sn):s>",
  ],
  decimalDivide: [
    (a, b, places) => {
      if (a === undefined || b === undefined) return undefined;
      const by = units(b) || fail("division by zero");
      return written(nearest(units(a) * UNIT, by, checkedPlaces(places)), checkedPlaces(places));
    },
    "<(sn)(sn)n:s>",
  ],
  decimalRound: [
    (value, places) =>
      value === undefined
        ? undefined
        : written(nearest(units(value), 1n, checkedPlaces(places)), checkedPlaces(places)),
    "<(sn)n:s>",
  ],
};
