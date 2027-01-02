import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useId } from "react";
import {
  EnvironmentSelect,
  rememberEnvironment,
  useAllowedEnvironments,
  useStartEnvironment,
} from "../EnvironmentSelect.tsx";
import { SavedSettings } from "../features/alerts/SavedSettings.tsx";
import { WaitingIncidents } from "../features/alerts/WaitingIncidents.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";

/** The guide to the worker's alert file, on the repository: the console has no copy of the docs. */
export const ALERTS_GUIDE =
  "https://github.com/imapanda/libredi/blob/main/docs/operations.md#alerts";

/**
 * What waits for a person in an environment, and where the alerts are set: the settings saved
 * through the api, which the worker's sweeps read and administrators change here, or else the
 * worker's file, `alerts/alerts.json` of the configuration folder, which the console neither
 * reads nor writes (#548).
 */
export function AlertsPage() {
  const { t } = useI18n();
  const id = useId();
  const start = useStartEnvironment("production");
  const allowed = useAllowedEnvironments();
  const asked = useSearch({ from: "/alerts" }).environment;
  const environment = allowed.find((key) => key === asked) ?? start;
  const navigate = useNavigate();
  // The environment of a link is the one of the next pages too.
  useEffect(() => {
    if (asked !== undefined) rememberEnvironment(environment);
  }, [asked, environment]);

  return (
    <section>
      <PageHeading title="alerts.title" />
      <EnvironmentSelect
        value={environment}
        onChange={(value) => void navigate({ to: "/alerts", search: { environment: value } })}
      />
      <WaitingIncidents environment={environment} />
      <section aria-labelledby={`${id}-where`}>
        <h2 id={`${id}-where`}>{t("alerts.where.title")}</h2>
        <p>{t("alerts.where.file")}</p>
        <ul>
          <li>{t("alerts.where.kinds")}</li>
          <li>{t("alerts.where.channels")}</li>
          <li>{t("alerts.where.apply")}</li>
        </ul>
        <p className="hint">{t("alerts.where.notHere")}</p>
        <SavedSettings key={environment} environment={environment} />
        <p>
          {/* A new tab: a token kept only in memory would be lost by leaving the console. */}
          <a href={ALERTS_GUIDE} rel="noreferrer noopener" target="_blank">
            {t("alerts.where.guide")}
          </a>
        </p>
      </section>
    </section>
  );
}
