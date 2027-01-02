import type { Components } from "@libredi/contracts/api";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage, StaleNotice } from "../ProblemMessage.tsx";
import { useSession } from "../session.tsx";

type Counters = Components["schemas"]["UsageReport"]["totals"];

const DAY_MS = 24 * 60 * 60 * 1000;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Bytes and milliseconds for 1,000 messages received: what ADR 10 §7 compares. */
export function perThousand(totals: Counters): { bytes: number; ms: number } | undefined {
  if (totals.received === 0) return undefined;
  return {
    bytes: (totals.archivedBytes / totals.received) * 1000,
    ms: (totals.translationMs / totals.received) * 1000,
  };
}

/** Usage counters per day, environment and direction (#177), for administrators. */
export function UsagePage() {
  const { t, language } = useI18n();
  const { api } = useSession();
  const id = useId();
  const [period, setPeriod] = useState(() => ({
    from: day(Date.now() - 29 * DAY_MS),
    to: day(Date.now()),
  }));
  const [draft, setDraft] = useState(period);
  const usage = useQuery({
    queryKey: ["usage", period],
    queryFn: () => api.getUsage({ query: period }),
  });
  const count = new Intl.NumberFormat(language);
  const bytes = new Intl.NumberFormat(language, {
    style: "unit",
    unit: "megabyte",
    unitDisplay: "short",
    maximumFractionDigits: 2,
  });
  const seconds = new Intl.NumberFormat(language, {
    style: "unit",
    unit: "second",
    unitDisplay: "short",
    maximumFractionDigits: 1,
  });
  const mb = (value: number) => bytes.format(value / 1_000_000);
  const s = (ms: number) => seconds.format(ms / 1000);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setPeriod(draft);
  };
  const cells = (row: Counters) => (
    <>
      <td>{count.format(row.received)}</td>
      <td>{count.format(row.duplicates)}</td>
      <td>{count.format(row.delivered)}</td>
      <td>{count.format(row.failed)}</td>
      <td>{mb(row.archivedBytes)}</td>
      <td>{s(row.translationMs)}</td>
    </>
  );
  // The days are counted in UTC: written in it too, or they would show as the day before.
  const days = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeZone: "UTC" });
  const unit = usage.data === undefined ? undefined : perThousand(usage.data.totals);

  return (
    <section>
      <PageHeading title="usage.title" />
      <p className="hint">{t("usage.hint")}</p>
      <form onSubmit={submit} aria-labelledby={`${id}-period`} className="filters">
        <h2 id={`${id}-period`}>{t("usage.period")}</h2>
        <div className="field">
          <label htmlFor={`${id}-from`}>{t("usage.from")}</label>
          <input
            id={`${id}-from`}
            type="date"
            required
            value={draft.from}
            onChange={(event) => setDraft((current) => ({ ...current, from: event.target.value }))}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-to`}>{t("usage.to")}</label>
          <input
            id={`${id}-to`}
            type="date"
            required
            value={draft.to}
            onChange={(event) => setDraft((current) => ({ ...current, to: event.target.value }))}
          />
        </div>
        <button type="submit">{t("usage.show")}</button>
      </form>
      <StaleNotice query={usage} />
      {usage.isPending ? (
        <p role="status">{t("usage.loading")}</p>
      ) : usage.data === undefined ? (
        <ProblemMessage error={usage.error} message="usage.error" />
      ) : usage.data.rows.length === 0 ? (
        <p role="status">{t("usage.empty")}</p>
      ) : (
        <>
          <p role="status">
            {unit === undefined
              ? t("usage.noReceived")
              : t("usage.perThousand", { bytes: mb(unit.bytes), time: s(unit.ms) })}
          </p>
          <table>
            <caption className="visually-hidden">{t("usage.title")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("usage.column.day")}</th>
                <th scope="col">{t("usage.column.environment")}</th>
                <th scope="col">{t("usage.column.direction")}</th>
                <th scope="col">{t("usage.column.received")}</th>
                <th scope="col">{t("usage.column.duplicates")}</th>
                <th scope="col">{t("usage.column.delivered")}</th>
                <th scope="col">{t("usage.column.failed")}</th>
                <th scope="col">{t("usage.column.archived")}</th>
                <th scope="col">{t("usage.column.translation")}</th>
              </tr>
            </thead>
            <tbody>
              {usage.data.rows.map((row) => (
                <tr key={`${row.day}-${row.environment}-${row.direction}`}>
                  <th scope="row">{days.format(new Date(`${row.day}T00:00:00Z`))}</th>
                  <td>
                    {row.environment === "test" || row.environment === "production"
                      ? t(`environment.${row.environment}`)
                      : row.environment}
                  </td>
                  <td>{t(`usage.direction.${row.direction}`)}</td>
                  {cells(row)}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colSpan={3}>
                  {t("usage.total")}
                </th>
                {cells(usage.data.totals)}
              </tr>
            </tfoot>
          </table>
          <p className="hint">{t("usage.notYet")}</p>
        </>
      )}
    </section>
  );
}
