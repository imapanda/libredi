import type { Components } from "@libredi/contracts/api";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  type EnvironmentKey,
  EnvironmentSelect,
  useStartEnvironment,
} from "../EnvironmentSelect.tsx";
import { FirstRunGuide } from "../features/first-run/FirstRunGuide.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { useMe, useSession } from "../session.tsx";

export function DashboardPage() {
  const { t, language } = useI18n();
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
              : t("dashboard.notReady", {
                  checks: new Intl.ListFormat(language, { type: "conjunction" }).format(
                    failed.map((name) =>
                      name === "database" ? t("dashboard.check.database") : name,
                    ),
                  ),
                })}
      </p>
      <Counts />
    </section>
  );
}

type State = Components["schemas"]["Message"]["state"];

/** The states in the order of the lifecycle, the ones that ended last. */
const STATES: readonly State[] = [
  "received",
  "parsed",
  "validated",
  "mapped",
  "delivered",
  "acknowledged",
  "failed",
  "duplicate",
];

/**
 * The messages of the last 7 days, per partner and state (#120): where things are stuck or fail.
 * Only the states that have messages are columns, so that the table stays narrow.
 */
function Counts() {
  const { t, language } = useI18n();
  const { api } = useSession();
  const [environment, setEnvironment] = useState<EnvironmentKey>(useStartEnvironment("test"));
  const counts = useQuery({
    queryKey: ["message-counts", environment],
    queryFn: () => api.getMessageCounts({ query: { environment } }),
    refetchInterval: 60_000,
  });
  const partners = useQuery({
    queryKey: ["partners", environment],
    queryFn: () => api.listPartners({ params: { environment } }),
  });
  const numbers = new Intl.NumberFormat(language);
  const rows = counts.data?.rows ?? [];
  const states = STATES.filter((state) => rows.some((row) => row.state === state));
  const byPartner = new Map<string | null, Map<State, number>>();
  for (const row of rows) {
    const line = byPartner.get(row.partnerId) ?? new Map<State, number>();
    line.set(row.state, row.count);
    byPartner.set(row.partnerId, line);
  }
  const nameOf = (partnerId: string | null) =>
    partnerId === null
      ? t("dashboard.counts.noPartner")
      : (partners.data?.items.find((partner) => partner.id === partnerId)?.name ?? partnerId);
  const lines = [...byPartner.entries()].sort(([a], [b]) =>
    a === null ? 1 : b === null ? -1 : nameOf(a).localeCompare(nameOf(b), language),
  );
  const total = (line: Map<State, number>) => [...line.values()].reduce((a, b) => a + b, 0);

  return (
    <>
      <h2>{t("dashboard.counts.title")}</h2>
      <EnvironmentSelect value={environment} onChange={setEnvironment} />
      {counts.isPending ? (
        <p role="status">{t("dashboard.loading")}</p>
      ) : counts.isError ? (
        <p role="alert">{t("dashboard.counts.error")}</p>
      ) : rows.length === 0 ? (
        <p role="status">{t("dashboard.counts.none")}</p>
      ) : (
        <div className="table-scroll">
          <table className="counts">
            <caption>{t("dashboard.counts.caption")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("messages.column.partner")}</th>
                {states.map((state) => (
                  <th key={state} scope="col">
                    {t(`state.${state}`)}
                  </th>
                ))}
                <th scope="col">{t("dashboard.counts.total")}</th>
              </tr>
            </thead>
            <tbody>
              {lines.map(([partnerId, line]) => (
                <tr key={partnerId ?? ""}>
                  <th scope="row">{nameOf(partnerId)}</th>
                  {states.map((state) => {
                    const count = line.get(state) ?? 0;
                    return (
                      <td
                        key={state}
                        className={state === "failed" && count > 0 ? "count failed" : "count"}
                      >
                        {numbers.format(count)}
                      </td>
                    );
                  })}
                  <td className="count">{numbers.format(total(line))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
