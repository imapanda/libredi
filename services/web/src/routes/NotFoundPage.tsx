import { Link } from "@tanstack/react-router";
import { useI18n } from "../i18n/i18n.tsx";

export function NotFoundPage() {
  const { t } = useI18n();
  return (
    <section aria-labelledby="not-found-title">
      <h1 id="not-found-title">{t("error.title")}</h1>
      <p>{t("error.notFound")}</p>
      <Link to="/">{t("error.back")}</Link>
    </section>
  );
}
