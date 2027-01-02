import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { message, messages, minutesAgo, NOW, settings } from "./fixtures.ts";
import {
  endpointIncidentId,
  findIncidents,
  incidentId,
  kindOf,
  undeliveredAcknowledgements,
} from "./incidents.ts";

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

  it("alerts on an acknowledgement that did not reach the partner, whatever the message's state", () => {
    const given = [
      message({ state: "delivered" }),
      message({ state: "duplicate" }),
      message({ environment: "test" }),
    ];
    const found = undeliveredAcknowledgements(given, settings);
    expect(found.map((incident) => [incident.kind, incident.message.state])).toEqual([
      ["acknowledgement-not-delivered", "delivered"],
      ["acknowledgement-not-delivered", "duplicate"],
    ]);
    // Not the incident of the message itself, when it failed at the same moment.
    const [failed] = findIncidents([message()], settings, NOW);
    expect(undeliveredAcknowledgements([message()], settings)[0]?.id).not.toBe(failed?.id);
    expect(undeliveredAcknowledgements(given, { ...settings, failed: false })).toEqual([]);
    // Of several that failed together, the first still open moves as they are sent again: one alert.
    const at = (time: string) =>
      undeliveredAcknowledgements([message({ since: new Date(time) })], settings)[0]?.id;
    expect(at("2026-01-15T10:04:00Z")).toBe(at("2026-01-15T10:41:30Z"));
    expect(at("2026-01-15T10:04:00Z")).not.toBe(at("2026-01-15T11:02:00Z"));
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

describe("the id of an endpoint incident", () => {
  const endpoint = {
    id: "retail-ftps",
    environment: "production" as const,
    since: NOW,
    notAfter: new Date("2026-02-14T00:00:00Z"),
  };
  const later = new Date(NOW.getTime() + 3_600_000);

  it("is the same when the check finds the same thing again, and new at the next threshold", () => {
    const thirty = endpointIncidentId("certificate-expiring", { ...endpoint, daysLeft: 30 });
    expect(
      endpointIncidentId("certificate-expiring", { ...endpoint, daysLeft: 30, since: later }),
    ).toBe(thirty);
    expect(endpointIncidentId("certificate-expiring", { ...endpoint, daysLeft: 7 })).not.toBe(
      thirty,
    );
    expect(
      endpointIncidentId("certificate-expiring", {
        ...endpoint,
        daysLeft: 30,
        notAfter: new Date("2027-02-14T00:00:00Z"),
      }),
    ).not.toBe(thirty);
    expect(endpointIncidentId("certificate-expired", { ...endpoint, since: later })).toBe(
      endpointIncidentId("certificate-expired", endpoint),
    );
  });

  it("is new for each host key presented, and differs between endpoints and kinds", () => {
    const key = (fingerprint: string, id = "retail-sftp") =>
      endpointIncidentId("host-key-changed", { ...endpoint, id, hostKeyFingerprint: fingerprint });
    expect(key(`SHA256:${"A".repeat(43)}`)).toBe(key(`SHA256:${"A".repeat(43)}`));
    expect(key(`SHA256:${"B".repeat(43)}`)).not.toBe(key(`SHA256:${"A".repeat(43)}`));
    expect(key(`SHA256:${"A".repeat(43)}`, "other")).not.toBe(key(`SHA256:${"A".repeat(43)}`));
    expect(endpointIncidentId("certificate-untrusted", endpoint)).not.toBe(
      endpointIncidentId("certificate-expired", endpoint),
    );
  });
});
