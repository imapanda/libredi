import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ISSUE_CATALOGUE, ISSUE_CODES } from "@libredi/edifact";
import { describe, expect, it } from "vitest";
import { MAPPING_GUIDE_FR, VALIDATION_GUIDE_FR } from "./catalogue.fr.ts";
import { explainIssue, MAPPING_ERROR_CODES, MAPPING_GUIDE_EN } from "./catalogue.ts";

const translator = readFileSync(
  join(process.cwd(), "../../contracts/openapi/translator.yaml"),
  "utf8",
);
const docs = readFileSync(join(process.cwd(), "../../docs/validation-errors.md"), "utf8");

// The UNA string of the hint is the string itself, quoted as it is written in a file.
const french = [...Object.values(VALIDATION_GUIDE_FR), ...Object.values(MAPPING_GUIDE_FR)].flatMap(
  ({ title, hint }) => [title, hint.replace("UNA:+.? '", "")],
);

describe("the catalogue of the error panel", () => {
  it("has French for every code of the validator, and nothing else", () => {
    expect(Object.keys(VALIDATION_GUIDE_FR).sort()).toEqual([...ISSUE_CODES].sort());
  });

  it("says in English what docs/validation-errors.md says", () => {
    for (const code of ISSUE_CODES) {
      expect(explainIssue(code, "en")).toEqual({
        title: ISSUE_CATALOGUE[code].title,
        hint: ISSUE_CATALOGUE[code].hint,
      });
      expect(docs, code).toContain(code);
    }
  });

  it("knows the mapping codes the translator returns", () => {
    const listed = /MappingErrorCode:[\s\S]*?enum:\n((?:\s+- \w+\n)+)/.exec(translator)?.[1];
    expect(listed?.match(/\w+/g)).toEqual([...MAPPING_ERROR_CODES]);
    expect(Object.keys(MAPPING_GUIDE_EN)).toEqual([...MAPPING_ERROR_CODES]);
    expect(Object.keys(MAPPING_GUIDE_FR)).toEqual([...MAPPING_ERROR_CODES]);
  });

  it("puts a non-breaking space before : ; ? ! and inside « » in French", () => {
    expect(
      french.filter((text) => / [:;?!]|« | »|«[^ ]|[^ ]»|[^ ][:;?!](\s|$)/.test(text)),
    ).toEqual([]);
  });

  it("ends every text with a full stop, except the titles", () => {
    for (const guide of [
      ...Object.values(MAPPING_GUIDE_EN),
      ...Object.values(MAPPING_GUIDE_FR),
      ...Object.values(VALIDATION_GUIDE_FR),
    ]) {
      expect(guide.hint, guide.title).toMatch(/[.)]$/);
      expect(guide.title).not.toMatch(/\.$/);
    }
  });
});
