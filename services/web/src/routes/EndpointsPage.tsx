import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import {
  type EnvironmentKey,
  EnvironmentSelect,
  useStartEnvironment,
} from "../EnvironmentSelect.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../session.tsx";
import { EndpointConnectionTest, TESTABLE_KINDS } from "./EndpointConnectionTest.tsx";
import { EndpointSecrets } from "./EndpointSecrets.tsx";

type Kind = Components["schemas"]["EndpointKind"];
const KINDS: readonly Kind[] = [
  "sftp-folder",
  "sftp-remote",
  "ftp-remote",
  "as2",
  "http-webhook",
  "mailbox",
  "local-folder",
];

/**
 * Settings never hold a secret: they name one, which the deployment provides. A value under a
 * name that looks like a secret is still masked, in case one was pasted by mistake.
 */
export function looksSecret(name: string): boolean {
  return /pass|secret|token|private|credential|apikey|api_key/i.test(name);
}

/**
 * The form takes every setting as text. The api checks those of AS2, whose yes-or-no ones (`compress`,
 * `allowHttp`) are not text: "true" and "false" are sent as what they say.
 */
function settingOf(kind: Kind, value: string): string | boolean {
  if (kind !== "as2") return value;
  return value === "true" ? true : value === "false" ? false : value;
}

interface Setting {
  readonly name: string;
  readonly value: string;
}

