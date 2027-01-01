import { ISSUE_CATALOGUE } from "@libredi/edifact";
import { describe, expect, it } from "vitest";
import { plainError, WORKER_CODES, WORKER_TITLES_FOR_TESTS } from "./plain.ts";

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

  it("has every worker code in both languages, French with its spaces before :", () => {
    expect(Object.keys(WORKER_TITLES_FOR_TESTS.fr).sort()).toEqual([...WORKER_CODES].sort());
    for (const text of Object.values(WORKER_TITLES_FOR_TESTS.fr)) {
      expect(text).not.toMatch(/ [:;?!]|[^ ][:;?!](\s|$)/);
    }
  });
});
