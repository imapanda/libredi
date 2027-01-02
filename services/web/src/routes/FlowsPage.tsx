import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useId, useMemo, useState } from "react";
import {
  type EnvironmentKey,
  EnvironmentSelect,
  useStartEnvironment,
} from "../EnvironmentSelect.tsx";
import { FlowForm, FlowNeeds } from "../features/flows/FlowForm.tsx";
import { type Flow, needsOf } from "../features/flows/flow.ts";
import { useFlowsText } from "../features/flows/messages.ts";
import { messageTypeName } from "../features/message-types/names.ts";
import { BusyButton, useFocusNext } from "../focus.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { useListFilter } from "../ListFilter.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage, StaleNotice } from "../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../session.tsx";

const namesOf = (items: readonly { readonly id: string; readonly name: string }[] | undefined) =>
  new Map(items?.map(({ id, name }) => [id, name]));

export function FlowsPage() {
  const { t } = useI18n();
  const ft = useFlowsText();
  const { api } = useSession();
  const admin = roleAllows(useMe().role, "admin");
  const start = useStartEnvironment("test");
  const [environment, setEnvironment] = useState<EnvironmentKey>(start);
  const [editing, setEditing] = useState<Flow | "new" | undefined>();
  const [saved, setSaved] = useState<string | undefined>();
  const [toggled, setToggled] = useState<string | undefined>();
  const id = useId();
  const focusNext = useFocusNext();
  const flows = useQuery({
    queryKey: ["flows", environment],
    queryFn: () => api.listFlows({ params: { environment } }),
  });
  const partners = useQuery({
    queryKey: ["partners", environment],
    queryFn: () => api.listPartners({ params: { environment } }),
  });
  const mappings = useQuery({ queryKey: ["mappings"], queryFn: () => api.listMappings() });
  const endpoints = useQuery({
    queryKey: ["endpoints", environment],
    queryFn: () => api.listEndpoints({ params: { environment } }),
  });
  // By id: a list of hundreds of flows looks each of them up in each of these.
  const partnerNames = useMemo(() => namesOf(partners.data?.items), [partners.data]);
  const mappingNames = useMemo(() => namesOf(mappings.data?.items), [mappings.data]);
  const endpointNames = useMemo(() => namesOf(endpoints.data?.items), [endpoints.data]);
  const textOf = useCallback(
    (flow: Flow) =>
      [
        flow.name,
        partnerNames.get(flow.partnerId) ?? flow.partnerId,
        flow.messageType,
        flow.messageVersion,
        flow.associationCode,
      ].join(" "),
    [partnerNames],
  );
  const { lines, filter, more, countId } = useListFilter(flows.data?.items, textOf);
  const editable = admin && environment !== "production";
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: ({ id: flowId, enabled }: Flow) =>
      api.updateFlow({ params: { environment, id: flowId }, body: { enabled: !enabled } }),
    onSuccess: (flow) => {
      // Said without moving the focus: the button stays, with its other name.
      setToggled(t(flow.enabled ? "flows.isEnabled" : "flows.isDisabled", { name: flow.name }));
      return queryClient.invalidateQueries({ queryKey: ["flows", environment] });
    },
  });

  return (
    <section>
      <PageHeading title="flows.title" />
      <EnvironmentSelect
        value={environment}
        onChange={(value) => {
          setEditing(undefined);
          setSaved(undefined);
          setToggled(undefined);
          toggle.reset();
          setEnvironment(value);
        }}
      />
      {environment === "production" && <p className="hint">{t("flows.productionHint")}</p>}
      {editable && editing === undefined && (
        <button
          type="button"
          id={`${id}-new`}
          onClick={() => {
            setSaved(undefined);
            setEditing("new");
          }}
        >
          {t("flows.new")}
        </button>
      )}
      {editable && editing !== undefined && (
        <FlowForm
          key={editing === "new" ? "new" : editing.id}
          environment={environment}
          flow={editing === "new" ? undefined : editing}
          onSaved={(name) => {
            setEditing(undefined);
            setSaved(t("form.saved", { name }));
            focusNext(`${id}-saved`);
          }}
          onCancel={() => {
            setEditing(undefined);
            // A line the filter no longer shows has no button: then what it found.
            focusNext(editing === "new" ? `${id}-new` : `${id}-${editing.id}`, countId);
          }}
        />
      )}
      {saved !== undefined && (
        <p id={`${id}-saved`} tabIndex={-1}>
          {saved}
        </p>
      )}
      <div role="status">{toggled !== undefined && <p>{toggled}</p>}</div>
      {toggle.isError && <ProblemMessage error={toggle.error} message="flows.statusError" />}
      <StaleNotice query={flows} />
      {flows.isPending ? (
        <p role="status">{t("flows.loading")}</p>
      ) : flows.data === undefined ? (
        <ProblemMessage error={flows.error} message="flows.error" />
      ) : flows.data.items.length === 0 ? (
        <p>{t("flows.empty")}</p>
      ) : (
        <>
          {filter}
          <table>
            <caption className="visually-hidden">{t("flows.title")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("flows.column.name")}</th>
                <th scope="col">{t("flows.column.partner")}</th>
                <th scope="col">{t("flows.column.message")}</th>
                <th scope="col">{t("flows.column.mappings")}</th>
                <th scope="col">{t("flows.column.rules")}</th>
                <th scope="col">{t("flows.column.status")}</th>
                {editable && <th scope="col">{t("flows.column.actions")}</th>}
              </tr>
            </thead>
            <tbody>
              {lines.map((flow) => (
                <tr key={flow.id}>
                  <th scope="row">{flow.name}</th>
                  <td>{partnerNames.get(flow.partnerId) ?? flow.partnerId}</td>
                  <td>
                    {t(`flows.direction.${flow.direction}`)} {flow.messageType}{" "}
                    {flow.messageVersion}
                    {flow.associationCode === "" ? "" : ` ${flow.associationCode}`}
                    <MessageTypeName type={flow.messageType} />
                  </td>
                  <td>
                    <ol className="plain">
                      {flow.mappings.map((step) => (
                        <li key={`${step.mappingId}-${step.version}`}>
                          {t("flows.mappingStep", {
                            name: mappingNames.get(step.mappingId) ?? step.mappingId,
                            version: String(step.version),
                          })}
                        </li>
                      ))}
                    </ol>
                  </td>
                  <td>
                    {t(`flows.validation.${flow.validation}`)},{" "}
                    {t(`flows.acknowledgement.${flow.acknowledgement}`)}
                  </td>
                  <td>
                    {t(flow.enabled ? "flows.enabled" : "flows.disabled")}
                    <FlowNeeds needs={needsOf(flow, (of) => endpointNames.get(of))} />
                  </td>
                  {editable && (
                    <td>
                      <div className="cell-actions">
                        <button
                          type="button"
                          id={`${id}-${flow.id}`}
                          aria-label={ft("flowForm.edit", { name: flow.name })}
                          // A form being filled is not thrown away by a click in the list.
                          disabled={editing !== undefined}
                          onClick={() => {
                            setSaved(undefined);
                            setEditing(flow);
                          }}
                        >
                          {ft("flowForm.change")}
                        </button>{" "}
                        <BusyButton
                          busy={toggle.isPending}
                          aria-label={t(flow.enabled ? "flows.disableLabel" : "flows.enableLabel", {
                            name: flow.name,
                          })}
                          onClick={() => {
                            const question = t("flows.disableConfirm", { name: flow.name });
                            if (flow.enabled && !globalThis.confirm(question)) return;
                            setSaved(undefined);
                            toggle.mutate(flow);
                          }}
                        >
                          {t(flow.enabled ? "flows.disable" : "flows.enable")}
                        </BusyButton>{" "}
                        <Link
                          to="/flows/$id/promotion"
                          params={{ id: flow.id }}
                          aria-label={t("flows.reviewLabel", { name: flow.name })}
                        >
                          {t("flows.review")}
                        </Link>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {more}
        </>
      )}
    </section>
  );
}

/** What the message of a flow is, in words, after its code: "ORDERS D.96A (order)". */
function MessageTypeName({ type }: { type: string }) {
  const { language } = useI18n();
  const name = messageTypeName(type, language);
  return name === undefined ? null : <span className="hint"> ({name})</span>;
}
