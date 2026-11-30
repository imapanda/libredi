import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { en } from "./en.ts";
import { fr } from "./fr.ts";
import { format, I18nProvider, initialLanguage, LANGUAGES, useI18n } from "./i18n.tsx";

// Under jsdom, import.meta.url is not a file URL: vitest runs from the package directory.
const srcDir = join(process.cwd(), "src/");
const sources = readdirSync(srcDir, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$|test-|i18n[/\\](en|fr)\.ts$/.test(file))
  .map((file) => ({ file, text: readFileSync(`${srcDir}${file}`, "utf8") }));

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("translations", () => {
  it.each(Object.entries(LANGUAGES))("%s has exactly the keys of English", (_code, messages) => {
    expect(Object.keys(messages).sort()).toEqual(Object.keys(en).sort());
  });

  it.each(Object.entries(LANGUAGES))("%s has no empty message", (_code, messages) => {
    expect(Object.entries(messages).filter(([, text]) => text.trim() === "")).toEqual([]);
  });

  it("French messages use the placeholders of the English ones", () => {
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(placeholders(fr[key]), key).toEqual(placeholders(en[key]));
    }
  });

  it("French messages put a non-breaking space before : ; ? ! and inside « »", () => {
    const wrong = Object.entries(fr).filter(([, text]) =>
      / [:;?!]|« | »|«[^\u00A0]|[^\u00A0]»/.test(text),
    );
    expect(wrong).toEqual([]);
  });

  it("every key used with t() exists", () => {
    const used = sources.flatMap(({ text }) =>
      [...text.matchAll(/\bt\("([^"]+)"/g)].map((m) => m[1]),
    );
    expect(used.length).toBeGreaterThan(20);
    expect(used.filter((key) => key === undefined || !(key in en))).toEqual([]);
  });

  it("components contain no hard-coded user-facing text", () => {
    const offending = sources.flatMap(({ file, text }) => {
      if (!file.endsWith(".tsx")) return [];
      // Text between tags, and literal accessible names; {expressions} are allowed.
      // A heuristic: text after a tag's ">" (not an arrow "=>") with no code characters in it.
      const textNodes = [...text.matchAll(/(?<![=-])>([^<>{}=;()&|?:]*)</g)].map((m) =>
        m[1]?.trim(),
      );
      const labels = [...text.matchAll(/\b(?:aria-label|title|placeholder|alt)="([^"]+)"/g)].map(
        (m) => m[1],
      );
      return [...textNodes, ...labels]
        .filter((value) => /\p{L}/u.test(value ?? "") && !(value !== undefined && value in en))
        .map((value) => `${file}: ${value}`);
    });
    expect(offending).toEqual([]);
  });
});

describe("format", () => {
  it("fills placeholders and leaves unknown ones visible", () => {
    expect(format("Hello {name}, {missing}", { name: "Ana" })).toBe("Hello Ana, {missing}");
  });
});

describe("language choice", () => {
  function Switch() {
    const { t, setLanguage } = useI18n();
    return (
      <button type="button" onClick={() => setLanguage("fr")}>
        {t("nav.signOut")}
      </button>
    );
  }

  it("persists the chosen language", () => {
    const first = render(
      <I18nProvider language="en">
        <Switch />
      </I18nProvider>,
    );
    screen.getByRole("button", { name: "Sign out" }).click();
    first.unmount();
    expect(initialLanguage()).toBe("fr");
    render(
      <I18nProvider>
        <Switch />
      </I18nProvider>,
    );
    expect(screen.getByRole("button", { name: fr["nav.signOut"] })).toBeTruthy();
  });

  it("falls back to English for an unsupported browser language", () => {
    expect(["en", "fr"]).toContain(initialLanguage());
    localStorage.setItem("libredi.language", "de");
    expect(initialLanguage()).toBe(navigator.language.startsWith("fr") ? "fr" : "en");
  });
});
