import type { AlertEvent } from "./event.ts";

/** An email to send. The transport adds the sender and the date. */
export interface EmailMessage {
  readonly to: readonly string[];
  readonly subject: string;
  readonly text: string;
  /** Headers to add, such as the event id, for threading and filtering. */
  readonly headers: Readonly<Record<string, string>>;
}

/** Sends email: SMTP in the worker, a list in the tests. */
export interface MailTransport {
  send(message: EmailMessage): Promise<void>;
}

const KIND: Record<AlertEvent["kind"], string> = {
  failed: "Failed",
  stuck: "Stuck",
  "missing-acknowledgement": "No acknowledgement",
};

/**
 * The email of an event. The subject is the summary (one line already); the text gives the facts
 * and the link. Nothing in it is HTML, so nothing a partner sent can become a link or a script.
 */
export function alertEmail(event: AlertEvent, to: readonly string[]): EmailMessage {
  const lines = [
    event.summary,
    "",
    `What:        ${KIND[event.kind]}`,
    `Environment: ${event.environment}`,
    `Message:     ${event.messageId}`,
    ...(event.reference === undefined ? [] : [`Reference:   ${event.reference}`]),
    ...(event.partner === undefined ? [] : [`Partner:     ${event.partner}`]),
    `State:       ${event.state} since ${event.since}`,
    ...(event.error === undefined ? [] : ["", `Error ${event.error.code}:`, event.error.message]),
    "",
    `Open it in Libredi: ${event.link}`,
    "",
    "--",
    "Sent once for this incident by Libredi. Change what alerts in the console, Settings > Alerts.",
  ];
  return {
    to,
    subject: `[Libredi] ${event.summary}`,
    text: `${lines.join("\n")}\n`,
    headers: { "Libredi-Event-Id": event.id },
  };
}
