import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { alertEmail } from "./email.ts";
import { alertEvent, messageLink } from "./event.ts";
import { message, messages, NOW, settings } from "./fixtures.ts";
import { findIncidents } from "./incidents.ts";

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
});
