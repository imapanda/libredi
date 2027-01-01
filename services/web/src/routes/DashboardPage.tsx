import type { Components } from "@libredi/contracts/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useId, useState } from "react";
import {
  type EnvironmentKey,
  EnvironmentSelect,
  useAllowedEnvironments,
  useStartEnvironment,
} from "../EnvironmentSelect.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { localDay } from "../local-midnight.ts";
import { PageHeading } from "../PageHeading.tsx";
import { StaleNotice } from "../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../session.tsx";

// For administrators: it brings the example flows and the reader of their YAML.
const FirstRunGuide = lazy(() =>
  import("../features/first-run/FirstRunGuide.tsx").then(({ FirstRunGuide }) => ({
    default: FirstRunGuide,
  })),
);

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
      {roleAllows(me.role, "admin") && (
        <Suspense fallback={null}>
          <FirstRunGuide />
        </Suspense>
      )}
      <Waiting />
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
 * Whether messages wait for a person, in each environment of the token, production first: the
 * first thing to know when one signs in at night. The list is on the Alerts page.
 */
function Waiting() {
  const { t } = useI18n();
  const id = useId();
  const environments = useAllowedEnvironments();
  return (
    <section aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{t("alerts.waiting.title")}</h2>
      <ul className="plain">
        {[...environments].reverse().map((environment) => (
          <WaitingIn key={environment} environment={environment} />
        ))}
      </ul>
    </section>
  );
}

function WaitingIn({ environment }: { environment: EnvironmentKey }) {
  const { t } = useI18n();
  const { api } = useSession();
  // The query of the Alerts page, which opens with what is known here. It reads the messages of
  // nine days: every five minutes here, where a console stays open all day, and not at each visit.
  const incidents = useQuery({
    queryKey: ["alert-incidents", environment],
    queryFn: () => api.listAlertIncidents({ params: { environment } }),
    refetchInterval: 5 * 60_000,
    staleTime: 60_000,
  });
  const name = t(`environment.${environment}`);
  if (incidents.isPending) {
    return (
      <li>
        <span role="status">{t("dashboard.waiting.loading", { environment: name })}</span>
      </li>
    );
  }
  if (incidents.isError) {
    return (
      <li>
        {t("dashboard.waiting.error", { environment: name })}{" "}
        <Link to="/alerts" search={{ environment }}>
          {t("dashboard.waiting.see", { environment: name })}
        </Link>
      </li>
    );
  }
  const { items, truncated } = incidents.data;
  const open = items.filter((item) => item.acknowledged === null).length;
  if (items.length === 0) return <li>{t("dashboard.waiting.none", { environment: name })}</li>;
  return (
    <li>
      <strong className={open > 0 ? "count failed" : undefined}>
        {t(truncated ? "dashboard.waiting.atLeast" : "dashboard.waiting.count", {
          environment: name,
          open,
          acknowledged: items.length - open,
        })}
      </strong>{" "}
      <Link to="/alerts" search={{ environment }}>
        {t("dashboard.waiting.see", { environment: name })}
      </Link>
    </li>
  );
}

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
  // The day the counts start, in the time zone of the browser as the filter of the list takes it.
  const since = localDay(counts.data?.since);
  const from = since === undefined ? {} : { from: since };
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
      <StaleNotice query={counts} />
      {counts.isPending ? (
        <p role="status">{t("dashboard.loading")}</p>
      ) : counts.data === undefined ? (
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
                    const number = numbers.format(count);
                    return (
                      <td
                        key={state}
                        className={state === "failed" && count > 0 ? "count failed" : "count"}
                      >
                        {/* The messages without a partner cannot be listed apart. */}
                        {count === 0 || partnerId === null ? (
                          number
                        ) : (
                          <Link
                            to="/messages"
                            search={{ environment, partner: partnerId, state, ...from }}
                            aria-label={t("dashboard.counts.show", {
                              count,
                              state: t(`state.${state}`),
                              partner: nameOf(partnerId),
                            })}
                          >
                            {number}
                          </Link>
                        )}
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
