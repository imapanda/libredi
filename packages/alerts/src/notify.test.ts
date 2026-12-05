import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { EmailMessage } from "./email.ts";
import type { AlertEvent } from "./event.ts";
import { message, messages, minutesAgo, NOW, SECRET, settings } from "./fixtures.ts";
import { endpointIncident, findIncidents } from "./incidents.ts";
import { channelKey, sendAlerts } from "./notify.ts";
import { MemoryAlertStore } from "./store.ts";

const recorder = () => {
  const emails: EmailMessage[] = [];
  const hooks: AlertEvent[] = [];
  return {
    emails,
    hooks,
    senders: {
      mail: { send: async (email: EmailMessage) => void emails.push(email) },
      webhook: async (_channel: unknown, event: AlertEvent) => void hooks.push(event),
    },
  };
};

describe("sending alerts", () => {
  it("sends an endpoint incident once per channel, and the next threshold as a new incident", async () => {
    const store = new MemoryAlertStore();
    const { emails, hooks, senders } = recorder();
    const at = (daysLeft: number, since: Date) =>
      endpointIncident("certificate-expiring", {
        id: "retail-ftps",
        environment: "production",
        since,
        notAfter: new Date("2026-02-14T00:00:00Z"),
        daysLeft,
      });
    // The check runs every hour: the same threshold found again is the same incident.
    await sendAlerts([at(30, NOW)], settings, { store, senders, now: NOW });
    await sendAlerts([at(30, minutesAgo(-60))], settings, { store, senders, now: minutesAgo(-60) });
    await sendAlerts([at(7, minutesAgo(-60 * 24 * 23))], settings, { store, senders, now: NOW });
    expect(emails).toHaveLength(2);
    expect(hooks.map((event) => ("daysLeft" in event ? event.daysLeft : undefined))).toEqual([
      30, 7,
    ]);
  });

  it("sends each incident once to each channel, however often it is found", async () => {
    const store = new MemoryAlertStore();
    const { emails, hooks, senders } = recorder();
    const incidents = findIncidents([message()], settings, NOW);
    const first = await sendAlerts(incidents, settings, { store, senders, now: NOW });
    const again = await sendAlerts(incidents, settings, {
      store,
      senders,
      now: new Date(NOW.getTime() + 3_600_000),
    });
    expect(first).toEqual({ sent: 2, skipped: 0, failed: [] });
    expect(again).toEqual({ sent: 0, skipped: 2, failed: [] });
    expect(emails).toHaveLength(1);
    expect(emails[0]?.to).toEqual(["edi-team@example.com"]);
    expect(hooks.map((event) => ("messageId" in event ? event.messageId : undefined))).toEqual([
      message().id,
    ]);
  });

  it("alerts again when the message fails again after a replay: a new incident", async () => {
    const store = new MemoryAlertStore();
    const { emails, senders } = recorder();
    await sendAlerts(findIncidents([message({ since: minutesAgo(90) })], settings, NOW), settings, {
      store,
      senders,
      now: NOW,
    });
    await sendAlerts(findIncidents([message({ since: minutesAgo(5) })], settings, NOW), settings, {
      store,
      senders,
      now: NOW,
    });
    expect(emails).toHaveLength(2);
  });

  it("tries a failed channel again after the delay, without stopping the others", async () => {
    const store = new MemoryAlertStore();
    const { emails, senders } = recorder();
    let down = true;
    const webhook = async () => {
      if (down) throw new Error("The webhook answered 503");
    };
    const incidents = findIncidents([message()], settings, NOW);
    const options = { store, senders: { ...senders, webhook }, retryAfterMs: 60_000 };
    const first = await sendAlerts(incidents, settings, { ...options, now: NOW });
    expect(first.sent).toBe(1);
    expect(first.failed).toEqual([
      {
        incident: incidents[0]?.id,
        channel: "webhook https://hooks.example.com",
        reason: "The webhook answered 503",
      },
    ]);
    down = false;
    const tooSoon = await sendAlerts(incidents, settings, {
      ...options,
      now: new Date(NOW.getTime() + 30_000),
    });
    expect(tooSoon).toEqual({ sent: 0, skipped: 2, failed: [] });
    const later = await sendAlerts(incidents, settings, {
      ...options,
      now: new Date(NOW.getTime() + 60_000),
    });
    expect(later).toEqual({ sent: 1, skipped: 1, failed: [] });
    expect(emails).toHaveLength(1);
  });

  it("never names the webhook secret in a report", async () => {
    const report = await sendAlerts(findIncidents([message()], settings, NOW), settings, {
      store: new MemoryAlertStore(),
      senders: {
        mail: { send: async () => {} },
        webhook: async () => Promise.reject(new Error("down")),
      },
      now: NOW,
    });
    expect(JSON.stringify(report)).not.toContain(SECRET);
  });

  it("knows a channel by whom it reaches, not by its place or its secret", () => {
    expect(channelKey({ type: "email", to: ["B@example.com", "a@example.com"] })).toBe(
      channelKey({ type: "email", to: ["a@example.com", "b@example.com"] }),
    );
    const hook = { type: "webhook", url: "https://hooks.example.com/x", secret: SECRET } as const;
    expect(channelKey(hook)).toBe(channelKey({ ...hook, secret: `${SECRET}-rotated` }));
    expect(channelKey(hook)).not.toBe(channelKey({ ...hook, url: "https://hooks.example.com/y" }));
  });

  it("delivers exactly once per incident and channel, with concurrent replicas and flaky channels", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(messages, { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 2, max: 5 }),
        fc.infiniteStream(fc.boolean()),
        async (all, replicas, failures) => {
          const store = new MemoryAlertStore();
          const delivered: string[] = [];
          const flaky = (what: string) => async (event: AlertEvent) => {
            await Promise.resolve();
            if (failures.next().value) throw new Error("unavailable");
            delivered.push(`${event.id}:${what}`);
          };
          const mail = flaky("email");
          const hook = flaky("webhook");
          const senders = {
            mail: {
              send: (email: EmailMessage) =>
                mail({ id: email.headers["Libredi-Event-Id"] } as AlertEvent),
            },
            webhook: (_channel: unknown, event: AlertEvent) => hook(event),
          };
          const incidents = findIncidents(all, settings, NOW);
          // Rounds a minute apart until nothing fails; each round, every replica at once.
          for (let round = 0; round < 50; round++) {
            const now = new Date(NOW.getTime() + round * 60_000);
            const reports = await Promise.all(
              Array.from({ length: replicas }, () =>
                sendAlerts(incidents, settings, { store, senders, now, retryAfterMs: 60_000 }),
              ),
            );
            if (
              reports.every((report) => report.failed.length === 0) &&
              delivered.length === incidents.length * 2
            )
              break;
          }
          const expected = incidents.flatMap((incident) => [
            `${incident.id}:email`,
            `${incident.id}:webhook`,
          ]);
          expect(delivered.sort()).toEqual(expected.sort());
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("the package", () => {
  it("makes no network call of its own: only the connectors reach the Internet (ADR 10)", async () => {
    const { readdir, readFile } = await import("node:fs/promises");
    const folder = new URL("./", import.meta.url);
    for (const name of (await readdir(folder)).filter(
      (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
    )) {
      const code = await readFile(new URL(name, folder), "utf8");
      expect(code, name).not.toMatch(
        /\bfetch\(|node:(https?|net|tls|dgram)|XMLHttpRequest|WebSocket/,
      );
    }
  });
});
