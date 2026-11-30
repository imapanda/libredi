import { useEffect, useState } from "react";
import { readSetting, writeSetting } from "./storage.ts";

export const THEMES = ["system", "light", "dark"] as const;
export type Theme = (typeof THEMES)[number];
const STORAGE_KEY = "libredi.theme";

function isTheme(value: unknown): value is Theme {
  return typeof value === "string" && (THEMES as readonly string[]).includes(value);
}

/** The colour theme, saved in the browser. "system" follows prefers-color-scheme (styles.css). */
export function useTheme(): [Theme, (theme: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = readSetting(STORAGE_KEY);
    return isTheme(saved) ? saved : "system";
  });
  useEffect(() => {
    if (theme === "system") delete document.documentElement.dataset["theme"];
    else document.documentElement.dataset["theme"] = theme;
    writeSetting(STORAGE_KEY, theme);
  }, [theme]);
  return [theme, setTheme];
}
