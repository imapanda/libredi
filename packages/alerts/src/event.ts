import type {
  EndpointIncident,
  EndpointIncidentKind,
  Incident,
  MessageIncident,
  MessageIncidentKind,
} from "./incidents.ts";
import type { AlertSettings, Environment } from "./settings.ts";

/** What every event has, whatever its subject. */
interface Envelope {
  readonly type: "libredi.alert";
  readonly version: 1;
  readonly id: string;
  readonly environment: Environment;
  readonly since: string;
  readonly link: string;
  readonly summary: string;
}

/** The event of a message incident. */
export interface MessageAlertEvent extends Envelope {
  readonly kind: MessageIncidentKind;
  readonly messageId: string;
  readonly state: string;
  readonly partner?: string;
  readonly reference?: string;
  readonly error?: { readonly code: string; readonly message: string };
}

/** The event of an endpoint incident: no message, no state. */
export interface EndpointAlertEvent extends Envelope {
  readonly kind: EndpointIncidentKind;
  readonly endpointId: string;
  readonly notAfter?: string;
  readonly daysLeft?: number;
  readonly hostKeyFingerprint?: string;
}

/**
 * A test alert an administrator asked for (#548): nothing needs a person; it shows that a channel
 * reaches someone, through the same path as the alerts of incidents.
 */
export interface TestAlertEvent extends Envelope {
  readonly kind: "test";
}

/**
 * An alert, as `contracts/alerts/alert-event.schema.json` describes it: a common envelope, and a
 * message or an endpoint as its subject (`"messageId" in event`, `"endpointId" in event`), or
 * none for a test alert (`kind` is `test`).
 */
export type AlertEvent = MessageAlertEvent | EndpointAlertEvent | TestAlertEvent;

const ENVIRONMENT: Record<Environment, string> = { test: "Test", production: "Production" };

