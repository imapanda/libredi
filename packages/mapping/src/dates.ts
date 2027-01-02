import jsonata from "jsonata";

/* `$toMillis`, the same on every machine, and refusing a date that does not exist (#538). */

/**
 * What JSONata's `$toMillis` accepts without a picture: an ISO 8601 date, time optional, here with
 * its parts captured to check them against the calendar.
 */
const ISO_8601 =
  /^(\d{4})(?:-([01]\d))?(?:-([0-3]\d))?(?:T([0-2]\d):([0-5]\d):([0-5]\d))?(?:\.(\d+))?(?:([+-])([0-2]\d):?([0-5]\d)|Z)?$/;

/** The error JSONata gives for a timestamp it cannot read, so that the message is its own. */
const unreadable = (timestamp: unknown) => ({
  code: "D3110",
  // A partner's value goes into the message: 100 characters of it at most.
  value:
    typeof timestamp === "string" && timestamp.length > 100
      ? `${timestamp.slice(0, 100)}...`
      : typeof timestamp === "string"
        ? timestamp
        : typeof timestamp,
  stack: new Error().stack,
});

const isLeapYear = (year: number): boolean =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const daysIn = (year: number, month: number): number =>
  month === 2 ? (isLeapYear(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;

/**
 * An ISO 8601 timestamp as milliseconds, computed from its parts rather than by `Date.parse`: a
 * date that does not exist (`2030-02-31`, `2030-13-01`) is refused, where Node.js would move it to
 * another day and Firefox would give `NaN`. Without an offset, it is read as UTC.
 */
function isoToMillis(timestamp: string): number {
  const parts = ISO_8601.exec(timestamp);
  if (parts === null) throw unreadable(timestamp);
  const [, y, mo, d, h, mi, s, fraction, sign, oh, om] = parts;
  const year = Number(y);
  const month = mo === undefined ? 1 : Number(mo);
  const day = d === undefined ? 1 : Number(d);
  const [hours, minutes, seconds] = [h, mi, s].map((part) => Number(part ?? 0)) as [
    number,
    number,
    number,
  ];
  const valid =
    (d === undefined || mo !== undefined) &&
    // A fraction or an offset belongs to a time, as in the date-time format of JavaScript.
    (h !== undefined ||
      (fraction === undefined && sign === undefined && !timestamp.endsWith("Z"))) &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysIn(year, month) &&
    // 24:00:00 is the end of the day, as ECMAScript reads it too.
    (hours < 24 ||
      (hours === 24 && minutes === 0 && seconds === 0 && !/[1-9]/.test(fraction ?? ""))) &&
    (oh === undefined || Number(oh) < 24);
  if (!valid) throw unreadable(timestamp);
  const date = new Date(0);
  // setUTCFullYear, not Date.UTC, which reads the years 0 to 99 as 1900 to 1999.
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hours, minutes, seconds, Number((fraction ?? "").padEnd(3, "0").slice(0, 3)));
  const offset = sign === undefined ? 0 : (sign === "-" ? -1 : 1) * (Number(oh) * 60 + Number(om));
  return date.getTime() - offset * 60_000;
}

/** JSONata's own `$toMillis`, for a timestamp read with a picture, which does not use the clock. */
const builtinToMillis = jsonata("$toMillis($timestamp, $picture)");
/** JSONata's own `$fromMillis`, to write a time back with the picture it was read with. */
const builtinFromMillis = jsonata("$fromMillis($millis, $picture, $timezone)");

/** A marker of the time zone in a picture: `[Z]`, `[z]`, `[Z01:01t]`... */
const ZONE_MARKER = /\[\s*[Zz]/;
/** What can be an offset in a timestamp: `+01:00`, `-0500`, `+1`. */
const OFFSETS = /[+-]\d{1,2}(?::?\d{2})?/g;
/** How many of the last of them are tried as the offset of a timestamp. */
const MAX_OFFSETS = 4;

/** Text as JSONata's parser reads it: whatever the case, and numbers without leading zeros. */
const comparable = (text: string): string =>
  text.toLowerCase().replace(/\d+/g, (digits) => digits.replace(/^0+(?=\d)/, ""));

/**
 * Whether a time read with a picture, written back with that picture, gives the timestamp again.
 * JSONata builds the time from the parts it read and lets them overflow (`20300231` read with
 * `[Y0001][M01][D01]` gives 3 March), so a part out of its range writes back as another one. With
 * a time zone in the picture, the time is written back in each offset the timestamp may hold: the
 * offset printed has to be the one read.
 */
async function writesBack(millis: number, timestamp: string, picture: string): Promise<boolean> {
  // The last offsets only, once each: a timestamp has one, at its end or near it, and a long
  // text full of signs and digits must not cost a writing per sign.
  const offsets = (timestamp.match(OFFSETS) ?? []).slice(-MAX_OFFSETS).map((offset) => {
    const digits = offset.slice(1).replace(":", "");
    const [hours, minutes] =
      digits.length <= 2 ? [digits, "00"] : [digits.slice(0, -2), digits.slice(-2)];
    return `${offset[0]}${hours.padStart(2, "0")}${minutes}`;
  });
  const zones = ZONE_MARKER.test(picture) ? [...new Set(["+0000", ...offsets])] : [undefined];
  const expected = comparable(timestamp);
  for (const timezone of zones) {
    const written = await builtinFromMillis.evaluate({}, { millis, picture, timezone });
    if (typeof written === "string" && comparable(written) === expected) return true;
  }
  return false;
}

/**
 * `$toMillis` that reads a timestamp without an offset as UTC (JSONata hands it to `Date.parse`,
 * which reads it in the time zone of the machine, so the same mapping would give another result on
 * another server or in the browser), and that refuses a date or a time that does not exist, with
 * a picture or without one, rather than moving it to another day.
 */
export async function toMillisUtc(
  timestamp: unknown,
  picture?: unknown,
): Promise<number | undefined> {
  if (timestamp === undefined) return undefined;
  if (picture === undefined) {
    if (typeof timestamp !== "string") throw unreadable(timestamp);
    return isoToMillis(timestamp);
  }
  const millis = (await builtinToMillis.evaluate({}, { timestamp, picture })) as number | undefined;
  // Undefined when the timestamp does not match the picture, as JSONata gives it.
  if (millis === undefined) return undefined;
  if (
    !Number.isFinite(millis) ||
    typeof timestamp !== "string" ||
    typeof picture !== "string" ||
    !(await writesBack(millis, timestamp, picture))
  ) {
    throw unreadable(timestamp);
  }
  return millis;
}
