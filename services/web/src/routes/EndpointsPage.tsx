import type { Components } from "@libredi/contracts/api";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useId, useMemo, useState } from "react";
import {
  type EnvironmentKey,
  EnvironmentSelect,
  useStartEnvironment,
} from "../EnvironmentSelect.tsx";
import { EndpointForm } from "../features/endpoints/EndpointForm.tsx";
import { useEndpointsText } from "../features/endpoints/messages.ts";
import { looksSecret } from "../features/endpoints/settings.ts";
import { useFocusNext } from "../focus.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { useListFilter } from "../ListFilter.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage, StaleNotice } from "../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../session.tsx";
import { EndpointConnectionTest, TESTABLE_KINDS } from "./EndpointConnectionTest.tsx";
import { EndpointSecrets } from "./EndpointSecrets.tsx";

type Endpoint = Components["schemas"]["Endpoint"];

export function EndpointsPage() {
  const { t, language } = useI18n();
  const et = useEndpointsText();
  const { api } = useSession();
  const role = useMe().role;
  const admin = roleAllows(role, "admin");
  const operator = roleAllows(role, "operator");
  const [testing, setTesting] = useState<string | undefined>(undefined);
  /** The secrets shown: of which endpoint, on which field, and how many times they were opened. */
  const [sealing, setSealing] = useState<
    { id: string; field?: string | undefined; turn: number } | undefined
  >(undefined);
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
  const [editing, setEditing] = useState<Endpoint | "new" | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const id = useId();
  const focusNext = useFocusNext();
  /** One panel at a time under the list: a connection test or the secrets. */
  const showPanel = (panel: { test?: string; secrets?: string; field?: string } = {}) => {
    setNotice(undefined);
    setTesting(panel.test);
    setSealing((current) =>
      panel.secrets === undefined
        ? undefined
        : { id: panel.secrets, field: panel.field, turn: (current?.turn ?? 0) + 1 },
    );
  };
  const edit = (what: Endpoint | "new" | undefined) => {
    setNotice(undefined);
    setEditing(what);
  };
  const saved = (endpoint: Endpoint, toStore: readonly string[]) => {
    setEditing(undefined);
    // The outcome of a test is that of the settings it ran with.
    setTesting((current) => (current === endpoint.id ? undefined : current));
    const [field] = toStore;
    if (field === undefined) {
      setNotice(et("endpointForm.saved", { name: endpoint.name }));
      focusNext(`${id}-notice`);
      return;
    }
    // The next thing to do: store the secret its settings name. The panel opens anew, even when it
    // was open already, and takes the focus.
    showPanel({ secrets: endpoint.id, field });
    setNotice(
      et("endpointForm.savedStoreSecret", {
        name: endpoint.name,
        fields: new Intl.ListFormat(language, { type: "conjunction" }).format(toStore),
      }),
    );
  };

  const names = useMemo(
    () => new Map(partners.data?.items.map(({ id: of, name }) => [of, name])),
    [partners.data],
  );
  const erp = t("endpoints.erp");
  const textOf = useCallback(
    ({ id: of, name, kind, partnerId }: Endpoint) =>
      [name, of, kind, partnerId === null ? erp : (names.get(partnerId) ?? partnerId)].join(" "),
    [names, erp],
  );
  const { lines, filter, more, countId } = useListFilter(endpoints.data?.items, textOf);

  return (
    <section>
      <PageHeading title="endpoints.title" />
      <EnvironmentSelect
        value={environment}
        onChange={(value) => {
          // Partners and endpoints are per environment (#586): a form begun in one never creates
          // in the other, with a partner the new environment does not have.
          setEditing(undefined);
          showPanel();
          setEnvironment(value);
        }}
      />
      <p className="hint">{t("endpoints.secretsHint")}</p>
      {admin && editing === undefined && (
        <button type="button" id={`${id}-new`} onClick={() => edit("new")}>
          {t("endpoints.new")}
        </button>
      )}
      {admin && editing !== undefined && (
        <EndpointForm
          key={`${environment}-${editing === "new" ? "new" : editing.id}`}
          environment={environment}
          endpoint={editing === "new" ? undefined : editing}
          onSaved={saved}
          onCancel={() => {
            edit(undefined);
            // A line the filter no longer shows has no button: then what it found.
            focusNext(editing === "new" ? `${id}-new` : `${id}-edit-${editing.id}`, countId);
          }}
        />
      )}
      {/* The focus goes to what was saved, which is read then; to the panel of the secrets when it
          opens: this region, always there, says what to do. */}
      {notice !== undefined && sealing === undefined && (
        <p id={`${id}-notice`} tabIndex={-1}>
          {notice}
        </p>
      )}
      <div role="status">{sealing === undefined ? null : notice && <p>{notice}</p>}</div>
      <StaleNotice query={endpoints} />
      {endpoints.isPending ? (
        <p role="status">{t("endpoints.loading")}</p>
      ) : endpoints.data === undefined ? (
        <ProblemMessage error={endpoints.error} message="endpoints.error" />
      ) : endpoints.data.items.length === 0 ? (
        <p>{t("endpoints.empty")}</p>
      ) : (
        <>
          {filter}
          <table>
            <caption className="visually-hidden">{t("endpoints.title")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("endpoints.column.name")}</th>
                <th scope="col">{t("column.id")}</th>
                <th scope="col">{t("endpoints.column.kind")}</th>
                <th scope="col">{t("endpoints.column.partner")}</th>
                <th scope="col">{t("endpoints.column.settings")}</th>
                <th scope="col">{t("endpoints.column.status")}</th>
                {operator && <th scope="col">{t("endpoints.column.connection")}</th>}
                <th scope="col">{t("endpoints.column.secrets")}</th>
                {admin && <th scope="col">{t("partners.column.actions")}</th>}
              </tr>
            </thead>
            <tbody>
              {lines.map((endpoint) => (
                <tr key={endpoint.id}>
                  <th scope="row">{endpoint.name}</th>
                  <td>
                    <code>{endpoint.id}</code>
                  </td>
                  <td>{t(`endpoints.kind.${endpoint.kind}`)}</td>
                  <td>
                    {endpoint.partnerId === null
                      ? erp
                      : (names.get(endpoint.partnerId) ?? endpoint.partnerId)}
                  </td>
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
                          id={`${id}-test-${endpoint.id}`}
                          aria-label={t("endpoints.testLabel", { name: endpoint.name })}
                          onClick={() => showPanel({ test: endpoint.id })}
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
                      id={`${id}-secrets-${endpoint.id}`}
                      aria-label={t("endpoints.secretsLabel", { name: endpoint.name })}
                      onClick={() => showPanel({ secrets: endpoint.id })}
                    >
                      {t("endpoints.secrets")}
                    </button>
                  </td>
                  {admin && (
                    <td>
                      <button
                        type="button"
                        id={`${id}-edit-${endpoint.id}`}
                        aria-label={et("endpointForm.edit", { name: endpoint.name })}
                        // A form being filled is not thrown away by a click in the list.
                        disabled={editing !== undefined}
                        onClick={() => edit(endpoint)}
                      >
                        {t("partners.edit")}
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {more}
        </>
      )}
      {operator &&
        (() => {
          const endpoint = endpoints.data?.items.find((item) => item.id === testing);
          return endpoint === undefined ? null : (
            <EndpointConnectionTest
              key={endpoint.id}
              environment={environment}
              endpoint={endpoint}
              onClose={() => {
                showPanel();
                focusNext(`${id}-test-${endpoint.id}`, countId);
              }}
            />
          );
        })()}
      {(() => {
        const endpoint = endpoints.data?.items.find((item) => item.id === sealing?.id);
        return endpoint === undefined ? null : (
          <EndpointSecrets
            key={`${endpoint.id}-${sealing?.turn}`}
            environment={environment}
            endpoint={endpoint}
            firstField={sealing?.field}
            onClose={() => {
              showPanel();
              focusNext(`${id}-secrets-${endpoint.id}`, countId);
            }}
          />
        );
      })()}
    </section>
  );
}
