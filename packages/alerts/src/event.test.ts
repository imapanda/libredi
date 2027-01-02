import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { alertEmail } from "./email.ts";
import { alertEvent, endpointLink, messageLink, testAlertEvent } from "./event.ts";
import { endpoints, message, messages, NOW, settings } from "./fixtures.ts";
import {
  type EndpointIncidentKind,
  endpointIncident,
  findIncidents,
  undeliveredAcknowledgements,
} from "./incidents.ts";

const schema = JSON.parse(
  readFileSync(
    new URL("../../../contracts/alerts/alert-event.schema.json", import.meta.url),
    "utf8",
  ),
);
const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);
const validate = ajv.compile(schema);

describe("the alert event", () => {
  it("has a documented example that follows the schema", () => {
    const example = JSON.parse(
      readFileSync(
        new URL("../../../contracts/alerts/examples/alert-event.json", import.meta.url),
        "utf8",
      ),
    );
    expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
  });

  it("of a test alert follows the schema, links to the alerts, and its email says it is a test", () => {
    const event = testAlertEvent({ id: "a".repeat(64), requestedAt: NOW }, settings);
    expect(validate(event), JSON.stringify(validate.errors)).toBe(true);
    expect(event).toMatchObject({ kind: "test", since: NOW.toISOString() });
    expect(event.link).toMatch(/\/alerts$/);
    const email = alertEmail(event, ["edi-team@example.org"]);
    expect(email.subject).toMatch(/^\[Libredi\] .*: a test alert\./);
    expect(email.text).toMatch(/What: +Test/);
    expect(email.text).toMatch(/Nothing needs a person/);
    expect(email.headers["Libredi-Event-Id"]).toBe("a".repeat(64));
    // A test names no message and no endpoint.
    expect(validate({ ...event, messageId: "0190a1b2-0000-7000-8000-000000000001" })).toBe(false);
  });

  it("follows contracts/alerts/alert-event.schema.json, whatever the message holds", () => {
    fc.assert(
      fc.property(fc.array(messages, { maxLength: 20 }), (all) => {
        for (const incident of findIncidents(all, settings, NOW)) {
          const event = alertEvent(incident, settings);
          expect(validate(event), JSON.stringify(validate.errors)).toBe(true);
        }
      }),
    );
  });

  it("says what happened in one line, with the reference, the partner and the error code", () => {
    const [incident] = findIncidents([message()], settings, NOW);
    const event = alertEvent(incident as NonNullable<typeof incident>, settings);
    expect(event.summary).toBe(
      "Production: message ORD000042 with Example Retail failed (MAPPING_FAILED).",
    );
    expect(event.link).toBe(
      "https://libredi.example.com/messages/0193a5f0-7c2e-7a41-9d52-4a3f0d9d7a11",
    );
  });

  it("says that an acknowledgement did not reach the partner, with the code of the failure only", () => {
    const [incident] = undeliveredAcknowledgements(
      [
        message({
          state: "duplicate",
          error: { code: "REFUSED", message: "The server 203.0.113.7 refused the password." },
        }),
      ],
      settings,
    );
    const event = alertEvent(incident as NonNullable<typeof incident>, settings);
    expect(validate(event), JSON.stringify(validate.errors)).toBe(true);
    expect(event.summary).toBe(
      "Production: message ORD000042 with Example Retail: its acknowledgement (CONTRL) did not reach the partner (REFUSED).",
    );
    const email = alertEmail(event, ["edi-team@example.com"]);
    expect(email.text).toMatch(/State: +duplicate; its acknowledgement failed at /);
    expect(email.text).toContain("#in-app-acknowledgement-not-delivered");
    expect(JSON.stringify(event) + email.text).not.toContain("203.0.113.7");
  });

  it("never quotes the text of an error, which can hold values of the file (#400)", () => {
    const quoting = message({
      error: { code: "INVALID_PRICE", message: "Price 12.50 of GLN 5412345000013 is not valid." },
    });
    const [incident] = findIncidents([quoting], settings, NOW);
    const event = alertEvent(incident as NonNullable<typeof incident>, settings);
    expect(event).toMatchObject({ error: { code: "INVALID_PRICE" } });
    const email = alertEmail(event, ["edi-team@example.com"]);
    for (const text of [JSON.stringify(event), email.subject, email.text]) {
      expect(text).not.toMatch(/12\.50|5412345000013/);
    }
    expect(email.text).toContain("INVALID_PRICE");
    expect(email.text).toContain(`Open it in Libredi: ${settings.consoleUrl}/messages/`);
    // What to do, in the operator's runbook (docs/runbook.md#in-app-<kind>).
    expect(email.text).toContain(
      "What to do:        https://github.com/imapanda/libredi/blob/main/docs/runbook.md#in-app-",
    );
  });

  it("links to the console under its path, with or without a trailing slash", () => {
    expect(messageLink("https://example.com/libredi", "m1")).toBe(
      "https://example.com/libredi/messages/m1",
    );
    expect(messageLink("https://example.com/libredi/", "m1")).toBe(
      "https://example.com/libredi/messages/m1",
    );
    expect(messageLink("https://example.com", "../x?y")).toBe(
      "https://example.com/messages/..%2Fx%3Fy",
    );
  });

  it("writes an email whose subject is one header line, whatever a partner sent", () => {
    fc.assert(
      fc.property(fc.array(messages, { maxLength: 20 }), (all) => {
        for (const incident of findIncidents(all, settings, NOW)) {
          const email = alertEmail(alertEvent(incident, settings), ["edi-team@example.com"]);
          // biome-ignore lint/suspicious/noControlCharactersInRegex: none may reach a header
          expect(email.subject).not.toMatch(/[\u0000-\u001f\u2028\u2029]/);
          expect(email.subject.length).toBeLessThanOrEqual(320);
          expect(email.text).toContain(`Open it in Libredi: ${settings.consoleUrl}/messages/`);
        }
      }),
    );
  });

  it("has a documented example of an endpoint incident that follows the schema", () => {
    const example = JSON.parse(
      readFileSync(
        new URL("../../../contracts/alerts/examples/endpoint-alert-event.json", import.meta.url),
        "utf8",
      ),
    );
    expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
  });

  it("follows the schema for an endpoint incident, whatever the connectors found", () => {
    fc.assert(
      fc.property(endpoints, (incident) => {
        const event = alertEvent(incident, settings);
        expect(validate(event), JSON.stringify(validate.errors)).toBe(true);
        expect("messageId" in event || "state" in event).toBe(false);
        const email = alertEmail(event, ["edi-team@example.com"]);
        // biome-ignore lint/suspicious/noControlCharactersInRegex: none may reach a header
        expect(email.subject).not.toMatch(/[\u0000-\u001f\u2028\u2029]/);
        expect(email.text).toContain(`Endpoint:    ${incident.endpoint.id}`);
        expect(email.text).not.toContain("Message:");
      }),
    );
  });

  it("refuses an event whose subject does not match its kind, or mixes both subjects", () => {
    const [incident] = findIncidents([message()], settings, NOW);
    const messageEvent = alertEvent(incident as NonNullable<typeof incident>, settings);
    const endpointEvent = JSON.parse(
      readFileSync(
        new URL("../../../contracts/alerts/examples/endpoint-alert-event.json", import.meta.url),
        "utf8",
      ),
    );
    const {
      messageId: _id,
      state: _state,
      ...noMessage
    } = messageEvent as unknown as Record<string, unknown>;
    expect(validate(noMessage)).toBe(false);
    expect(validate({ ...messageEvent, kind: "certificate-expired" })).toBe(false);
    expect(validate({ ...endpointEvent, kind: "failed" })).toBe(false);
    expect(validate({ ...endpointEvent, messageId: messageEvent.id })).toBe(false);
    expect(validate({ ...endpointEvent, state: "failed" })).toBe(false);
    expect(validate({ ...messageEvent, endpointId: "retail-ftps" })).toBe(false);
  });

  it("says what happened to the endpoint in one line, and links to it", () => {
    const at = (kind: EndpointIncidentKind) =>
      alertEvent(
        endpointIncident(kind, {
          id: "retail-ftps",
          environment: "production",
          since: NOW,
          notAfter: new Date("2026-01-22T00:00:00Z"),
          daysLeft: 7,
          hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
        }),
        settings,
      );
    expect(at("certificate-expiring").summary).toBe(
      "Production: the certificate of endpoint retail-ftps expires in 7 days, on 2026-01-22.",
    );
    expect(at("certificate-expired").summary).toBe(
      "Production: the certificate of endpoint retail-ftps expired on 2026-01-22.",
    );
    expect(at("certificate-untrusted").summary).toBe(
      "Production: the certificate of endpoint retail-ftps is not trusted.",
    );
    expect(at("host-key-changed").summary).toBe(
      "Production: the SFTP server of endpoint retail-ftps presented another host key.",
    );
    expect(at("host-key-changed").link).toBe("https://libredi.example.com/endpoints/retail-ftps");
    expect(endpointLink("https://example.com/", "a/b")).toBe("https://example.com/endpoints/a%2Fb");
  });
});
