import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import {
  type EnvironmentKey,
  EnvironmentSelect,
  useStartEnvironment,
} from "../EnvironmentSelect.tsx";
import { WaitingIncidents } from "../features/alerts/WaitingIncidents.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../session.tsx";

type Settings = Components["schemas"]["AlertSettingsView"];
type Update = Components["schemas"]["AlertSettingsUpdate"];

/** A channel as the form edits it: addresses as typed, and a secret left empty to keep it. */
type ChannelDraft =
  | { readonly type: "email"; readonly to: string }
  | {
      readonly type: "webhook";
      readonly url: string;
      readonly secret: string;
      readonly secretSet: boolean;
    };

/** The addresses of an email channel, typed one per line or separated by commas. */
export function splitAddresses(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((address) => address.trim())
    .filter((address) => address !== "");
}

/** Minutes as typed: empty for never. */
function minutes(text: string): number | null {
  return text.trim() === "" ? null : Number(text);
}

export function toUpdate(form: {
  failed: boolean;
  stuck: string;
  acknowledgement: string;
  consoleUrl: string;
  channels: readonly ChannelDraft[];
}): Update {
  return {
    failed: form.failed,
    stuckAfterMinutes: minutes(form.stuck),
    acknowledgementWithinMinutes: minutes(form.acknowledgement),
    consoleUrl: form.consoleUrl.trim(),
    // The contract caps channels at 10, which the generated type spells as tuples; the form does too.
    channels: form.channels.map((channel) =>
      channel.type === "email"
        ? { type: "email", to: splitAddresses(channel.to) }
        : {
            type: "webhook",
            url: channel.url.trim(),
            // Left empty, the api keeps the saved secret of this URL.
            ...(channel.secret === "" ? {} : { secret: channel.secret }),
          },
    ) as Update["channels"],
  };
}

export function AlertsPage() {
  const { t } = useI18n();
  const { api } = useSession();
  const start = useStartEnvironment("production");
  const [environment, setEnvironment] = useState<EnvironmentKey>(start);
  // Saving starts the form over, so the notice lives here.
  const [saved, setSaved] = useState(false);
  const settings = useQuery({
    queryKey: ["alert-settings", environment],
    queryFn: () => api.getAlertSettings({ params: { environment } }),
  });

  return (
    <section>
      <PageHeading title="alerts.title" />
      <EnvironmentSelect
        value={environment}
        onChange={(value) => {
          setSaved(false);
          setEnvironment(value);
        }}
      />
      <WaitingIncidents environment={environment} />
      <p className="hint">{t("alerts.hint")}</p>
      {settings.isPending ? (
        <p role="status">{t("alerts.loading")}</p>
      ) : settings.isError ? (
        <ProblemMessage error={settings.error} message="alerts.error" />
      ) : (
        // A new key when the environment or the saved settings change: the form starts over.
        <AlertForm
          key={`${environment}-${settings.dataUpdatedAt}`}
          environment={environment}
          settings={settings.data}
          onSaved={setSaved}
        />
      )}
      <div aria-live="polite">{saved && <p role="status">{t("alerts.saved")}</p>}</div>
    </section>
  );
}

