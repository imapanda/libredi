import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useId, useState } from "react";
import type { EnvironmentKey } from "../../EnvironmentSelect.tsx";
import { BusyButton, useFocusNext } from "../../focus.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { ProblemMessage, StaleNotice } from "../../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../../session.tsx";

type Incident = Components["schemas"]["AlertIncident"];

const STATES = [
  "received",
  "duplicate",
  "parsed",
  "validated",
  "mapped",
  "delivered",
  "acknowledged",
  "failed",
] as const;

/** Why an incident that gives no error is one. */
const WHY = {
  failed: "alerts.waiting.whyFailed",
  stuck: "alerts.waiting.whyStuck",
  "missing-acknowledgement": "alerts.waiting.whyMissing",
  "acknowledgement-not-delivered": "alerts.waiting.whyNotDelivered",
} as const satisfies Record<Incident["kind"], string>;

/** How often the list is read again: the worker sweeps every minute. */
const REFRESH_MS = 60_000;

/**
 * Who acknowledges an incident, as for a replay (decided for #98 on 2026-12-04): operators in
 * test, admins of production there, whose token has the environment.
 */
export function mayAcknowledge(
  me: { readonly role: Components["schemas"]["Role"]; readonly environments: readonly string[] },
  environment: EnvironmentKey,
): boolean {
  return environment === "production"
    ? roleAllows(me.role, "admin") && me.environments.includes("production")
    : roleAllows(me.role, "operator") && me.environments.includes(environment);
}

/**
 * What waits for a person in an environment (the incidents the worker alerts on): the message, why,
 * since when and whether someone is on it. Read again every minute.
 */
export function WaitingIncidents({ environment }: { environment: EnvironmentKey }) {
  const { t, language } = useI18n();
  const { api } = useSession();
  const me = useMe();
  const headingId = useId();
  const doneId = useId();
  const focusNext = useFocusNext();
  const [done, setDone] = useState<string | null>(null);
  const incidents = useQuery({
    queryKey: ["alert-incidents", environment],
    queryFn: () => api.listAlertIncidents({ params: { environment } }),
    refetchInterval: REFRESH_MS,
  });
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
  const may = mayAcknowledge(me, environment);
  // Only administrators list the tokens: the others see whose it is when it is theirs.
  const tokens = useQuery({
    queryKey: ["tokens"],
    queryFn: () => api.listTokens(),
    enabled: roleAllows(me.role, "admin"),
  });
  const tokenName = (id: string) =>
    [me, ...(tokens.data?.items ?? [])].find((token) => token.id === id)?.name ?? id;

  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId}>{t("alerts.waiting.title")}</h2>
      <p className="hint">{t("alerts.waiting.hint")}</p>
      <StaleNotice query={incidents} />
      {incidents.isPending ? (
        <p role="status">{t("alerts.waiting.loading")}</p>
      ) : incidents.data === undefined ? (
        <ProblemMessage error={incidents.error} message="alerts.waiting.error" />
      ) : incidents.data.items.length === 0 ? (
        <p role="status">{t("alerts.waiting.empty")}</p>
      ) : (
        <>
          {incidents.data.truncated && <p className="hint">{t("alerts.waiting.truncated")}</p>}
          <table>
            <caption className="visually-hidden">
              {t("alerts.waiting.caption", { environment })}
            </caption>
            <thead>
              <tr>
                <th scope="col">{t("alerts.waiting.column.kind")}</th>
                <th scope="col">{t("alerts.waiting.column.message")}</th>
                <th scope="col">{t("alerts.waiting.column.partner")}</th>
                <th scope="col">{t("alerts.waiting.column.since")}</th>
                <th scope="col">{t("alerts.waiting.column.why")}</th>
                <th scope="col">{t("alerts.waiting.column.state")}</th>
              </tr>
            </thead>
            <tbody>
              {incidents.data.items.map((incident) => (
                <IncidentRow
                  key={incident.incident}
                  environment={environment}
                  incident={incident}
                  may={may}
                  dates={dates}
                  tokenName={tokenName}
                  onDone={(text) => {
                    setDone(text);
                    focusNext(doneId);
                  }}
                />
              ))}
            </tbody>
          </table>
        </>
      )}
      <div aria-live="polite">
        {done !== null && (
          <p role="status" id={doneId} tabIndex={-1}>
            {done}
          </p>
        )}
      </div>
    </section>
  );
}

