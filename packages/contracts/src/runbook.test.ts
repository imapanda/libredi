import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * docs/runbook.md has an entry for every alert: each rule of infra/observability links its entry in
 * its `runbook_url` annotation, and each kind of in-app alert of @libredi/alerts has one, which its
 * email links (`#in-app-<kind>`). An entry says what the alert means and what to do; an entry for
 * an alert that no longer exists is refused, so that the runbook follows the rules.
 */

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");

const RUNBOOK = "https://github.com/imapanda/libredi/blob/main/docs/runbook.md";

/** The anchor that GitHub gives a heading. */
const anchor = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, "")
    .replace(/ /g, "-");

const doc = read("docs/runbook.md");
/** Each entry (### heading) and its text, up to the next heading. */
const entries = new Map<string, { heading: string; text: string }>();
/** Headings whose anchor another has: GitHub would give them `-1`, and a link the first. */
const repeated: string[] = [];
for (const section of doc.split(/^### /m).slice(1)) {
  const [heading = "", ...rest] = section.split("\n");
  if (entries.has(anchor(heading))) repeated.push(heading);
  entries.set(anchor(heading), { heading, text: rest.join("\n").split(/^## /m)[0] ?? "" });
}

type Rules = {
  groups: { rules: { alert?: string; annotations?: Record<string, string> }[] }[];
};
const rules = (parse(read("infra/observability/prometheus/alerts.yml")) as Rules).groups
  .flatMap((group) => group.rules)
  .filter((rule) => rule.alert !== undefined);

/** The kinds of in-app alerts, from the types of @libredi/alerts: its incidents, and its test. */
const incidents = read("packages/alerts/src/incidents.ts");
const test = /interface TestAlertEvent [^}]*readonly kind: "([a-z-]+)"/.exec(
  read("packages/alerts/src/event.ts"),
)?.[1];
const kinds = [
  ...["MessageIncidentKind", "EndpointIncidentKind"]
    .flatMap((type) => [
      ...(new RegExp(`export type ${type} =([^;]+);`)
        .exec(incidents)?.[1]
        ?.matchAll(/"([a-z-]+)"/g) ?? []),
    ])
    .map((match) => match[1] as string),
  ...(test === undefined ? [] : [test]),
];

describe("docs/runbook.md", () => {
  it("finds the rules, the kinds of in-app alerts and the entries", () => {
    expect(rules.length).toBeGreaterThan(20);
    expect(new Set(kinds)).toEqual(
      new Set([
        "failed",
        "stuck",
        "missing-acknowledgement",
        "acknowledgement-not-delivered",
        "certificate-expiring",
        "certificate-expired",
        "certificate-untrusted",
        "host-key-changed",
        "test",
      ]),
    );
    expect(entries.size).toBeGreaterThan(rules.length);
  });

  it.each(rules.map((rule) => [rule.alert as string, rule] as const))(
    "%s links its entry of the runbook",
    (alert, rule) => {
      expect(rule.annotations?.["runbook_url"]).toBe(`${RUNBOOK}#${alert.toLowerCase()}`);
      expect(entries.get(alert.toLowerCase())?.heading).toBe(alert);
    },
  );

  it.each(kinds)("has an entry for the in-app alert %s", (kind) => {
    // Its email links it: packages/alerts/src/runbook.test.ts.
    expect(entries.has(`in-app-${kind}`)).toBe(true);
  });

  it("has one entry of each name", () => {
    expect(repeated).toEqual([]);
  });

  it("says, in each entry, what the alert means and what to do", () => {
    for (const [name, { text }] of entries) {
      expect(text, name).toMatch(/\*\*Means\*\*/);
      expect(text, name).toMatch(/\*\*Do\*\*|\*\*Confirm\*\* and \*\*do\*\*/);
    }
  });

  it("has no entry for an alert that no longer exists", () => {
    const known = new Set([
      ...rules.map((rule) => (rule.alert as string).toLowerCase()),
      ...kinds.map((kind) => `in-app-${kind}`),
    ]);
    expect([...entries.keys()].filter((name) => !known.has(name))).toEqual([]);
  });
});
