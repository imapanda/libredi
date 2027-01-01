import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LANGUAGES } from "./i18n.tsx";

/*
 * Every catalogue of a feature (src/features/<feature>/messages.ts), found on disk, so that a new
 * feature cannot ship a language short of a key: the rules of i18n.test.tsx, for each of them.
 */

// Under jsdom, import.meta.url is not a file URL: vitest runs from the package directory.
const featuresDir = join(process.cwd(), "src/features/");
const codes = Object.keys(LANGUAGES).sort();
type Catalogue = Readonly<Record<string, string>>;

const isCatalogues = (value: unknown): value is Readonly<Record<string, Catalogue>> =>
  typeof value === "object" &&
  value !== null &&
  JSON.stringify(Object.keys(value).sort()) === JSON.stringify(codes) &&
  Object.values(value).every(
    (catalogue) =>
      typeof catalogue === "object" &&
      catalogue !== null &&
      Object.values(catalogue).every((text) => typeof text === "string"),
  );

const features = readdirSync(featuresDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .filter((name) => readdirSync(join(featuresDir, name)).includes("messages.ts"));

const catalogues = await Promise.all(
  features.map(async (feature) => {
    const module = (await import(`../features/${feature}/messages.ts`)) as Record<string, unknown>;
    const found = Object.entries(module).filter(([, value]) => isCatalogues(value));
    return { feature, found: found as [string, Readonly<Record<string, Catalogue>>][] };
  }),
);

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("the catalogues of the features", () => {
  it("finds the features that have texts of their own", () => {
    expect(features.length).toBeGreaterThanOrEqual(4);
  });

  it.each(catalogues)("$feature gives its texts in every language", ({ found }) => {
    expect(found.map(([name]) => name)).toHaveLength(1);
  });

  const each = catalogues.flatMap(({ feature, found }) =>
    found.flatMap(([, byLanguage]) =>
      codes
        .filter((code) => code !== "en")
        .map((code) => ({
          feature,
          code,
          en: byLanguage["en"] as Catalogue,
          other: byLanguage[code] as Catalogue,
        })),
    ),
  );

  it.each(each)("$feature: $code has exactly the keys of English, none empty", ({ en, other }) => {
    expect(Object.keys(other).sort()).toEqual(Object.keys(en).sort());
    expect(Object.entries(other).filter(([, text]) => text.trim() === "")).toEqual([]);
    expect(Object.entries(en).filter(([, text]) => text.trim() === "")).toEqual([]);
  });

  it.each(each)("$feature: $code uses the placeholders of English", ({ en, other }) => {
    for (const key of Object.keys(en)) {
      expect(placeholders(other[key] ?? ""), key).toEqual(placeholders(en[key] ?? ""));
    }
  });

  it.each(each.filter(({ code }) => code === "fr"))(
    "$feature: French puts a non-breaking space before : ; ? ! and inside « »",
    ({ other }) => {
      const wrong = Object.entries(other).filter(([, text]) =>
        / [:;?!]|« | »|«[^ ]|[^ ]»|[^ \s/][:;?!](\s|$)/.test(text),
      );
      expect(wrong).toEqual([]);
    },
  );
});
