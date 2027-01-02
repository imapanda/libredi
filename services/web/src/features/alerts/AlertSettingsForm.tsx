import type { Components } from "@libredi/contracts/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { EnvironmentKey } from "../../EnvironmentSelect.tsx";
import { BusyButton } from "../../focus.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { ProblemMessage } from "../../ProblemMessage.tsx";
import { useSession } from "../../session.tsx";
import { useFormGuard } from "../../unsaved.ts";

type Settings = Components["schemas"]["AlertSettingsView"];
type Update = Components["schemas"]["AlertSettingsUpdate"];

/** A channel as the form edits it: addresses as typed, and the endpoint that sends it. */
type ChannelDraft =
  | { readonly type: "email"; readonly to: string; readonly endpoint: string }
  | { readonly type: "webhook"; readonly url: string; readonly endpoint: string };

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
        ? { type: "email", to: splitAddresses(channel.to), endpoint: channel.endpoint.trim() }
        : { type: "webhook", url: channel.url.trim(), endpoint: channel.endpoint.trim() },
    ) as Update["channels"],
  };
}

/**
 * The alert settings of an environment, for an administrator to change (#548): saved through the
 * api, they are what the worker's sweeps use from the next minute, instead of the file's. Each
 * channel names the outbound endpoint of the connectors that sends it, which holds the server and
 * the webhook's secret: the form asks for no secret. A test alert goes to the saved channels.
 */
export function AlertSettingsForm({
  environment,
  settings,
  onSaved,
}: {
  environment: EnvironmentKey;
  settings: Settings;
  /** Saving starts the form over (its key changes), so the notice lives with the caller. */
  onSaved: (saved: boolean) => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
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
        ? { type: "email", to: channel.to.join("\n"), endpoint: channel.endpoint }
        : { type: "webhook", url: channel.url, endpoint: channel.endpoint },
    ),
  );

  const held = { failed, stuck, acknowledgement, consoleUrl, channels };
  const keep = useFormGuard(held);

  const save = useMutation({
    mutationFn: () =>
      api.saveAlertSettings({
        params: { environment },
        body: toUpdate(held),
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(["alert-settings", environment], data);
      void queryClient.invalidateQueries({ queryKey: ["alert-incidents", environment] });
      onSaved(true);
    },
  });
  const test = useMutation({
    mutationFn: () => api.sendTestAlert({ params: { environment } }),
  });
  const savedChannels = settings.savedAt === null ? 0 : settings.channels.length;
  // Adding a channel takes the focus to its first field; removing one, whose button goes with it,
  // to the button that adds an email channel.
  const channelList = useRef<HTMLFieldSetElement>(null);
  const addEmail = useRef<HTMLButtonElement>(null);
  const [focusAfter, setFocusAfter] = useState<"added" | "removed" | undefined>(undefined);
  useEffect(() => {
    if (focusAfter === undefined) return;
    if (focusAfter === "removed") addEmail.current?.focus();
    else {
      // The last channel's fieldset, a child of the list's (a selector would also match the list).
      const channelSets = [...(channelList.current?.children ?? [])].filter(
        (element) => element.tagName === "FIELDSET",
      );
      channelSets.at(-1)?.querySelector<HTMLElement>("textarea, input")?.focus();
    }
    setFocusAfter(undefined);
  }, [focusAfter]);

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
    save.mutate(undefined, { onSuccess: () => keep(held) });
  };

  return (
    <form onSubmit={submit} aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>{t("alerts.form.title")}</h3>
      <p className="hint">{t("alerts.form.hint")}</p>
      <fieldset>
        <legend>{t("alerts.when")}</legend>
        <label>
          <input
            type="checkbox"
            checked={failed}
            onChange={(event) => {
              onSaved(false);
              setFailed(event.target.checked);
            }}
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
          onChange={(event) => {
            onSaved(false);
            setStuck(event.target.value);
          }}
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
          onChange={(event) => {
            onSaved(false);
            setAcknowledgement(event.target.value);
          }}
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
          onChange={(event) => {
            onSaved(false);
            setConsoleUrl(event.target.value);
          }}
        />
      </fieldset>

      <fieldset ref={channelList}>
        <legend>{t("alerts.channels")}</legend>
        <p className="hint" id={`${id}-endpoint`}>
          {t("alerts.endpointHint")}
        </p>
        {channels.length === 0 && <p>{t("alerts.noChannel")}</p>}
        {channels.map((channel, index) => (
          // The channels have no id of their own: the order is what the form edits.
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
            )}
            <label>
              {t("alerts.endpoint")}
              <input
                required
                pattern="[a-z0-9][a-z0-9._\-]{0,62}"
                maxLength={63}
                aria-describedby={`${id}-endpoint`}
                value={channel.endpoint}
                onChange={(event) => change(index, { endpoint: event.target.value })}
              />
            </label>
            <button
              type="button"
              onClick={() => {
                onSaved(false);
                setChannels((current) => current.filter((_, i) => i !== index));
                setFocusAfter("removed");
              }}
            >
              {t("alerts.remove", { number: String(index + 1) })}
            </button>
          </fieldset>
        ))}
        <div className="row">
          <button
            ref={addEmail}
            type="button"
            className="secondary"
            disabled={channels.length >= 10}
            onClick={() => {
              setChannels((current) => [...current, { type: "email", to: "", endpoint: "" }]);
              setFocusAfter("added");
            }}
          >
            {t("alerts.addEmail")}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={channels.length >= 10}
            onClick={() => {
              setChannels((current) => [...current, { type: "webhook", url: "", endpoint: "" }]);
              setFocusAfter("added");
            }}
          >
            {t("alerts.addWebhook")}
          </button>
        </div>
      </fieldset>

      <div aria-live="polite">
        {save.isError && <ProblemMessage error={save.error} message="alerts.saveError" />}
        {test.isError && <ProblemMessage error={test.error} message="alerts.testError" />}
        {test.isSuccess && <p>{t("alerts.testSent", { channels: String(test.data.channels) })}</p>}
      </div>
      <div className="row">
        <BusyButton type="submit" busy={save.isPending}>
          {t(save.isPending ? "form.saving" : "form.save")}
        </BusyButton>
        <BusyButton
          busy={test.isPending}
          disabled={savedChannels === 0}
          aria-describedby={`${id}-test`}
          onClick={() => test.mutate()}
        >
          {t("alerts.test")}
        </BusyButton>
      </div>
      <p className="hint" id={`${id}-test`}>
        {t(savedChannels === 0 ? "alerts.testNeedsSaved" : "alerts.testHint")}
      </p>
    </form>
  );
}
