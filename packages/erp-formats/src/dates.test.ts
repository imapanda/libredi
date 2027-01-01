import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  compileDatePattern,
  DatePatternError,
  formatDate,
  hasTwoDigitYear,
  parseDate,
  readDate,
} from "./dates.ts";
import { FormatError } from "./errors.ts";

const message = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof FormatError || error instanceof DatePatternError) return error.message;
    throw error;
  }
  throw new Error("did not fail");
};

describe("date patterns", () => {
  it.each([
    ["dd/MM/yyyy", "2030-10-05", "05/10/2030"],
    ["yyyyMMdd", "2030-10-05", "20301005"],
    ["MM-dd-yyyy", "2030-10-05", "10-05-2030"],
    ["d.M.yyyy", "2030-10-05", "5.10.2030"],
    ["d.M.yyyy", "2030-01-25", "25.1.2030"],
    ["yyyy-MM-dd'T'HH:mm:ss", "2030-10-05T08:30:09", "2030-10-05T08:30:09"],
    ["yyyyMMddHHmm", "2030-10-05T08:30:00", "203010050830"],
    ["dd/MM/yyyy H:mm", "2030-10-05T08:30:00", "05/10/2030 8:30"],
    ["'D'yyyyMMdd", "2030-10-05", "D20301005"],
  ])("%s writes %s as %s, and reads it back", (pattern, iso, written) => {
    const compiled = compileDatePattern(pattern);
    expect(formatDate(iso, compiled, {})).toBe(written);
    expect(readDate(written, compiled)).toBe(iso);
  });

  it("reads a year of two digits in the hundred years the format says", () => {
    const compiled = compileDatePattern("ddMMyy", 1980);
    for (const [iso, written] of [
      ["1980-01-01", "010180"],
      ["1999-12-31", "311299"],
      ["2000-02-29", "290200"],
      ["2079-12-31", "311279"],
    ] as const) {
      expect(formatDate(iso, compiled, {})).toBe(written);
      expect(readDate(written, compiled)).toBe(iso);
    }
    expect(message(() => formatDate("2080-01-01", compiled, {}))).toBe(
      '"2080-01-01" is not between 1980 and 2079, the years that two digits stand for',
    );
    expect(readDate("010100", compileDatePattern("ddMMyy", 2000))).toBe("2000-01-01");
    expect(readDate("010199", compileDatePattern("ddMMyy", 2000))).toBe("2099-01-01");
  });

  it("round-trips every day, with every pattern", () => {
    const pattern = fc.constantFrom(
      compileDatePattern("dd/MM/yyyy"),
      compileDatePattern("yyyyMMdd"),
      compileDatePattern("d/M/yyyy"),
      compileDatePattern("M-d-yy", 1950),
      compileDatePattern("yyyy.MM.dd HH:mm:ss"),
    );
    const day = fc.date({
      min: new Date("1950-01-01T00:00:00Z"),
      max: new Date("2049-12-31T23:59:59Z"),
      noInvalidDate: true,
    });
    fc.assert(
      fc.property(pattern, day, (compiled, date) => {
        const iso = date.toISOString().slice(0, compiled.hasTime ? 19 : 10);
        expect(readDate(formatDate(iso, compiled, {}), compiled)).toBe(iso);
      }),
      { numRuns: 500 },
    );
  });

  it.each([
    ["31/02/2030", "February has no 31"],
    ["29/02/2030", "2030 is not a leap year"],
    ["00/10/2030", "no day 0"],
    ["12/13/2030", "no month 13"],
    ["1/10/2030", "dd is two digits"],
    ["01/10/30", "yyyy is four digits"],
    ["01/10/2030 ", "nothing follows"],
    ["01-10-2030", "another separator"],
    ["2030-10-01", "another order"],
    ["01/10/0000", "no year 0"],
    ["٠١/١٠/2030", "other digits"],
  ])("dd/MM/yyyy refuses %s: %s", (text) => {
    const compiled = compileDatePattern("dd/MM/yyyy");
    expect(message(() => parseDate(text, compiled, { line: 3 }))).toBe(
      `line 3: ${JSON.stringify(text)} is not a date of the calendar written dd/MM/yyyy`,
    );
  });

  it("says how to read zeros that stand for no date", () => {
    expect(message(() => parseDate("00000000", compileDatePattern("yyyyMMdd"), {}))).toBe(
      '"00000000" is not a date of the calendar written yyyyMMdd (if the file writes "00000000" for no date, say so with emptyAs)',
    );
  });

  it.each([
    ["24:00", "dd/MM/yyyy HH:mm"],
    ["08:60", "dd/MM/yyyy HH:mm"],
  ])("refuses the time %s", (time, pattern) => {
    expect(readDate(`01/10/2030 ${time}`, compileDatePattern(pattern))).toBeUndefined();
  });

  it.each([
    ["2030-10-05T08:30:00", "dd/MM/yyyy", "has a time, which dd/MM/yyyy does not write"],
    ["2030-10-05T08:30:00+02:00", "yyyyMMddHHmm", "has a UTC offset, which yyyyMMddHHmm does not"],
    ["2030-10-05T08:30:00Z", "dd/MM/yyyy", "has a UTC offset"],
    ["2030-10-05", "yyyyMMddHHmm", "has no time, which yyyyMMddHHmm writes"],
    ["2030-10-05T08:30:15", "yyyyMMddHHmm", "has seconds, which yyyyMMddHHmm does not write"],
    ["2030-02-30", "dd/MM/yyyy", "is not a date such as 2030-10-15"],
    ["05/10/2030", "dd/MM/yyyy", "is not a date such as 2030-10-15"],
    ["20301005", "yyyyMMdd", "is not a date such as 2030-10-15"],
  ])("refuses to write %s as %s", (value, pattern, expected) => {
    expect(message(() => formatDate(value, compileDatePattern(pattern), {}))).toContain(expected);
  });

  it.each([
    ["dd/MM", "gives no year"],
    ["yyyy", "gives no month"],
    ["dd/MM/yyyy dd", "gives the day twice"],
    ["dd/MM/yyyy yy", "gives the year twice"],
    ["DD/MM/YYYY", "has DD, which means nothing"],
    ["dd/mm/yyyy", "gives no month"],
    ["ddd/MM/yyyy", "has ddd, which means nothing"],
    ["yyyy-MM-ddTHH:mm", "has T, which means nothing"],
    ["yyyy-MM-dd'T", "has an apostrophe that is never closed"],
    ["yyyyMMdd HH", "gives the hour or the minute without the other"],
    ["yyyyMMdd ss", "gives the second without the hour"],
    ["dMyyyy", "has a day of one or two digits followed by another digit"],
    ["d''M/yyyy", "has a day of one or two digits followed by another digit"],
    ["M/d'1'yyyy", "has a day of one or two digits followed by another digit"],
    ["ddMMyy", "has a year of two digits: twoDigitYearsFrom must say"],
  ])("refuses the pattern %s", (pattern, expected) => {
    expect(message(() => compileDatePattern(pattern))).toContain(expected);
  });

  it("sees a two-digit year outside apostrophes only", () => {
    expect(hasTwoDigitYear("ddMMyy")).toBe(true);
    expect(hasTwoDigitYear("ddMMyyyy")).toBe(false);
    expect(hasTwoDigitYear("'yy'ddMMyyyy")).toBe(false);
  });
});
