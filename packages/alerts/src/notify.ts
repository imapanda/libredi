import { createHash } from "node:crypto";
import { alertEmail, type MailTransport } from "./email.ts";
import { type AlertEvent, alertEvent } from "./event.ts";
import { environmentOf, type Incident } from "./incidents.ts";
import type { AlertSettings, Channel } from "./settings.ts";
import type { AlertStore } from "./store.ts";

/**
 * How alerts leave Libredi. Only the connectors service reaches the Internet (ADR 10): the worker
 * implements both by sending a job to the connectors, which sign the webhook (their
 * Libredi-Timestamp, Libredi-Signature and Idempotency-Key headers, with the event id as key) and
 * speak SMTP. A sender resolves once the job is sent, and throws when it could not be.
 */
export interface Senders {
  readonly mail: MailTransport;
  readonly webhook: (
    channel: Extract<Channel, { type: "webhook" }>,
    event: AlertEvent,
  ) => Promise<void>;
}

export interface SendOptions {
  readonly store: AlertStore;
  readonly senders: Senders;
  readonly now: Date;
  /** How long after a failed attempt an alert is tried again. Default 5 minutes. */
  readonly retryAfterMs?: number;
}

export interface SendReport {
  /** Alerts sent now (one per incident and channel). */
  readonly sent: number;
  /** Alerts already sent, or being sent by another replica, or waiting for their retry. */
  readonly skipped: number;
  /** Alerts that did not go, to be tried again. */
  readonly failed: readonly {
    readonly incident: string;
    readonly channel: string;
    readonly reason: string;
  }[];
}

/**
 * Who a channel reaches, without its secret: an alert goes once per incident to each, whatever the
 * order of the channels and even when the settings are saved again.
 */
export function channelKey(channel: Channel): string {
  const target =
    channel.type === "email"
      ? `email\n${[...channel.to]
          .map((address) => address.toLowerCase())
          .sort()
          .join("\n")}`
      : `webhook\n${channel.url}`;
  return createHash("sha256").update(target).digest("hex").slice(0, 32);
}

/** What a channel is called in a report or a log: never its secret. */
function describe(channel: Channel): string {
  return channel.type === "email"
    ? `email to ${channel.to.join(", ")}`
    : `webhook ${new URL(channel.url).origin}`;
}

/**
 * Sends the alerts of `incidents` to every channel of `settings`, each at most once per incident
 * and channel across all replicas (the store decides). A channel that fails does not stop the
 * others; its alert is tried again on a later call, after `retryAfterMs`.
 */
export async function sendAlerts(
  incidents: Iterable<Incident>,
  settings: AlertSettings,
  options: SendOptions,
): Promise<SendReport> {
  const retryAfterMs = options.retryAfterMs ?? 5 * 60_000;
  let sent = 0;
  let skipped = 0;
  const failed: { incident: string; channel: string; reason: string }[] = [];

  for (const incident of incidents) {
    if (environmentOf(incident) !== settings.environment) continue;
    const event = alertEvent(incident, settings);
    for (const channel of settings.channels) {
      const key = `${incident.id}:${channelKey(channel)}`;
      if (!(await options.store.claim(key, options.now, retryAfterMs))) {
        skipped++;
        continue;
      }
      try {
        if (channel.type === "email")
          await options.senders.mail.send(
            alertEmail(event, channel.to, { together: "group" in incident }),
            channel,
          );
        else await options.senders.webhook(channel, event);
        await options.store.sent(key, options.now);
        sent++;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await options.store.failed(key, options.now, reason);
        failed.push({ incident: incident.id, channel: describe(channel), reason });
      }
    }
  }
  return { sent, skipped, failed };
}
