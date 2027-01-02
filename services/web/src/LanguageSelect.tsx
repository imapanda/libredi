import { LANGUAGE_NAMES, LANGUAGES, type Language, useI18n } from "./i18n/i18n.tsx";

export function LanguageSelect() {
  const { t, language, setLanguage } = useI18n();
  return (
    <label className="inline">
      {t("settings.language")}
      <select value={language} onChange={(event) => setLanguage(event.target.value as Language)}>
        {(Object.keys(LANGUAGES) as Language[]).map((code) => (
          <option key={code} value={code} lang={code}>
            {LANGUAGE_NAMES[code]}
          </option>
        ))}
      </select>
    </label>
  );
}
