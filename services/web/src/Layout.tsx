import { useQuery } from "@tanstack/react-query";
import { Link, Outlet } from "@tanstack/react-router";
import { useI18n } from "./i18n/i18n.tsx";
import { LanguageSelect } from "./LanguageSelect.tsx";
import { LicenceFooter } from "./LicenceFooter.tsx";
import { navigationFor } from "./navigation.ts";
import { useMe, useSession } from "./session.tsx";
import { THEMES, type Theme, useTheme } from "./theme.tsx";
import { mayDiscard } from "./unsaved.ts";

/** On every page in shadow mode: a message shown as delivered reached nobody (#806). */
function ShadowNotice() {
  const { t } = useI18n();
  const { api } = useSession();
  const environments = useQuery({
    queryKey: ["environments"],
    queryFn: () => api.listEnvironments(),
    // It changes with a restart of the services only.
    staleTime: 5 * 60 * 1000,
  });
  if (!environments.data?.items.some(({ shadow }) => shadow)) return null;
  return (
    <aside className="notice" aria-label={t("shadow.title")}>
      <strong>{t("shadow.title")}</strong> {t("shadow.text")}
    </aside>
  );
}

/** Header with the role-aware navigation and the settings, then the page and the licence footer. */
export function Layout() {
  const { t } = useI18n();
  const { signOut } = useSession();
  const me = useMe();
  const [theme, setTheme] = useTheme();

  return (
    <>
      <a className="skip-link" href="#content">
        {t("app.skipToContent")}
      </a>
      <header className="app-header">
        <span className="app-name">{t("app.name")}</span>
        <nav aria-label={t("nav.label")}>
          <ul>
            {navigationFor(me.role).map((item) => (
              <li key={item.to}>
                <Link
                  to={item.to}
                  activeOptions={{ exact: true }}
                  activeProps={{ "aria-current": "page" }}
                >
                  {t(item.label)}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="settings">
          <LanguageSelect />
          <label className="inline">
            {t("settings.theme")}
            <select value={theme} onChange={(event) => setTheme(event.target.value as Theme)}>
              {THEMES.map((name) => (
                <option key={name} value={name}>
                  {t(`settings.theme.${name}`)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={() => {
              if (mayDiscard()) signOut();
            }}
          >
            {t("nav.signOut")}
          </button>
        </div>
      </header>
      <ShadowNotice />
      <main id="content" tabIndex={-1}>
        <Outlet />
      </main>
      <LicenceFooter about />
    </>
  );
}
