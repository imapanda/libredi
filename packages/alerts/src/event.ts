import type { Incident, IncidentKind } from "./incidents.ts";
import type { AlertSettings, Environment } from "./settings.ts";

/** The event of an incident, as `contracts/alerts/alert-event.schema.json` describes it. */
export interface AlertEvent {
  readonly type: "libredi.alert";
  readonly version: 1;
  readonly id: string;
  readonly kind: IncidentKind;
  readonly environment: Environment;
  readonly messageId: string;
  readonly state: string;
  readonly since: string;
  readonly partner?: string;
  readonly reference?: string;
  readonly error?: { readonly code: string; readonly message: string };
  readonly link: string;
  readonly summary: string;
}

const ENVIRONMENT: Record<Environment, string> = { test: "Test", production: "Production" };

/** Control characters and line separators: they would break a header line or a log line. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]+/g;

/** Cuts text to `max` characters, on one line: what comes from a partner is not trusted. */
function oneLine(text: string, max: number): string {
  const flat = text.replace(CONTROL, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function summaryOf(incident: Incident): string {
  const { message } = incident;
  const what = [
    `${ENVIRONMENT[message.environment]}: message`,
    message.reference === undefined ? undefined : oneLine(message.reference, 60),
    message.partner === undefined ? undefined : `with ${oneLine(message.partner, 80)}`,
  ]
    .filter((part) => part !== undefined)
    .join(" ");
  switch (incident.kind) {
    case "failed":
      return `${what} failed${message.error === undefined ? "" : ` (${oneLine(message.error.code, 60)})`}.`;
    case "stuck":
      return `${what} has been ${message.state} since ${message.since.toISOString()}.`;
    case "missing-acknowledgement":
      return `${what} was delivered at ${message.since.toISOString()} and has no acknowledgement.`;
  }
}

/** The link to a message in the console. */
export function messageLink(consoleUrl: string, messageId: string): string {
  const base = consoleUrl.endsWith("/") ? consoleUrl : `${consoleUrl}/`;
  return new URL(`messages/${encodeURIComponent(messageId)}`, base).href;
}

/** The event of an incident, under the settings of its environment. */
export function alertEvent(incident: Incident, settings: AlertSettings): AlertEvent {
  const { message } = incident;
  return {
    type: "libredi.alert",
    version: 1,
    id: incident.id,
    kind: incident.kind,
    environment: message.environment,
    messageId: message.id,
    state: message.state,
    since: message.since.toISOString(),
    ...(message.partner === undefined ? {} : { partner: oneLine(message.partner, 200) }),
    ...(message.reference === undefined ? {} : { reference: oneLine(message.reference, 200) }),
    ...(incident.kind === "failed" && message.error !== undefined
      ? {
          error: {
            code: oneLine(message.error.code, 100),
            message: message.error.message.slice(0, 2000),
          },
        }
      : {}),
    link: messageLink(settings.consoleUrl, message.id),
    summary: oneLine(summaryOf(incident), 300),
  };
}
