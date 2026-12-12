import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localMidnight } from "./local-midnight.ts";

// The operator's time zone; Node reads TZ at each conversion.
const zone = process.env["TZ"];
beforeAll(() => {
  process.env["TZ"] = "Europe/Paris";
});
afterAll(() => {
  if (zone === undefined) delete process.env["TZ"];
  else process.env["TZ"] = zone;
});

describe("the start of a day of the date filters (#582)", () => {
  it("is the operator's midnight, not UTC's, in winter and in summer", () => {
    expect(localMidnight("2026-12-12")).toBe("2026-12-11T23:00:00.000Z");
    expect(localMidnight("2026-07-01")).toBe("2026-06-30T22:00:00.000Z");
  });

  it("keeps a year below 100 as typed", () => {
    expect(localMidnight("0099-06-01")).toMatch(/^0099-05-31T2/);
  });

  it("follows the change of hour", () => {
    // 29 March 2026: Paris moves from UTC+1 to UTC+2 at 02:00.
    expect(localMidnight("2026-03-29")).toBe("2026-03-28T23:00:00.000Z");
    expect(localMidnight("2026-03-30")).toBe("2026-03-29T22:00:00.000Z");
  });
});
