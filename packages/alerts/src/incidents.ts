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

export type IncidentKind = "failed" | "stuck" | "missing-acknowledgement";

/** A message that needs attention. The same message in the same state at the same moment is the same incident. */
export interface Incident {
  /** SHA-256 of kind, message and moment, in hexadecimal: the same however often it is found. */
  readonly id: string;
  readonly kind: IncidentKind;
  readonly message: MessageSnapshot;
}

/** The steps of processing: a message should not stay in one for long. */
const PROCESSING: ReadonlySet<MessageState> = new Set([
  "received",
  "parsed",
  "validated",
  "mapped",
]);

const MINUTE = 60_000;

/** The incident id: the kind, the message and when it entered its state. */
export function incidentId(kind: IncidentKind, message: MessageSnapshot): string {
  return createHash("sha256")
    .update(`${kind}\n${message.id}\n${message.since.toISOString()}`)
    .digest("hex");
}

/** The kind of incident a message is in at `now`, under `settings`, if any. */
export function kindOf(
  message: MessageSnapshot,
  settings: AlertSettings,
  now: Date,
): IncidentKind | undefined {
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
 * The incidents among `messages` at `now`. A message is in at most one; another environment's
 * messages are ignored. Pure: the same messages, settings and time give the same incidents.
 */
export function findIncidents(
  messages: Iterable<MessageSnapshot>,
  settings: AlertSettings,
  now: Date,
): Incident[] {
  const incidents: Incident[] = [];
  for (const message of messages) {
    const kind = kindOf(message, settings, now);
    if (kind !== undefined) incidents.push({ id: incidentId(kind, message), kind, message });
  }
  return incidents;
}
