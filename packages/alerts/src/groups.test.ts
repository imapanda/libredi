import { describe, expect, it } from "vitest";
import { alertEmail } from "./email.ts";
import { alertEvent } from "./event.ts";
import { TOLD_ONE_BY_ONE, tellTogether } from "./groups.ts";
import {
  incidentId,
  type MessageIncident,
  type MessageIncidentKind,
  undeliveredAcknowledgements,
} from "./incidents.ts";
import type { AlertSettings } from "./settings.ts";

const NOW = new Date("2030-10-15T10:20:00Z");
const settings: AlertSettings = {
  environment: "production",
  failed: true,
  stuckAfterMinutes: 60,
  acknowledgementWithinMinutes: 1440,
  consoleUrl: "https://edi.example.org",
  channels: [],
};

let made = 0;
const incidents = (
  count: number,
  partner?: string,
  kind: MessageIncidentKind = "stuck",
): MessageIncident[] =>
  Array.from({ length: count }, () => {
    const n = ++made;
    const message = {
      id: `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
      environment: "production" as const,
      state: kind === "failed" ? ("failed" as const) : ("received" as const),
      since: new Date(NOW.getTime() - 7_200_000 - n * 1000),
      ...(partner === undefined ? {} : { partner }),
      ...(kind === "failed" ? { error: { code: "SYNTAX", message: "UNB is missing." } } : {}),
    };
    return { id: incidentId(kind, message), kind, message };
  });
const summaries = (of: readonly MessageIncident[], now = NOW) =>
  tellTogether(of, now).incidents.map((incident) => alertEvent(incident, settings).summary);

describe("tellTogether", () => {
  it("leaves a few incidents one alert each", () => {
    const few = [...incidents(TOLD_ONE_BY_ONE, "Sample Retail"), ...incidents(3, "B", "failed")];
    const told = tellTogether(few, NOW);
    expect(told.incidents).toEqual(few);
    expect(told.groups.size).toBe(0);
  });

  it("tells a backlog of every partner in one alert, about the oldest", () => {
    const backlog = Array.from({ length: 40 }, (_, n) => incidents(15, `Partner ${n}`)).flat();
    const told = tellTogether(backlog, NOW);
    expect(told.incidents).toHaveLength(1);
    const [incident] = told.incidents;
    const oldest = backlog.at(-1) as MessageIncident;
    expect(incident?.message).toBe(oldest.message);
    expect(told.groups.get(incident?.id as string)).toHaveLength(600);
    expect(alertEvent(incident as MessageIncident, settings)).toMatchObject({
      kind: "stuck",
      messageId: oldest.message.id,
      summary: `Production: 600 messages are stuck, the oldest received since ${oldest.message.since.toISOString()}.`,
    });
  });

  it("tells a busy partner apart, so that it does not hide the failure of another", () => {
    const flood = incidents(1000, "Sample Retail", "failed");
    const other = incidents(1, "Sample Wholesale", "failed");
    const told = tellTogether([...flood, ...other], NOW);
    expect(told.incidents).toHaveLength(2);
    expect(told.incidents).toContain(other[0]);
    expect(summaries([...flood, ...other])[0]).toMatch(
      /^Production: 1000 messages with Sample Retail failed, the first at 2030-.*Z \(SYNTAX\)\.$/,
    );
  });

  it("tells together what many partners have a little of, and the messages of no known partner", () => {
    const scattered = Array.from({ length: 30 }, (_, n) => incidents(1, `Partner ${n}`)).flat();
    expect(summaries(scattered)).toEqual([expect.stringMatching(/^Production: 30 messages are/)]);
    expect(summaries(incidents(12))).toEqual([
      expect.stringMatching(/^Production: 12 messages are/),
    ]);
    expect(summaries(incidents(11, "P", "missing-acknowledgement"))).toEqual([
      expect.stringMatching(/^Production: 11 messages with P have no acknowledgement, the first/),
    ]);
  });

  it("tells of the acknowledgements that did not reach a partner, apart from its failures", () => {
    const refused = { code: "REFUSED", message: "550 No such mailbox." };
    const undelivered = undeliveredAcknowledgements(
      incidents(25, "Sample Retail").map(({ message }) => ({
        ...message,
        state: "delivered",
        error: refused,
      })),
      settings,
    );
    const told = tellTogether([...undelivered, ...incidents(25, "Sample Retail", "failed")], NOW);
    expect(told.incidents).toHaveLength(2);
    const event = alertEvent(told.incidents[0] as MessageIncident, settings);
    expect(event).toMatchObject({
      kind: "acknowledgement-not-delivered",
      summary: expect.stringMatching(
        /^Production: 25 messages with Sample Retail have an acknowledgement \(CONTRL\) that did not reach the partner, the first since 2030-.*Z \(REFUSED\)\.$/,
      ),
    });
    expect(event).not.toHaveProperty("error");
  });

  it("says of many messages only what is true of them all, and that they are told together", () => {
    const failures = [...incidents(20, "A", "failed"), ...incidents(1, "B", "failed")];
    const [ofPartner] = tellTogether(failures, NOW).incidents;
    const event = alertEvent(ofPartner as MessageIncident, settings);
    expect(event).toMatchObject({ partner: "A", state: "failed" });
    expect(event).not.toHaveProperty("error");
    const scattered = Array.from({ length: 30 }, (_, n) => incidents(1, `P${n}`, "failed")).flat();
    const [ofAll] = tellTogether(scattered, NOW).incidents;
    expect(alertEvent(ofAll as MessageIncident, settings)).not.toHaveProperty("partner");
    const mail = alertEmail(event, ["edi-team@example.org"], { together: true });
    expect(mail.text).toContain(`The oldest:  ${(ofPartner as MessageIncident).message.id}`);
    expect(mail.text).toContain("for all of them together, once an hour at most");
    const one = alertEmail(alertEvent(failures[20] as MessageIncident, settings), [
      "a@example.org",
    ]);
    expect(one.text).toContain("Sent once for this incident");
  });

  it("is the same alert for an hour, whichever message is the oldest by then", () => {
    const id = (of: readonly MessageIncident[], at: Date) => tellTogether(of, at).incidents[0]?.id;
    const before = incidents(50, "Sample Retail");
    const after = incidents(40, "Sample Retail");
    const first = id(before, NOW);
    expect(id(after, new Date("2030-10-15T10:59:59Z"))).toBe(first);
    expect(id(after, new Date("2030-10-15T11:00:00Z"))).not.toBe(first);
    expect(id(incidents(50, "Sample Wholesale"), NOW)).not.toBe(first);
    expect(id(incidents(50, "Sample Retail", "failed"), NOW)).not.toBe(first);
  });
});
