import { createHash } from "node:crypto";
import {
  type AlertEvent,
  type Channel,
  channelKey,
  type EmailMessage,
  type Senders,
} from "@libredi/alerts";
import { MAX_DELIVERY_NAME_BYTES } from "@libredi/contracts/delivery-name";
import { type Job, type SqlClient, sendJob } from "@libredi/queue";
import { DELIVER_QUEUE, deliverJobs, endpointGroup } from "./jobs.ts";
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
  return uuidOf(`${eventId}\n${channelKey(channel)}`);
}

/**
 * The same id, from the key `sendAlerts` claims the alert under (`<incident>:<channel key>`, the
 * incident being the event id): what the store records, so that the connectors' result finds it.
 */
export function alertDeliveryIdOfKey(key: string): string {
  const colon = key.indexOf(":");
  return uuidOf(`${key.slice(0, colon)}\n${key.slice(colon + 1)}`);
}

function uuidOf(text: string): string {
  const hex = createHash("sha256").update(text).digest("hex");
  const variant = ((Number.parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Whether a job's `messageId` is the delivery of an alert rather than a message. */
export const isAlertDelivery = (messageId: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-8/i.test(messageId);

/**
 * A name for the file the connectors deliver, as transport.deliver takes it (#472): one line,
 * without the characters partners' systems store or show wrongly. A colon becomes a dash
 * ("Production: ..." reads "Production - ..."); the other characters a name may not have become
 * spaces; no space or dot at the ends; at most MAX_DELIVERY_NAME_BYTES with the extension;
 * never a name Windows reserves. The mail keeps the real subject: the job carries it (`subject`).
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
  const spaced = plain
    .split(/\s+/)
    .join(" ")
    .replace(/( -)+ /g, " - "); // "a::b" reads "a - b", not "a - - b"
  let name = "";
  let bytes = 0;
  for (const character of spaced) {
    bytes += Buffer.byteLength(character, "utf8");
    if (bytes > MAX_DELIVERY_NAME_BYTES - Buffer.byteLength(extension, "utf8")) break;
    name += character;
  }
  name = name.replace(/^[ .]+|[ .]+$/g, "");
  if (name === "") name = "alert";
  else if (RESERVED.test(name)) name = `alert - ${name}`;
  return `${name}${extension}`;
}

/** The names Windows reserves, as contracts/jobs/transport-deliver.schema.json lists them. */
const RESERVED =
  /^(con|prn|aux|nul|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]) *(\..*)?$/i;

/** The subject of an alert's mail, as transport.deliver takes it: one line, 255 characters. */
function mailSubject(subject: string): string {
  let line = "";
  for (const character of subject) {
    const code = character.codePointAt(0) as number;
    const control =
      code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    line += control ? " " : character;
  }
  return Array.from(line.trim()).slice(0, 255).join("").trim() || "Libredi alert";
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
    subject?: string,
  ) => {
    if (channel.endpoint === undefined) {
      throw new Error("the channel names no endpoint of the connectors to send it through");
    }
    const archiveSha256 = await archive.put(bytes);
    const delivery: Job = {
      type: "transport.deliver",
      version: 1,
      messageId: alertDeliveryId(eventId, channel),
      environment,
      enqueuedAt: now().toISOString(),
      payload: {
        endpoint: channel.endpoint,
        fileName: name,
        archiveSha256,
        contentType,
        ...(subject === undefined ? {} : { subject: mailSubject(subject) }),
      },
    };
    const group = endpointGroup(environment, channel.endpoint);
    await sendJob(client, deliverJobs, DELIVER_QUEUE, delivery, { group });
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
          message.subject,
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
