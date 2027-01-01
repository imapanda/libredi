import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bulkFr } from "./messages.fr.ts";
import { BULK_MESSAGES, bulkEn } from "./messages.ts";

// The rules of src/i18n/i18n.test.tsx, for the texts of this feature.
const folder = join(process.cwd(), "src/features/bulk-replay/");
const sources = readdirSync(folder)
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$|messages(\.fr)?\.ts$/.test(file))
  .map((file) => readFileSync(`${folder}${file}`, "utf8"))
  // The list that offers it.
  .concat(readFileSync(join(process.cwd(), "src/routes/MessagesPage.tsx"), "utf8"));
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("the texts of the bulk replay", () => {
  it.each(Object.entries(BULK_MESSAGES))("%s has exactly the keys of English", (_, messages) => {
    expect(Object.keys(messages).sort()).toEqual(Object.keys(bulkEn).sort());
  });

  it("French uses the placeholders of English", () => {
    for (const key of Object.keys(bulkEn) as (keyof typeof bulkEn)[]) {
      expect(placeholders(bulkFr[key]), key).toEqual(placeholders(bulkEn[key]));
    }
  });

  it("French puts a non-breaking space before : ; ? ! and inside « »", () => {
    const wrong = Object.entries(bulkFr).filter(([, text]) =>
      / [:;?!]|« | »|«[^ ]|[^ ]»|[^ ][:;?!](\s|$)/.test(text),
    );
    expect(wrong).toEqual([]);
  });

  it("every key used exists, and every key is used", () => {
    const used = new Set(
      sources.flatMap((text) => [...text.matchAll(/\bbt\("([^"]+)"/g)].map((m) => m[1])),
    );
    const named = new Set(
      sources.flatMap((text) => [...text.matchAll(/"(bulk\.[\w.]+)"/g)].map((m) => m[1])),
    );
    expect([...used].filter((key) => key === undefined || !(key in bulkEn))).toEqual([]);
    expect(Object.keys(bulkEn).filter((key) => !named.has(key))).toEqual([]);
  });
});
