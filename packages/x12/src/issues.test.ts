import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { exampleMessage, ISSUE_CATALOGUE, ISSUE_CODES, isIssueCode, shown } from "./issues.ts";
import { catalogueDocument } from "./testing/catalogue-doc.ts";

const page = fileURLToPath(new URL("../../../docs/x12-validation-errors.md", import.meta.url));

it("says for every code what it means and what to do, in whole sentences", () => {
  for (const code of ISSUE_CODES) {
    const info = ISSUE_CATALOGUE[code];
    expect(code).toMatch(/^[A-Z]+(_[A-Z]+)+$/);
    expect(info.title).toMatch(/^[A-Z].*[^.]$/);
    for (const text of [info.meaning, info.hint, exampleMessage(code)]) {
      expect(text, code).toMatch(/^[A-Z].*\.$/);
      expect(text, code).not.toMatch(/[{}]|something else/);
    }
  }
});

it("knows its codes, and nothing that objects have of their own", () => {
  expect(ISSUE_CODES.every(isIssueCode)).toBe(true);
  for (const other of ["", "UNT_COUNT_MISMATCH", "toString", "__proto__"]) {
    expect(isIssueCode(other)).toBe(false);
  }
});

it("shows text of a file without its control characters, and not all of it", () => {
  expect(shown("A\nB\x1b[0m\u0085")).toBe("A?B?[0m?");
  // Right-to-left override, line separator, zero-width space, soft hyphen.
  expect(shown("A\u202eB\u2028C\u200bD\u00adE")).toBe("A?B?C?D?E");
  expect(shown("É漢😀 x")).toBe("É漢😀 x");
  expect(shown("A".repeat(33))).toBe(`${"A".repeat(32)}...`);
  expect(shown("A".repeat(32))).toBe("A".repeat(32));
});

it("is the page docs/x12-validation-errors.md", () => {
  const document = catalogueDocument();
  if (process.env["LIBREDI_UPDATE_DOCS"] === "1") {
    writeFileSync(page, document);
  }
  expect(readFileSync(page, "utf8")).toBe(document);
});
