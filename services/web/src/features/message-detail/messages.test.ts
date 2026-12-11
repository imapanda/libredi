import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detailFr } from "./messages.fr.ts";
import { DETAIL_MESSAGES, detailEn } from "./messages.ts";

// The rules of src/i18n/i18n.test.tsx, for the texts of this feature.
const folder = join(process.cwd(), "src/features/message-detail/");
const sources = readdirSync(folder)
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$|messages(\.fr)?\.ts$/.test(file))
  .map((file) => readFileSync(`${folder}${file}`, "utf8"))
  // The page that shows them.
  .concat(readFileSync(join(process.cwd(), "src/routes/MessagePage.tsx"), "utf8"));
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("the texts of the detail page of a message", () => {
  it.each(Object.entries(DETAIL_MESSAGES))("%s has exactly the keys of English", (_, messages) => {
    expect(Object.keys(messages).sort()).toEqual(Object.keys(detailEn).sort());
  });

  it("French uses the placeholders of English", () => {
    for (const key of Object.keys(detailEn) as (keyof typeof detailEn)[]) {
      expect(placeholders(detailFr[key]), key).toEqual(placeholders(detailEn[key]));
    }
  });

  it("French puts a non-breaking space before : ; ? ! and inside « »", () => {
    const wrong = Object.entries(detailFr).filter(([, text]) =>
      / [:;?!]|« | »|«[^ ]|[^ ]»|[^ ][:;?!](\s|$)/.test(text),
    );
    expect(wrong).toEqual([]);
  });

  it("every key used exists, and every key is used", () => {
    const used = new Set(
      sources.flatMap((text) => [...text.matchAll(/\bdt\("([^"]+)"/g)].map((m) => m[1])),
    );
    const named = new Set(
      sources.flatMap((text) => [...text.matchAll(/"(detail\.[\w.]+)"/g)].map((m) => m[1])),
    );
    expect([...used].filter((key) => key === undefined || !(key in detailEn))).toEqual([]);
    expect(Object.keys(detailEn).filter((key) => !named.has(key))).toEqual([]);
  });
});
