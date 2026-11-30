import { Link } from "@tanstack/react-router";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";

export function NotFoundPage() {
  const { t } = useI18n();
  return (
    <section>
      <PageHeading title="error.title" />
      <p>{t("error.notFound")}</p>
      <Link to="/">{t("error.back")}</Link>
    </section>
  );
}
