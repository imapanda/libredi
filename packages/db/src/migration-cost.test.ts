import { expect, it } from "vitest";
import { measuredCosts } from "./migration-cost.ts";

it("reads the times a reason gives, and only in their form", () => {
  expect(
    measuredCosts(
      "6.5 s on 2,200,000 rows of api.messages and 12 s on 11000000 rows of api.transitions",
    ),
  ).toEqual([
    { seconds: 6.5, rows: 2_200_000, table: "api.messages" },
    { seconds: 12, rows: 11_000_000, table: "api.transitions" },
  ]);
  for (const reason of [
    "quick",
    "6 s on 2,200,000 messages",
    "6 min on 2,200,000 rows of api.messages",
    "6 s on 0 rows of api.messages",
    "1,6 s on 2 rows of api.messages",
  ]) {
    expect(measuredCosts(reason), reason).toEqual([]);
  }
});
