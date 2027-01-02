import type { AlertEvent } from "./event.ts";
import type { Channel } from "./settings.ts";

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
  /** `channel` is the email channel the message is for, with its endpoint when it names one. */
  send(message: EmailMessage, channel?: Extract<Channel, { type: "email" }>): Promise<void>;
}

/** The runbook of the operator: one entry per kind of alert, `#in-app-<kind>` (docs/runbook.md). */
export const RUNBOOK_URL = "https://github.com/imapanda/libredi/blob/main/docs/runbook.md";

/** The entry of the runbook that says what to do about an alert of this kind. */
export const runbookUrl = (kind: AlertEvent["kind"]): string => `${RUNBOOK_URL}#in-app-${kind}`;

const KIND: Record<AlertEvent["kind"], string> = {
  failed: "Failed",
  stuck: "Stuck",
  "missing-acknowledgement": "No acknowledgement",
  "acknowledgement-not-delivered": "Acknowledgement not delivered",
  "certificate-expiring": "Certificate expiring",
  "certificate-expired": "Certificate expired",
  "certificate-untrusted": "Certificate not trusted",
  "host-key-changed": "SFTP host key changed",
  test: "Test",
};

/** The lines about the subject: a message, the oldest of many (`together`), or an endpoint. */
function subjectLines(event: AlertEvent, together: boolean): string[] {
  if (event.kind === "test") {
    return [
      `Asked:       ${event.since}`,
      "",
      "Nothing needs a person: an administrator asked for this test, to check that alerts reach this channel.",
    ];
  }
  if ("messageId" in event) {
    return [
      `${together ? "The oldest:  " : "Message:     "}${event.messageId}`,
      ...(event.reference === undefined ? [] : [`Reference:   ${event.reference}`]),
      ...(event.partner === undefined ? [] : [`Partner:     ${event.partner}`]),
      event.kind === "acknowledgement-not-delivered"
        ? `State:       ${event.state}; its acknowledgement failed at ${event.since}`
        : `State:       ${event.state} since ${event.since}`,
      ...(event.error === undefined ? [] : ["", `Error ${event.error.code}:`, event.error.message]),
    ];
  }
  return [
    `Endpoint:    ${event.endpointId}`,
    ...(event.notAfter === undefined ? [] : [`Expires:     ${event.notAfter}`]),
    ...(event.daysLeft === undefined ? [] : [`Days left:   ${event.daysLeft}`]),
    ...(event.hostKeyFingerprint === undefined ? [] : [`Host key:    ${event.hostKeyFingerprint}`]),
    `Found:       ${event.since}`,
    "",
    event.kind === "host-key-changed"
      ? "Check with the partner that the key changed before trusting it: until then, Libredi does not connect."
      : "Renew or replace the certificate before it stops transfers with this endpoint.",
  ];
}

/**
 * The email of an event. The subject is the summary (one line already); the text gives the facts
 * and the link. Nothing in it is HTML, so nothing a partner sent can become a link or a script.
 * `together` says that the event tells of many messages, by the oldest (tellTogether).
 */
export function alertEmail(
  event: AlertEvent,
  to: readonly string[],
  { together = false }: { readonly together?: boolean } = {},
): EmailMessage {
  const lines = [
    event.summary,
    "",
    `What:        ${KIND[event.kind]}`,
    `Environment: ${event.environment}`,
    ...subjectLines(event, together),
    "",
    `Open it in Libredi: ${event.link}`,
    `What to do:        ${runbookUrl(event.kind)}`,
    "",
    "--",
    together
      ? "Sent by Libredi for all of them together, once an hour at most. Change what alerts in the console, Settings > Alerts."
      : "Sent once for this incident by Libredi. Change what alerts in the console, Settings > Alerts.",
  ];
  return {
    to,
    subject: `[Libredi] ${event.summary}`,
    text: `${lines.join("\n")}\n`,
    headers: { "Libredi-Event-Id": event.id },
  };
}
