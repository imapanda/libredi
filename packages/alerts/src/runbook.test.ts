import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RUNBOOK_URL, runbookUrl } from "./email.ts";
import type { AlertEvent } from "./event.ts";

/*
 * The email of each kind of in-app alert links its entry of docs/runbook.md ("What to do"): the
 * anchor that runbookUrl gives is one of a heading of the runbook, as GitHub makes them.
 */

/** Every kind: the type refuses a kind left out or one that does not exist. */
const KINDS = {
  failed: true,
  stuck: true,
  "missing-acknowledgement": true,
  "acknowledgement-not-delivered": true,
  "certificate-expiring": true,
  "certificate-expired": true,
  "certificate-untrusted": true,
  "host-key-changed": true,
  test: true,
} satisfies Record<AlertEvent["kind"], true>;

/** The anchor that GitHub gives a heading. */
const anchor = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, "")
    .replace(/ /g, "-");

const anchors = new Set(
  readFileSync(fileURLToPath(new URL("../../../docs/runbook.md", import.meta.url)), "utf8")
    .split("\n")
    .filter((line) => /^#{1,6} /.test(line))
    .map((line) => anchor(line.replace(/^#{1,6} /, ""))),
);

describe("the runbook link of the emails", () => {
  it.each(Object.keys(KINDS) as AlertEvent["kind"][])(
    "links an entry of the runbook for %s",
    (kind) => {
      const url = runbookUrl(kind);
      expect(url.startsWith(`${RUNBOOK_URL}#`)).toBe(true);
      expect(anchors).toContain(url.slice(RUNBOOK_URL.length + 1));
    },
  );
});