/** Control characters and line separators: they would break a header line or a log line. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]+/g;

/** Cuts text to `max` characters, on one line: what comes from a partner is not trusted. */
function oneLine(text: string, max: number): string {
  const flat = text.replace(CONTROL, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Many incidents told together: how many, of whom, and the oldest. */
function groupSummaryOf(
  incident: MessageIncident,
  group: NonNullable<MessageIncident["group"]>,
): string {
  const { message } = incident;
  const what = `${ENVIRONMENT[message.environment]}: ${group.messages} messages${group.partner === undefined ? "" : ` with ${oneLine(group.partner, 80)}`}`;
  const since = message.since.toISOString();
  switch (incident.kind) {
    case "failed":
      return `${what} failed, the first at ${since}${message.error === undefined ? "" : ` (${oneLine(message.error.code, 60)})`}.`;
    case "stuck":
      return `${what} are stuck, the oldest ${message.state} since ${since}.`;
    case "missing-acknowledgement":
      return `${what} have no acknowledgement, the first delivered at ${since}.`;
    case "acknowledgement-not-delivered":
      return `${what} have an acknowledgement (CONTRL) that did not reach the partner, the first since ${since}${message.error === undefined ? "" : ` (${oneLine(message.error.code, 60)})`}.`;
  }
}

function summaryOf(incident: MessageIncident): string {
  if (incident.group !== undefined) return groupSummaryOf(incident, incident.group);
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
    case "acknowledgement-not-delivered":
      return `${what}: its acknowledgement (CONTRL) did not reach the partner${message.error === undefined ? "" : ` (${oneLine(message.error.code, 60)})`}.`;
  }
}

/** The link to a message in the console. */
export function messageLink(consoleUrl: string, messageId: string): string {
  const base = consoleUrl.endsWith("/") ? consoleUrl : `${consoleUrl}/`;
  return new URL(`messages/${encodeURIComponent(messageId)}`, base).href;
}

const day = (date: Date) => date.toISOString().slice(0, 10);

function endpointSummaryOf(incident: EndpointIncident): string {
  const { endpoint } = incident;
  const what = `${ENVIRONMENT[endpoint.environment]}: the`;
  const name = oneLine(endpoint.id, 80);
  switch (incident.kind) {
    case "certificate-expiring": {
      const days =
        endpoint.daysLeft === undefined
          ? "soon"
          : endpoint.daysLeft === 1
            ? "in 1 day"
            : `in ${endpoint.daysLeft} days`;
      const on = endpoint.notAfter === undefined ? "" : `, on ${day(endpoint.notAfter)}`;
      return `${what} certificate of endpoint ${name} expires ${days}${on}.`;
    }
    case "certificate-expired":
      return `${what} certificate of endpoint ${name} expired${endpoint.notAfter === undefined ? "" : ` on ${day(endpoint.notAfter)}`}.`;
    case "certificate-untrusted":
      return `${what} certificate of endpoint ${name} is not trusted.`;
    case "host-key-changed":
      return `${what} SFTP server of endpoint ${name} presented another host key.`;
  }
}

/** The link to the alerts of the console. */
export function alertsLink(consoleUrl: string): string {
  const base = consoleUrl.endsWith("/") ? consoleUrl : `${consoleUrl}/`;
  return new URL("alerts", base).href;
}

/** The event of a test alert, asked at `requestedAt`, under the settings of its environment. */
export function testAlertEvent(
  test: { readonly id: string; readonly requestedAt: Date },
  settings: AlertSettings,
): TestAlertEvent {
  return {
    type: "libredi.alert",
    version: 1,
    id: test.id,
    kind: "test",
    environment: settings.environment,
    since: test.requestedAt.toISOString(),
    link: alertsLink(settings.consoleUrl),
    summary: `${ENVIRONMENT[settings.environment]}: a test alert. If you read this, the alerts of this environment reach you.`,
  };
}

/** The link to an endpoint in the console. */
export function endpointLink(consoleUrl: string, endpointId: string): string {
  const base = consoleUrl.endsWith("/") ? consoleUrl : `${consoleUrl}/`;
  return new URL(`endpoints/${encodeURIComponent(endpointId)}`, base).href;
}

/** The event of an incident, under the settings of its environment. */
export function alertEvent(incident: Incident, settings: AlertSettings): AlertEvent {
  return "message" in incident
    ? messageEvent(incident, settings)
    : endpointEvent(incident, settings);
}

function endpointEvent(incident: EndpointIncident, settings: AlertSettings): EndpointAlertEvent {
  const { endpoint } = incident;
  return {
    type: "libredi.alert",
    version: 1,
    id: incident.id,
    kind: incident.kind,
    environment: endpoint.environment,
    endpointId: endpoint.id,
    since: endpoint.since.toISOString(),
    ...(endpoint.notAfter === undefined ? {} : { notAfter: endpoint.notAfter.toISOString() }),
    ...(endpoint.daysLeft === undefined ? {} : { daysLeft: endpoint.daysLeft }),
    ...(endpoint.hostKeyFingerprint === undefined
      ? {}
      : { hostKeyFingerprint: endpoint.hostKeyFingerprint }),
    link: endpointLink(settings.consoleUrl, endpoint.id),
    summary: oneLine(endpointSummaryOf(incident), 300),
  };
}

/** What an alert says of an error in place of its text, which stays in the console. */
export const ERROR_IN_CONSOLE =
  "The detail of the error, which can quote the file, is in the console: follow the link.";

function messageEvent(incident: MessageIncident, settings: AlertSettings): MessageAlertEvent {
  // Of many messages told together, the event names the oldest; what is its own only (its partner,
  // unless it is theirs, its reference, its error) is not said of them all.
  const { group } = incident;
  const message =
    group === undefined
      ? incident.message
      : {
          ...incident.message,
          partner: group.partner,
          reference: undefined,
          error: undefined,
        };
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
    // The code, never the text: an alert leaves Libredi (a mailbox, a webhook), and the text of
    // an error can quote values of the file, a price or a GLN. The console has it (#400, ADR 14).
    ...((incident.kind === "failed" || incident.kind === "acknowledgement-not-delivered") &&
    message.error !== undefined
      ? {
          error: {
            code: oneLine(message.error.code, 100),
            message: ERROR_IN_CONSOLE,
          },
        }
      : {}),
    link: messageLink(settings.consoleUrl, message.id),
    summary: oneLine(summaryOf(incident), 300),
  };
}
