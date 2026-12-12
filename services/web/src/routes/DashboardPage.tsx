import { useQuery } from "@tanstack/react-query";
import { FirstRunGuide } from "../features/first-run/FirstRunGuide.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { useMe, useSession } from "../session.tsx";

export function DashboardPage() {
  const { t } = useI18n();
  const { api } = useSession();
  const me = useMe();
  const readiness = useQuery({
    queryKey: ["readiness"],
    queryFn: () => api.getReadiness(),
    refetchInterval: 30_000,
  });

  const failed = Object.entries(readiness.data?.checks ?? {})
    .filter(([, result]) => result === "failed")
    .map(([name]) => name);

  return (
    <section>
      <PageHeading title="dashboard.title" />
      <p>{t("dashboard.signedInAs", { name: me.name, role: t(`role.${me.role}`) })}</p>
      <FirstRunGuide />
      <h2>{t("dashboard.service")}</h2>
      <p role="status">
        {readiness.isPending
          ? t("dashboard.loading")
          : readiness.isError
            ? t("dashboard.error")
            : readiness.data.status === "ready"
              ? t("dashboard.ready")
              : t("dashboard.notReady", { checks: failed.join(", ") })}
      </p>
    </section>
  );
}
