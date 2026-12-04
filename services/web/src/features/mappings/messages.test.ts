import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAPPINGS_MESSAGES, mappingsEn, mappingsFr } from "./messages.ts";

// The rules of src/i18n/i18n.test.tsx, for the texts of this feature.
const folder = join(process.cwd(), "src/features/mappings/");
const sources = readdirSync(folder)
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$|messages(\.fr)?\.ts$/.test(file))
  .map((file) => readFileSync(`${folder}${file}`, "utf8"));
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("the texts of the mapping editor", () => {
  it.each(Object.entries(MAPPINGS_MESSAGES))(
    "%s has exactly the keys of English",
    (_, messages) => {
      expect(Object.keys(messages).sort()).toEqual(Object.keys(mappingsEn).sort());
    },
  );

  it("French uses the placeholders of English", () => {
    for (const key of Object.keys(mappingsEn) as (keyof typeof mappingsEn)[]) {
      expect(placeholders(mappingsFr[key]), key).toEqual(placeholders(mappingsEn[key]));
    }
  });

  it("French puts a non-breaking space before : ; ? ! and inside « »", () => {
    const wrong = Object.entries(mappingsFr).filter(([, text]) =>
      / [:;?!]|« | »|«[^ ]|[^ ]»|[^ ][:;?!](\s|$)/.test(text),
    );
    expect(wrong).toEqual([]);
  });

  it("every key used exists, and every key is used", () => {
    const used = new Set(
      sources.flatMap((text) => [...text.matchAll(/\bmt\("([^"]+)"/g)].map((m) => m[1])),
    );
    const named = new Set(
      sources.flatMap((text) => [...text.matchAll(/"(mappings\.[\w.]+)"/g)].map((m) => m[1])),
    );
    expect([...used].filter((key) => key === undefined || !(key in mappingsEn))).toEqual([]);
    expect(Object.keys(mappingsEn).filter((key) => !named.has(key))).toEqual([]);
  });
});
