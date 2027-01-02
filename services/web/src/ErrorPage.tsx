import { Link } from "@tanstack/react-router";
import { useI18n } from "./i18n/i18n.tsx";
import { PageHeading } from "./PageHeading.tsx";

/** What a page that stopped on an error of its own shows: the rest of the console goes on. */
export function ErrorPage({ error }: { error: unknown }) {
  const { t } = useI18n();
  return (
    <section>
      <PageHeading title="error.title" />
      <p role="alert">{t("error.page")}</p>
      <p>
        <button type="button" onClick={() => globalThis.location.reload()}>
          {t("error.reload")}
        </button>{" "}
        <Link to="/">{t("error.back")}</Link>
      </p>
      {/* For the person who will report it: the browser's own words, in English. */}
      <p className="hint" lang="en">
        <code>{error instanceof Error ? error.message : String(error)}</code>
      </p>
    </section>
  );
}
