// Settings and messages for the tests, with fictitious data only.
import fc from "fast-check";
import {
  type EndpointIncident,
  type EndpointIncidentKind,
  endpointIncident,
  type MessageSnapshot,
  type MessageState,
} from "./incidents.ts";
import type { AlertSettings } from "./settings.ts";

export const SECRET = "a-webhook-secret-of-at-least-32-characters";

export const settings: AlertSettings = {
  environment: "production",
  failed: true,
  stuckAfterMinutes: 30,
  acknowledgementWithinMinutes: 240,
  consoleUrl: "https://libredi.example.com",
  channels: [
    { type: "email", to: ["edi-team@example.com"] },
    { type: "webhook", url: "https://hooks.example.com/libredi", secret: SECRET },
  ],
};

export const NOW = new Date("2026-01-15T12:00:00Z");
export const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

export const message = (overrides: Partial<MessageSnapshot> = {}): MessageSnapshot => ({
  id: "0193a5f0-7c2e-7a41-9d52-4a3f0d9d7a11",
  environment: "production",
  state: "failed",
  since: minutesAgo(1),
  partner: "Example Retail",
  reference: "ORD000042",
  error: { code: "MAPPING_FAILED", message: "The order has no delivery date." },
  ...overrides,
});

export const STATES: readonly MessageState[] = [
  "received",
  "parsed",
  "validated",
  "mapped",
  "delivered",
  "acknowledged",
  "duplicate",
  "failed",
];

/** Text as a partner may send it: control characters, line breaks, any length. */
const hostile = fc.oneof(
  fc.string({ maxLength: 400 }),
  fc.string({ unit: "binary", maxLength: 400 }),
  fc.constantFrom("ORD\r\nBcc: someone@example.net", "<script>alert(1)</script>", "\u2028x\u0000"),
);

export const messages: fc.Arbitrary<MessageSnapshot> = fc.record(
  {
    id: fc.uuid({ version: 7 }),
    environment: fc.constantFrom("test", "production"),
    state: fc.constantFrom(...STATES),
    since: fc.integer({ min: 0, max: 30 * 24 * 60 }).map(minutesAgo),
    partner: hostile,
    reference: hostile,
    error: fc.record({ code: hostile, message: hostile }),
  },
  { requiredKeys: ["id", "environment", "state", "since"] },
);

const ENDPOINT_KINDS: readonly EndpointIncidentKind[] = [
  "certificate-expiring",
  "certificate-expired",
  "certificate-untrusted",
  "host-key-changed",
];

/** Endpoint incidents as the connectors report them (#329), with names an operator may type. */
export const endpoints: fc.Arbitrary<EndpointIncident> = fc
  .record(
    {
      kind: fc.constantFrom(...ENDPOINT_KINDS),
      id: fc.string({ minLength: 1, maxLength: 200 }),
      since: fc.integer({ min: 0, max: 30 * 24 * 60 }).map(minutesAgo),
      notAfter: fc.integer({ min: -30 * 24 * 60, max: 60 * 24 * 60 }).map(minutesAgo),
      daysLeft: fc.constantFrom(30, 7, 1),
      hostKeyFingerprint: fc
        .uint8Array({ minLength: 32, maxLength: 32 })
        .map((bytes) => `SHA256:${Buffer.from(bytes).toString("base64").replace(/=+$/, "")}`),
    },
    { requiredKeys: ["kind", "id", "since"] },
  )
  .map(({ kind, ...endpoint }) =>
    endpointIncident(kind, { ...endpoint, environment: "production" }),
  );
