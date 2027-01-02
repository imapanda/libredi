import { createHash } from "node:crypto";
import type { AlertSettings, Environment } from "./settings.ts";

/** The states of a message (the lifecycle of `@libredi/lifecycle` and `api.message_states`). */
export type MessageState =
  | "received"
  | "parsed"
  | "validated"
  | "mapped"
  | "delivered"
  | "acknowledged"
  | "duplicate"
  | "failed";

/** What the worker reads of a message to decide whether it alerts. */
export interface MessageSnapshot {
  readonly id: string;
  readonly environment: Environment;
  readonly state: MessageState;
  /** When the message entered its state (the time of its last transition). */
  readonly since: Date;
  readonly partner?: string | undefined;
  readonly reference?: string | undefined;
  /** For a failed message: why. */
  readonly error?: { readonly code: string; readonly message: string } | undefined;
}

export type MessageIncidentKind =
  "failed" | "stuck" | "missing-acknowledgement" | "acknowledgement-not-delivered";

/** What the connectors find on an endpoint when they check its certificate or host key (#329). */
export type EndpointIncidentKind =
  "certificate-expiring" | "certificate-expired" | "certificate-untrusted" | "host-key-changed";

export type IncidentKind = MessageIncidentKind | EndpointIncidentKind;

/** What the connectors know of an endpoint with a problem. */
export interface EndpointSnapshot {
  /** The endpoint, by its name in the configuration. */
  readonly id: string;
  readonly environment: Environment;
  /** When the problem was found. */
  readonly since: Date;
  /** When the certificate expires, or expired. */
  readonly notAfter?: Date | undefined;
  /** Whole days until notAfter: the threshold reached (30, 7 or 1) for certificate-expiring. */
  readonly daysLeft?: number | undefined;
  /** The SHA-256 fingerprint of the host key presented, as OpenSSH prints it (`SHA256:...`). */
  readonly hostKeyFingerprint?: string | undefined;
}

/** A message that needs attention. The same message in the same state at the same moment is the same incident. */
export interface MessageIncident {
  /** SHA-256 of kind, message and moment, in hexadecimal: the same however often it is found. */
  readonly id: string;
  readonly kind: MessageIncidentKind;
  readonly message: MessageSnapshot;
  /** When it stands for many of its kind (tellTogether): how many, and of which partner. */
  readonly group?: { readonly messages: number; readonly partner?: string };
}

/** An endpoint that needs attention: it has no message and no state. */
export interface EndpointIncident {
  /** SHA-256 of kind, endpoint and what makes the incident one (see {@link endpointIncidentId}). */
  readonly id: string;
  readonly kind: EndpointIncidentKind;
  readonly endpoint: EndpointSnapshot;
}

export type Incident = MessageIncident | EndpointIncident;

/** The environment an incident belongs to, whatever its subject. */
export const environmentOf = (incident: Incident): Environment =>
  "message" in incident ? incident.message.environment : incident.endpoint.environment;

/** The steps of processing: a message should not stay in one for long. */
const PROCESSING: ReadonlySet<MessageState> = new Set([
  "received",
  "parsed",
  "validated",
  "mapped",
]);

const MINUTE = 60_000;

/** The incident id: the kind, the message and when it entered its state. */
export function incidentId(kind: MessageIncidentKind, message: MessageSnapshot): string {
  return createHash("sha256")
    .update(`${kind}\n${message.id}\n${message.since.toISOString()}`)
    .digest("hex");
}

/**
 * The id of an endpoint incident: one per certificate and threshold for certificate-expiring (the
 * alert at 30 days, then at 7, then at 1), one per certificate for certificate-expired, one per
 * day the certificate is found untrusted, and one per host key presented for host-key-changed. The
 * check that runs again finds the same incident, so the alert is sent once.
 */
export function endpointIncidentId(kind: EndpointIncidentKind, endpoint: EndpointSnapshot): string {
  const day = endpoint.since.toISOString().slice(0, 10);
  const what: Record<EndpointIncidentKind, string> = {
    "certificate-expiring": `${endpoint.notAfter?.toISOString() ?? ""}\n${endpoint.daysLeft ?? ""}`,
    "certificate-expired": endpoint.notAfter?.toISOString() ?? day,
    "certificate-untrusted": `${endpoint.notAfter?.toISOString() ?? ""}\n${day}`,
    "host-key-changed": endpoint.hostKeyFingerprint ?? day,
  };
  return createHash("sha256").update(`${kind}\n${endpoint.id}\n${what[kind]}`).digest("hex");
}

/** The incident of an endpoint the connectors found, with its id. */
export function endpointIncident(
  kind: EndpointIncidentKind,
  endpoint: EndpointSnapshot,
): EndpointIncident {
  return { id: endpointIncidentId(kind, endpoint), kind, endpoint };
}

/** The kind of incident a message is in at `now`, under `settings`, if any. */
export function kindOf(
  message: MessageSnapshot,
  settings: AlertSettings,
  now: Date,
): MessageIncidentKind | undefined {
  if (message.environment !== settings.environment) return undefined;
  const waited = now.getTime() - message.since.getTime();
  if (message.state === "failed") return settings.failed ? "failed" : undefined;
  if (PROCESSING.has(message.state)) {
    const limit = settings.stuckAfterMinutes;
    return limit !== null && waited >= limit * MINUTE ? "stuck" : undefined;
  }
  if (message.state === "delivered") {
    const limit = settings.acknowledgementWithinMinutes;
    return limit !== null && waited >= limit * MINUTE ? "missing-acknowledgement" : undefined;
  }
  return undefined;
}

/**
 * The incidents of the messages received whose acknowledgement (CONTRL) did not reach the partner,
 * whatever their own state: the connectors gave its delivery up, and the partner waits. `since` is
 * then when they did, and `error` why. Told with the failed messages, under the same setting.
 *
 * A file of many interchanges has many of them, and `since` is the first failure still open: it
 * moves each time one is sent again. The id holds its hour only, so that repairing them one after
 * the other tells nobody again, and a failure of a later hour does.
 */
export function undeliveredAcknowledgements(
  messages: Iterable<MessageSnapshot>,
  settings: AlertSettings,
): MessageIncident[] {
  if (!settings.failed) return [];
  const kind = "acknowledgement-not-delivered";
  return Array.from(messages)
    .filter((message) => message.environment === settings.environment)
    .map((message) => ({
      id: incidentId(kind, { ...message, since: startOfHour(message.since) }),
      kind,
      message,
    }));
}

const startOfHour = (time: Date): Date =>
  new Date(Math.floor(time.getTime() / (60 * MINUTE)) * 60 * MINUTE);

/**
 * The incidents among `messages` at `now`. A message is in at most one; another environment's
 * messages are ignored. Pure: the same messages, settings and time give the same incidents.
 */
export function findIncidents(
  messages: Iterable<MessageSnapshot>,
  settings: AlertSettings,
  now: Date,
): MessageIncident[] {
  const incidents: MessageIncident[] = [];
  for (const message of messages) {
    const kind = kindOf(message, settings, now);
    if (kind !== undefined) incidents.push({ id: incidentId(kind, message), kind, message });
  }
  return incidents;
}