function AlertForm({
  environment,
  settings,
  onSaved,
}: {
  environment: EnvironmentKey;
  settings: Settings;
  onSaved: (saved: boolean) => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const admin = roleAllows(useMe().role, "admin");
  const queryClient = useQueryClient();
  const id = useId();
  const [failed, setFailed] = useState(settings.failed);
  const [stuck, setStuck] = useState(String(settings.stuckAfterMinutes ?? ""));
  const [acknowledgement, setAcknowledgement] = useState(
    String(settings.acknowledgementWithinMinutes ?? ""),
  );
  const [consoleUrl, setConsoleUrl] = useState(settings.consoleUrl);
  const [channels, setChannels] = useState<ChannelDraft[]>(
    settings.channels.map((channel) =>
      channel.type === "email"
        ? { type: "email", to: channel.to.join("\n") }
        : { type: "webhook", url: channel.url, secret: "", secretSet: channel.secretSet },
    ),
  );

  const save = useMutation({
    mutationFn: () =>
      api.saveAlertSettings({
        params: { environment },
        body: toUpdate({ failed, stuck, acknowledgement, consoleUrl, channels }),
      }),
    onSuccess: (data) => {
      // The form starts over from what was saved: its key changes with the data.
      queryClient.setQueryData(["alert-settings", environment], data);
      onSaved(true);
    },
  });
  const test = useMutation({
    mutationFn: () => api.sendTestAlert({ params: { environment } }),
  });

  const change = (index: number, value: Partial<ChannelDraft>) => {
    onSaved(false);
    setChannels((current) =>
      current.map((channel, i) =>
        i === index ? ({ ...channel, ...value } as ChannelDraft) : channel,
      ),
    );
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSaved(false);
    save.mutate();
  };

  return (
    <form onSubmit={submit} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{t(`alerts.settingsOf.${environment}`)}</h2>
      <fieldset disabled={!admin}>
        <legend>{t("alerts.when")}</legend>
        <label>
          <input
            type="checkbox"
            checked={failed}
            onChange={(event) => setFailed(event.target.checked)}
          />{" "}
          {t("alerts.failed")}
        </label>
        <label htmlFor={`${id}-stuck`}>{t("alerts.stuck")}</label>
        <input
          id={`${id}-stuck`}
          type="number"
          min={1}
          max={10080}
          step={1}
          inputMode="numeric"
          aria-describedby={`${id}-never`}
          value={stuck}
          onChange={(event) => setStuck(event.target.value)}
        />
        <label htmlFor={`${id}-ack`}>{t("alerts.acknowledgement")}</label>
        <input
          id={`${id}-ack`}
          type="number"
          min={1}
          max={10080}
          step={1}
          inputMode="numeric"
          aria-describedby={`${id}-never`}
          value={acknowledgement}
          onChange={(event) => setAcknowledgement(event.target.value)}
        />
        <p className="hint" id={`${id}-never`}>
          {t("alerts.neverHint")}
        </p>
        <label htmlFor={`${id}-console`}>{t("alerts.consoleUrl")}</label>
        <input
          id={`${id}-console`}
          type="url"
          required
          maxLength={2000}
          value={consoleUrl}
          onChange={(event) => setConsoleUrl(event.target.value)}
        />
      </fieldset>

      <fieldset disabled={!admin}>
        <legend>{t("alerts.channels")}</legend>
        {channels.length === 0 && <p>{t("alerts.noChannel")}</p>}
        {channels.map((channel, index) => (
          <fieldset key={index}>
            <legend>
              {t(channel.type === "email" ? "alerts.email" : "alerts.webhook", {
                number: String(index + 1),
              })}
            </legend>
            {channel.type === "email" ? (
              <label>
                {t("alerts.addresses")}
                <textarea
                  required
                  rows={2}
                  value={channel.to}
                  onChange={(event) => change(index, { to: event.target.value })}
                />
              </label>
            ) : (
              <>
                <label>
                  {t("alerts.url")}
                  <input
                    type="url"
                    required
                    maxLength={2000}
                    value={channel.url}
                    onChange={(event) => change(index, { url: event.target.value })}
                  />
                </label>
                <label>
                  {t("alerts.secret")}
                  <input
                    type="password"
                    autoComplete="new-password"
                    minLength={32}
                    maxLength={200}
                    required={!channel.secretSet}
                    value={channel.secret}
                    onChange={(event) => change(index, { secret: event.target.value })}
                  />
                </label>
                <p className="hint">
                  {t(channel.secretSet ? "alerts.secretKept" : "alerts.secretNeeded")}
                </p>
              </>
            )}
            {admin && (
              <button
                type="button"
                onClick={() => {
                  onSaved(false);
                  setChannels((current) => current.filter((_, i) => i !== index));
                }}
              >
                {t("alerts.remove", { number: String(index + 1) })}
              </button>
            )}
          </fieldset>
        ))}
        {admin && (
          <div className="row">
            <button
              type="button"
              disabled={channels.length >= 10}
              onClick={() => setChannels((current) => [...current, { type: "email", to: "" }])}
            >
              {t("alerts.addEmail")}
            </button>
            <button
              type="button"
              disabled={channels.length >= 10}
              onClick={() =>
                setChannels((current) => [
                  ...current,
                  { type: "webhook", url: "", secret: "", secretSet: false },
                ])
              }
            >
              {t("alerts.addWebhook")}
            </button>
          </div>
        )}
      </fieldset>

      <div aria-live="polite">
        {save.isError && <ProblemMessage error={save.error} message="alerts.saveError" />}
        {test.isError && <ProblemMessage error={test.error} message="alerts.testError" />}
        {test.isSuccess && (
          <p role="status">{t("alerts.testSent", { channels: String(test.data.channels) })}</p>
        )}
      </div>
      {admin && (
        <div className="row">
          <button type="submit" disabled={save.isPending}>
            {t("form.save")}
          </button>
          <button
            type="button"
            disabled={test.isPending || settings.channels.length === 0}
            onClick={() => test.mutate()}
          >
            {t("alerts.test")}
          </button>
        </div>
      )}
      {admin && <p className="hint">{t("alerts.testHint")}</p>}
    </form>
  );
}
