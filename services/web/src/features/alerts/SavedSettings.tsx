import type { Components } from "@libredi/contracts/api";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import type { EnvironmentKey } from "../../EnvironmentSelect.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { ProblemMessage, StaleNotice } from "../../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../../session.tsx";
import { AlertSettingsForm } from "./AlertSettingsForm.tsx";

type Settings = Components["schemas"]["AlertSettingsView"];

/**
 * The alert settings saved through the api for an environment (#548): the worker's sweeps use
 * them, instead of the environment's entry of its file, from the next minute. Without saved
 * settings, the page says that the file is what the worker uses. Everyone reads them; an
 * administrator changes them and sends a test alert.
 */
export function SavedSettings({ environment }: { environment: EnvironmentKey }) {
  const { t, language } = useI18n();
  const { api } = useSession();
  const me = useMe();
  // The api's rule: an administrator, of production for production.
  const canEdit =
    roleAllows(me.role, "admin") &&
    (environment !== "production" || me.environments.includes("production"));
  const id = useId();
  // The page gives this component a key per environment: a notice never outlives its environment.
  const [saved, setSaved] = useState(false);
  const notice = useRef<HTMLParagraphElement>(null);
  // Saving starts the form over, and the focused button with it: the focus goes to the notice.
  useEffect(() => {
    if (saved) notice.current?.focus();
  }, [saved]);
  const settings = useQuery({
    queryKey: ["alert-settings", environment],
    queryFn: () => api.getAlertSettings({ params: { environment } }),
  });
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });

  return (
    <section aria-labelledby={`${id}-saved`}>
      <h3 id={`${id}-saved`}>{t("alerts.saved.title")}</h3>
      <StaleNotice query={settings} />
      {settings.isPending ? (
        <p role="status">{t("alerts.saved.loading")}</p>
      ) : settings.data === undefined ? (
        <ProblemMessage error={settings.error} message="alerts.saved.error" />
      ) : settings.data.savedAt === null ? (
        <p>{t("alerts.saved.none")}</p>
      ) : (
        <Saved settings={settings.data} savedAt={dates.format(new Date(settings.data.savedAt))} />
      )}
      {canEdit && settings.data !== undefined && (
        // A new key when the environment or the saved settings change: the form starts over.
        <AlertSettingsForm
          // Kept across a save (what it holds is what was saved) and across a refetch (an edit in
          // progress is not thrown away); this section is keyed on its environment.
          environment={environment}
          settings={settings.data}
          onSaved={setSaved}
        />
      )}
      <div aria-live="polite">
        {saved && (
          <p ref={notice} tabIndex={-1}>
            {t("alerts.saved")}
          </p>
        )}
      </div>
    </section>
  );
}

function Saved({ settings, savedAt }: { settings: Settings; savedAt: string }) {
  const { t } = useI18n();
  const minutes = (value: number | null) =>
    value === null ? t("alerts.saved.never") : t("alerts.saved.minutes", { minutes: value });
  return (
    <>
      <p>{t("alerts.saved.at", { date: savedAt })}</p>
      <dl className="details">
        <dt>{t("alerts.saved.failed")}</dt>
        <dd>{settings.failed ? t("alerts.saved.yes") : t("alerts.saved.no")}</dd>
        <dt>{t("alerts.saved.stuck")}</dt>
        <dd>{minutes(settings.stuckAfterMinutes)}</dd>
        <dt>{t("alerts.saved.acknowledgement")}</dt>
        <dd>{minutes(settings.acknowledgementWithinMinutes)}</dd>
        <dt>{t("alerts.saved.channels")}</dt>
        {settings.channels.length === 0 ? (
          <dd>{t("alerts.saved.noChannel")}</dd>
        ) : (
          settings.channels.map((channel) => (
            <dd
              key={`${channel.type}-${channel.endpoint}-${"to" in channel ? channel.to.join() : channel.url}`}
            >
              {channel.type === "email"
                ? t("alerts.saved.email", { to: channel.to.join(", "), endpoint: channel.endpoint })
                : t("alerts.saved.webhook", { url: channel.url, endpoint: channel.endpoint })}
            </dd>
          ))
        )}
      </dl>
    </>
  );
}
