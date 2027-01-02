import { ApiError } from "@libredi/api-client";
import { describe, expect, it } from "vitest";
import { READ_AGAIN_MS, readAgainAfter } from "./recovery.ts";

const answered = (status: number, retryAfterSeconds?: number) =>
  new ApiError("failed", status, undefined, undefined, undefined, { retryAfterSeconds });

describe("readAgainAfter", () => {
  it("reads again when the api could not answer, as late as it asks, five minutes at most", () => {
    expect(readAgainAfter(answered(0), 1)).toBe(READ_AGAIN_MS);
    expect(readAgainAfter(answered(503), 1)).toBe(READ_AGAIN_MS);
    expect(readAgainAfter(answered(503, 7), 1)).toBe(READ_AGAIN_MS);
    expect(readAgainAfter(answered(429, 40), 1)).toBe(40_000);
    expect(readAgainAfter(answered(429, 86_400), 1)).toBe(300_000);
    // Each console a little later than another, and always as much.
    expect(readAgainAfter(answered(429, 40), 1.5)).toBe(60_000);
    expect(readAgainAfter(answered(503))).toBe(readAgainAfter(answered(503)));
  });

  it("does not ask again what was refused, nor when nothing failed", () => {
    for (const error of [answered(401), answered(404), answered(500), new TypeError("x"), null]) {
      expect(readAgainAfter(error)).toBe(false);
    }
  });
});
