import { createHash } from "node:crypto";
import {
  type AlertEvent,
  type Channel,
  channelKey,
  type EmailMessage,
  type Senders,
} from "@libredi/alerts";
import { type SqlClient, sendJob } from "@libredi/queue";
import { DELIVER_QUEUE, deliverJobs } from "./jobs.ts";
import type { Archive } from "./ports.ts";

/*
 * Alerts leave Libredi through the connectors, the only service that reaches the Internet (ADR 10,
 * #315): the worker implements the Senders of @libredi/alerts by archiving what is to be sent and
 * sending a transport.deliver job to the outbound endpoint the channel names. For a webhook, the
 * file is the alert event as JSON; for an email, the text of alertEmail. The connectors' webhook
 * and SMTP senders send it, and report with transport.result like any delivery.
 */

/**
 * The id of the delivery of an alert to a channel, in the job envelope's `messageId`: a UUID of
 * version 8, the same for an incident and a channel however often it is sent, so that the
 * connectors give the receiver the same idempotency key. Messages have UUIDs of version 7: the
 * result handler tells an alert's result from a message's by the version.
 */
export function alertDeliveryId(eventId: string, channel: Channel): string {
  const hex = createHash("sha256")
    .update(`${eventId}\n${channelKey(channel)}`)
    .digest("hex");
  const variant = ((Number.parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Whether a job's `messageId` is the delivery of an alert rather than a message. */
export const isAlertDelivery = (messageId: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-8/i.test(messageId);

/**
 * A name for the file the connectors deliver, as transport.deliver takes it (#472): one line,
 * without the characters partners' systems store or show wrongly. A colon becomes a dash
 * ("Production: ..." reads "Production - ..."); the other characters a name may not have become
 * spaces; no space or dot at the ends; at most 200 bytes before the extension. The mail an alert
 * goes by takes its subject from this name.
 */
export function fileName(text: string, extension: string): string {
  let plain = "";
  for (const character of text) {
    const code = character.codePointAt(0) as number;
    const unsafe =
      '/\\*?"<>|'.includes(character) ||
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x061c ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x2069) ||
      code === 0xfeff;
    plain += character === ":" ? " - " : unsafe ? " " : character;
  }
  let name = plain
    .split(/\s+/)
    .join(" ")
    .replace(/ - ( - )+/g, " - ");
  while (Buffer.byteLength(name, "utf8") > 200) name = Array.from(name).slice(0, -1).join("");
  name = name.replace(/^[ .]+|[ .]+$/g, "");
  return `${name === "" ? "alert" : name}${extension}`;
}

export interface AlertSendersOptions {
  /** The connection of the transaction that claims the alert: the job is sent in it. */
  readonly client: SqlClient;
  readonly archive: Archive;
  readonly environment: "test" | "production";
  readonly now?: () => Date;
}

/** The Senders of @libredi/alerts for the worker: each alert is a transport.deliver job. */
export function alertSenders(options: AlertSendersOptions): Senders {
  const { client, archive, environment } = options;
  const now = options.now ?? (() => new Date());
  const deliver = async (
    channel: Channel,
    eventId: string,
    bytes: Uint8Array,
    name: string,
    contentType: string,
  ) => {
    if (channel.endpoint === undefined) {
      throw new Error("the channel names no endpoint of the connectors to send it through");
    }
    const archiveSha256 = await archive.put(bytes);
    await sendJob(client, deliverJobs, DELIVER_QUEUE, {
      type: "transport.deliver",
      version: 1,
      messageId: alertDeliveryId(eventId, channel),
      environment,
      enqueuedAt: now().toISOString(),
      payload: { endpoint: channel.endpoint, fileName: name, archiveSha256, contentType },
    });
  };
  return {
    mail: {
      async send(message: EmailMessage, channel?: Extract<Channel, { type: "email" }>) {
        if (channel === undefined) throw new Error("an alert email needs its channel");
        const eventId = message.headers["Libredi-Event-Id"] ?? "";
        await deliver(
          channel,
          eventId,
          new TextEncoder().encode(message.text),
          fileName(message.subject, ".txt"),
          "text/plain; charset=utf-8",
        );
      },
    },
    webhook: async (channel, event: AlertEvent) => {
      await deliver(
        channel,
        event.id,
        new TextEncoder().encode(JSON.stringify(event)),
        `libredi-alert-${event.id.slice(0, 16)}.json`,
        "application/json",
      );
    },
  };
}