export function EndpointsPage() {
  const { t } = useI18n();
  const { api } = useSession();
  const role = useMe().role;
  const admin = roleAllows(role, "admin");
  const operator = roleAllows(role, "operator");
  const [testing, setTesting] = useState<string | undefined>(undefined);
  const [sealing, setSealing] = useState<string | undefined>(undefined);
  const start = useStartEnvironment("test");
  const [environment, setEnvironment] = useState<EnvironmentKey>(start);
  const endpoints = useQuery({
    queryKey: ["endpoints", environment],
    queryFn: () => api.listEndpoints({ params: { environment } }),
  });
  const partners = useQuery({
    queryKey: ["partners", environment],
    queryFn: () => api.listPartners({ params: { environment } }),
  });
  const [creating, setCreating] = useState(false);
  const partnerName = (id: string | null) =>
    id === null ? t("endpoints.erp") : (partners.data?.items.find((p) => p.id === id)?.name ?? id);

  return (
    <section>
      <PageHeading title="endpoints.title" />
      <EnvironmentSelect
        value={environment}
        onChange={(value) => {
          setTesting(undefined);
          setSealing(undefined);
          // Partners and endpoints are per environment (#586): a form begun in one never creates
          // in the other, with a partner the new environment does not have.
          setCreating(false);
          setEnvironment(value);
        }}
      />
      <p className="hint">{t("endpoints.secretsHint")}</p>
      {admin && !creating && (
        <button type="button" onClick={() => setCreating(true)}>
          {t("endpoints.new")}
        </button>
      )}
      {admin && creating && (
        <EndpointForm
          key={environment}
          environment={environment}
          onDone={() => setCreating(false)}
        />
      )}
      {endpoints.isPending ? (
        <p role="status">{t("endpoints.loading")}</p>
      ) : endpoints.isError ? (
        <ProblemMessage error={endpoints.error} message="endpoints.error" />
      ) : endpoints.data.items.length === 0 ? (
        <p>{t("endpoints.empty")}</p>
      ) : (
        <table>
          <caption className="visually-hidden">{t("endpoints.title")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("endpoints.column.name")}</th>
              <th scope="col">{t("endpoints.column.kind")}</th>
              <th scope="col">{t("endpoints.column.partner")}</th>
              <th scope="col">{t("endpoints.column.settings")}</th>
              <th scope="col">{t("endpoints.column.status")}</th>
              {operator && <th scope="col">{t("endpoints.column.connection")}</th>}
              <th scope="col">{t("endpoints.column.secrets")}</th>
            </tr>
          </thead>
          <tbody>
            {endpoints.data.items.map((endpoint) => (
              <tr key={endpoint.id}>
                <th scope="row">{endpoint.name}</th>
                <td>{t(`endpoints.kind.${endpoint.kind}`)}</td>
                <td>{partnerName(endpoint.partnerId)}</td>
                <td>
                  <dl className="settings-list">
                    {Object.entries(endpoint.settings).map(([name, value]) => (
                      <div key={name}>
                        <dt>{name}</dt>
                        <dd>
                          {looksSecret(name) && typeof value !== "object"
                            ? t("endpoints.masked")
                            : typeof value === "object" && value !== null
                              ? JSON.stringify(value)
                              : String(value)}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </td>
                <td>{t(endpoint.enabled ? "endpoints.enabled" : "endpoints.disabled")}</td>
                {operator && (
                  <td>
                    {TESTABLE_KINDS.includes(endpoint.kind) ? (
                      <button
                        type="button"
                        aria-label={t("endpoints.testLabel", { name: endpoint.name })}
                        onClick={() => {
                          setSealing(undefined);
                          setTesting(endpoint.id);
                        }}
                      >
                        {t("endpoints.test")}
                      </button>
                    ) : (
                      <span className="hint">{t("endpoints.notTestable")}</span>
                    )}
                  </td>
                )}
                <td>
                  <button
                    type="button"
                    aria-label={t("endpoints.secretsLabel", { name: endpoint.name })}
                    onClick={() => {
                      setTesting(undefined);
                      setSealing(endpoint.id);
                    }}
                  >
                    {t("endpoints.secrets")}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {operator &&
        (() => {
          const endpoint = endpoints.data?.items.find((item) => item.id === testing);
          return endpoint === undefined ? null : (
            <EndpointConnectionTest
              key={endpoint.id}
              environment={environment}
              endpoint={endpoint}
              onClose={() => setTesting(undefined)}
            />
          );
        })()}
      {(() => {
        const endpoint = endpoints.data?.items.find((item) => item.id === sealing);
        return endpoint === undefined ? null : (
          <EndpointSecrets
            key={endpoint.id}
            environment={environment}
            endpoint={endpoint}
            onClose={() => setSealing(undefined)}
          />
        );
      })()}
    </section>
  );
}

function EndpointForm({
  environment,
  onDone,
}: {
  environment: EnvironmentKey;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const partners = useQuery({
    queryKey: ["partners", environment],
    queryFn: () => api.listPartners({ params: { environment } }),
  });
  const id = useId();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<Kind>("sftp-remote");
  const [partnerId, setPartnerId] = useState("");
  const [settings, setSettings] = useState<Setting[]>([{ name: "", value: "" }]);
  const [secretRefused, setSecretRefused] = useState(false);

  const save = useMutation({
    mutationFn: () =>
      api.createEndpoint({
        params: { environment },
        body: {
          name: name.trim(),
          kind,
          partnerId: partnerId === "" ? null : partnerId,
          settings: Object.fromEntries(
            settings
              .filter((s) => s.name.trim() !== "")
              .map((s) => [s.name.trim(), settingOf(kind, s.value)]),
          ),
        },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["endpoints", environment] });
      onDone();
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    // A setting named like a secret with a value is a pasted secret: refuse it here.
    const secret = settings.some((s) => looksSecret(s.name) && s.value.trim() !== "");
    setSecretRefused(secret);
    if (!secret) save.mutate();
  };

  return (
    <form onSubmit={submit} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{t("endpoints.new")}</h2>
      <label htmlFor={`${id}-name`}>{t("endpoints.column.name")}</label>
      <input
        id={`${id}-name`}
        required
        maxLength={200}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <label htmlFor={`${id}-kind`}>{t("endpoints.column.kind")}</label>
      <select
        id={`${id}-kind`}
        value={kind}
        onChange={(event) => setKind(event.target.value as Kind)}
      >
        {KINDS.map((value) => (
          <option key={value} value={value}>
            {t(`endpoints.kind.${value}`)}
          </option>
        ))}
      </select>
      <label htmlFor={`${id}-partner`}>{t("endpoints.column.partner")}</label>
      <select
        id={`${id}-partner`}
        value={partnerId}
        onChange={(event) => setPartnerId(event.target.value)}
      >
        <option value="">{t("endpoints.erp")}</option>
        {partners.data?.items.map((partner) => (
          <option key={partner.id} value={partner.id}>
            {partner.name}
          </option>
        ))}
      </select>
      <fieldset>
        <legend>{t("endpoints.column.settings")}</legend>
        <p className="hint">{t("endpoints.secretsHint")}</p>
        {settings.map((setting, index) => (
          <div key={index} className="row">
            <label>
              {t("endpoints.setting.name")}
              <input
                value={setting.name}
                onChange={(event) =>
                  setSettings((current) =>
                    current.map((s, i) => (i === index ? { ...s, name: event.target.value } : s)),
                  )
                }
              />
            </label>
            <label>
              {t("endpoints.setting.value")}
              <input
                value={setting.value}
                onChange={(event) =>
                  setSettings((current) =>
                    current.map((s, i) => (i === index ? { ...s, value: event.target.value } : s)),
                  )
                }
              />
            </label>
          </div>
        ))}
        <button
          type="button"
          onClick={() => setSettings((current) => [...current, { name: "", value: "" }])}
        >
          {t("endpoints.setting.add")}
        </button>
      </fieldset>
      {secretRefused && <p role="alert">{t("endpoints.secretRefused")}</p>}
      {save.isError && <ProblemMessage error={save.error} message="endpoints.saveError" />}
      <div className="row">
        <button type="submit" disabled={save.isPending}>
          {t("form.save")}
        </button>
        <button type="button" onClick={onDone}>
          {t("form.cancel")}
        </button>
      </div>
    </form>
  );
}
