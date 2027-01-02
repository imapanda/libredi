/**
 * The start of a day of `<input type="date">` (YYYY-MM-DD) in the operator's time zone, as the
 * instant the api takes (#582): a day in Paris starts at 23:00 UTC the day before in winter, and
 * at 22:00 in summer. Reading the field as a UTC day would leave out, or add, the files of those
 * first hours.
 */
export function localMidnight(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  // setFullYear, not the constructor, which reads a year below 100 as 19xx.
  const midnight = new Date(0);
  midnight.setFullYear(year ?? 0, (month ?? 1) - 1, date ?? 1);
  midnight.setHours(0, 0, 0, 0);
  return midnight.toISOString();
}

/** The day, YYYY-MM-DD, an instant of the api falls on in the operator's time zone. */
export function localDay(instant: string | undefined): string | undefined {
  if (instant === undefined) return undefined;
  const at = new Date(instant);
  const two = (part: number) => String(part).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}
