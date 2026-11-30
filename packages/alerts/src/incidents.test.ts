import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { message, messages, minutesAgo, NOW, settings } from "./fixtures.ts";
import { findIncidents, incidentId, kindOf } from "./incidents.ts";

describe("which messages alert", () => {
  it.each([
    ["a failed message", message({ state: "failed" }), "failed"],
    [
      "a message received 30 minutes ago",
      message({ state: "received", since: minutesAgo(30) }),
      "stuck",
    ],
    ["a message mapped 2 hours ago", message({ state: "mapped", since: minutesAgo(120) }), "stuck"],
    [
      "a message parsed 29 minutes ago",
      message({ state: "parsed", since: minutesAgo(29) }),
      undefined,
    ],
    [
      "a message delivered 4 hours ago",
      message({ state: "delivered", since: minutesAgo(240) }),
      "missing-acknowledgement",
    ],
    [
      "a message delivered 3 hours ago",
      message({ state: "delivered", since: minutesAgo(180) }),
      undefined,
    ],
    [
      "an acknowledged message",
      message({ state: "acknowledged", since: minutesAgo(9999) }),
      undefined,
    ],
    ["a duplicate", message({ state: "duplicate", since: minutesAgo(9999) }), undefined],
    ["a failed message of another environment", message({ environment: "test" }), undefined],
  ])("%s", (_label, snapshot, expected) => {
    expect(kindOf(snapshot, settings, NOW)).toBe(expected);
  });

  it("follows the settings: what is switched off never alerts", () => {
    const quiet = {
      ...settings,
      failed: false,
      stuckAfterMinutes: null,
      acknowledgementWithinMinutes: null,
    };
    fc.assert(
      fc.property(fc.array(messages, { maxLength: 30 }), (all) => {
        expect(findIncidents(all, quiet, NOW)).toEqual([]);
      }),
    );
  });

  it("finds at most one incident per message, only in its environment, the same each time", () => {
    fc.assert(
      fc.property(fc.array(messages, { maxLength: 30 }), (all) => {
        const found = findIncidents(all, settings, NOW);
        expect(found.every((incident) => incident.message.environment === "production")).toBe(true);
        expect(new Set(found.map((incident) => incident.message)).size).toBe(found.length);
        expect(findIncidents(all, settings, NOW)).toEqual(found);
      }),
    );
  });

  it("names an incident by kind, message and moment: failing again later is a new incident", () => {
    const first = message({ since: minutesAgo(60) });
    expect(incidentId("failed", first)).toBe(
      incidentId("failed", { ...first, partner: "renamed" }),
    );
    expect(incidentId("failed", first)).not.toBe(
      incidentId("failed", message({ since: minutesAgo(5) })),
    );
    expect(incidentId("failed", first)).not.toBe(incidentId("stuck", first));
    expect(incidentId("failed", first)).toMatch(/^[0-9a-f]{64}$/);
  });
});
