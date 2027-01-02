import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import { readSetting, writeSetting } from "../storage.ts";
import { en, type MessageKey, type Messages } from "./en.ts";
import { fr } from "./fr.ts";

export const LANGUAGES = { en, fr } as const satisfies Record<string, Messages>;
export type Language = keyof typeof LANGUAGES;
export const LANGUAGE_NAMES: Record<Language, string> = { en: "English", fr: "Français" };

const STORAGE_KEY = "libredi.language";

function isLanguage(value: unknown): value is Language {
  return typeof value === "string" && Object.hasOwn(LANGUAGES, value);
}

/** The saved language, else the browser's if supported, else English. */
export function initialLanguage(): Language {
  const saved = readSetting(STORAGE_KEY);
  if (isLanguage(saved)) return saved;
  const browser = globalThis.navigator?.language?.slice(0, 2);
  return isLanguage(browser) ? browser : "en";
}

/** What a text takes: a number is written as the language writes it; an id or a version is a string. */
export type Values = Readonly<Record<string, string | number>>;

/** Replaces {name} placeholders. Unknown placeholders stay visible, to be noticed. */
export function format(template: string, values: Values = {}, language: Language = "en"): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = values[name];
    return typeof value === "number"
      ? new Intl.NumberFormat(language).format(value)
      : (value ?? match);
  });
}

export type Translate = (key: MessageKey, values?: Values) => string;

interface I18n {
  readonly language: Language;
  readonly setLanguage: (language: Language) => void;
  readonly t: Translate;
}

const I18nContext = createContext<I18n | undefined>(undefined);

export function I18nProvider({
  children,
  language: forced,
}: {
  children: ReactNode;
  language?: Language;
}) {
  const [language, setState] = useState<Language>(() => forced ?? initialLanguage());
  const setLanguage = useCallback((next: Language) => {
    setState(next);
    writeSetting(STORAGE_KEY, next);
    document.documentElement.lang = next;
  }, []);
  const value = useMemo<I18n>(() => {
    document.documentElement.lang = language;
    const messages = LANGUAGES[language];
    return { language, setLanguage, t: (key, values) => format(messages[key], values, language) };
  }, [language, setLanguage]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18n {
  const context = useContext(I18nContext);
  if (context === undefined) throw new Error("useI18n must be used inside <I18nProvider>");
  return context;
}
