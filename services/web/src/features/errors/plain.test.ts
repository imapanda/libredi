import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ISSUE_CATALOGUE } from "@libredi/edifact";
import { describe, expect, it } from "vitest";
import { plainError, WORKER_CODES, WORKER_TITLES_FOR_TESTS } from "./plain.ts";

// Under jsdom, import.meta.url is not a file URL: vitest runs from the package directory.
const workerDir = join(process.cwd(), "../worker/src/");
/** The codes the worker writes itself on a failed message: `code: "..."` in its sources. */
const recorded = [
  ...new Set(
    readdirSync(workerDir, { recursive: true, encoding: "utf8" })
      // The worker's code, not its tests nor what they stand in for the connectors with.
      .filter((file) => file.endsWith(".ts") && !/(\.test|\/testing)\.ts$/.test(file))
      .flatMap((file) => [
        // `code: "X"` in an error, `code = "X"` of an error class, `fail("X", ...)` of a handler.
        ...readFileSync(join(workerDir, file), "utf8").matchAll(
          /\bcode(?:: | = )"([A-Z][A-Z0-9_]+)"|\bfail\(\s*"([A-Z][A-Z0-9_]+)"/g,
        ),
      ])
      .map((match) => (match[1] ?? match[2]) as string),
  ),
].sort();

describe("why a message failed, in a few words", () => {
  it("takes the title of the catalogue for a problem of the file, in each language", () => {
    expect(plainError({ code: "UNT_COUNT_MISMATCH", message: "…" }, "en")).toEqual({
      text: ISSUE_CATALOGUE.UNT_COUNT_MISMATCH.title,
      known: true,
    });
    expect(plainError({ code: "UNT_COUNT_MISMATCH", message: "…" }, "fr").known).toBe(true);
  });

  it("names a mapping failure, and the worker's own codes", () => {
    expect(plainError({ code: "TIMEOUT", message: "…" }, "en").text).toBe(
      "The mapping took too long on this message",
    );
    expect(plainError({ code: "PROCESSING_STOPPED", message: "…" }, "en").text).toMatch(
      /^Processing stopped/,
    );
  });

  it("falls back on the worker's sentence for a code it does not know", () => {
    expect(plainError({ code: "SOMETHING_NEW", message: "It broke." }, "fr")).toEqual({
      text: "It broke.",
      known: false,
    });
  });

  it("has plain words, in each language, for every code the worker records (#120)", () => {
    expect(recorded).toEqual(
      expect.arrayContaining(["PROCESSING_STOPPED", "SENDER_NOT_PARTNER", "EDIFACT_NOT_WRITTEN"]),
    );
    for (const language of ["en", "fr"] as const) {
      const unknown = recorded.filter((code) => !plainError({ code, message: "" }, language).known);
      expect(unknown, language).toEqual([]);
    }
  });

  it("has every worker code in both languages, French with its spaces before :", () => {
    expect(Object.keys(WORKER_TITLES_FOR_TESTS.fr).sort()).toEqual([...WORKER_CODES].sort());
    for (const text of Object.values(WORKER_TITLES_FOR_TESTS.fr)) {
      expect(text).not.toMatch(/ [:;?!]|[^ ][:;?!](\s|$)/);
    }
  });
});
