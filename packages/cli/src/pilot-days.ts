/* The days of the pilot: texts such as 2030-10-15, in the time zone of the pilot file. */

/** The day of an instant in a time zone: 2030-10-15. */
export function dayOf(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const part = (type: string) => {
    const value = parts.find((p) => p.type === type)?.value;
    if (value === undefined) throw new Error(`no ${type} in a date of ${timeZone}`);
    return value;
  };
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Whether a text is a day of the calendar: 2030-10-15, not 2030-02-31. */
export function isDay(text: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text)) return false;
  const date = new Date(`${text}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

/** The day `count` days after `day`, or before it. */
export function addDays(day: string, count: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}
/** How many days from a day to a later one. */
export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
export const previous = (day: string) => addDays(day, -1);

export const WEEKDAYS = "sunday monday tuesday wednesday thursday friday saturday".split(" ");
export const weekdayOf = (day: string) =>
  WEEKDAYS[new Date(`${day}T12:00:00Z`).getUTCDay()] as string;

/** Monday to Friday. */
export const isWorkingDay = (day: string) => !["saturday", "sunday"].includes(weekdayOf(day));