function IncidentRow({
  environment,
  incident,
  may,
  dates,
  tokenName,
  onDone,
}: {
  environment: EnvironmentKey;
  incident: Incident;
  may: boolean;
  dates: Intl.DateTimeFormat;
  /** The name of a token by its id, or the id. */
  tokenName: (id: string) => string;
  onDone: (message: string) => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const focusNext = useFocusNext();
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState("");
  const file = incident.fileName ?? incident.messageId;
  const stateName = (state: string) =>
    (STATES as readonly string[]).includes(state)
      ? t(`state.${state as (typeof STATES)[number]}`)
      : state;
  const acknowledge = useMutation({
    mutationFn: () =>
      api.acknowledgeAlertIncident({
        params: { environment, incident: incident.incident },
        body: note.trim() === "" ? {} : { note: note.trim() },
      }),
    onSuccess: async () => {
      setAsking(false);
      onDone(t("alerts.waiting.done", { file }));
      await queryClient.invalidateQueries({ queryKey: ["alert-incidents", environment] });
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    acknowledge.mutate();
  };

  return (
    <tr>
      <td>{t(`alerts.waiting.kind.${incident.kind}`)}</td>
      <th scope="row">
        <Link to="/messages/$id" params={{ id: incident.messageId }}>
          {incident.fileName ?? t("alerts.waiting.noFileName")}
        </Link>
      </th>
      <td>{incident.partner ?? t("alerts.waiting.noPartner")}</td>
      <td>
        <time dateTime={incident.since}>{dates.format(new Date(incident.since))}</time>
      </td>
      <td>
        {incident.error === null ? (
          t(WHY[incident.kind], { state: stateName(incident.state) })
        ) : (
          <>
            <code>{incident.error.code}</code> <span lang="en">{incident.error.message}</span>
          </>
        )}
      </td>
      <td>
        {incident.acknowledged === null ? (
          <>
            <p>{t("alerts.waiting.open")}</p>
            {may &&
              (asking ? (
                <form onSubmit={submit}>
                  <label htmlFor={`${id}-note`}>{t("alerts.waiting.noteLabel", { file })}</label>
                  <input
                    id={`${id}-note`}
                    type="text"
                    maxLength={500}
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                  />
                  <div className="row">
                    <BusyButton
                      type="submit"
                      busy={acknowledge.isPending}
                      aria-label={t("alerts.waiting.sendLabel", { file })}
                    >
                      {t("alerts.waiting.send")}
                    </BusyButton>
                    <button
                      type="button"
                      aria-label={t("alerts.waiting.cancelLabel", { file })}
                      onClick={() => {
                        setAsking(false);
                        focusNext(`${id}-acknowledge`);
                      }}
                    >
                      {t("alerts.waiting.cancel")}
                    </button>
                  </div>
                  {acknowledge.isError && (
                    <ProblemMessage error={acknowledge.error} message="alerts.waiting.ackError" />
                  )}
                </form>
              ) : (
                <button
                  type="button"
                  aria-label={t("alerts.waiting.acknowledgeLabel", { file })}
                  id={`${id}-acknowledge`}
                  onClick={() => {
                    setAsking(true);
                    focusNext(`${id}-note`);
                  }}
                >
                  {t("alerts.waiting.acknowledge")}
                </button>
              ))}
          </>
        ) : (
          <>
            <p>
              {t("alerts.waiting.acknowledgedBy", {
                token: tokenName(incident.acknowledged.tokenId),
                date: dates.format(new Date(incident.acknowledged.at)),
              })}
            </p>
            {incident.acknowledged.note !== null && (
              <p>{t("alerts.waiting.note", { note: incident.acknowledged.note })}</p>
            )}
          </>
        )}
      </td>
    </tr>
  );
}
