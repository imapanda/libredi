import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useId, useState } from "react";
import {
  type EnvironmentKey,
  EnvironmentSelect,
  useStartEnvironment,
} from "../EnvironmentSelect.tsx";
import { BusyButton, useFocusNext, useFocusOnOpen } from "../focus.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../session.tsx";

type NewFlow = Components["schemas"]["NewFlow"];
type Flow = Components["schemas"]["Flow"];

export function FlowsPage() {
  const { t } = useI18n();
  const { api } = useSession();
  const admin = roleAllows(useMe().role, "admin");
  const start = useStartEnvironment("test");
  const [environment, setEnvironment] = useState<EnvironmentKey>(start);
  const [creating, setCreating] = useState(false);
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
          setCreating(false);
          setSaved(undefined);
          setToggled(undefined);
          toggle.reset();
          setEnvironment(value);
        }}
      />
      {environment === "production" && <p className="hint">{t("flows.productionHint")}</p>}
      {editable && !creating && (
        <button
          type="button"
          id={`${id}-new`}
          onClick={() => {
            setSaved(undefined);
            setCreating(true);
          }}
        >
          {t("flows.new")}
        </button>
      )}
      {editable && creating && (
        <FlowForm
          environment={environment}
          onSaved={(name) => {
            setCreating(false);
            setSaved(t("form.saved", { name }));
            focusNext(`${id}-saved`);
          }}
          onCancel={() => {
            setCreating(false);
            focusNext(`${id}-new`);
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
      {flows.isPending ? (
        <p role="status">{t("flows.loading")}</p>
      ) : flows.isError ? (
        <ProblemMessage error={flows.error} message="flows.error" />
      ) : flows.data.items.length === 0 ? (
        <p>{t("flows.empty")}</p>
      ) : (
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
            {flows.data.items.map((flow) => (
              <tr key={flow.id}>
                <th scope="row">{flow.name}</th>
                <td>
                  {partners.data?.items.find((p) => p.id === flow.partnerId)?.name ??
                    flow.partnerId}
                </td>
                <td>
                  {t(`flows.direction.${flow.direction}`)} {flow.messageType} {flow.messageVersion}
                  {flow.associationCode === "" ? "" : ` ${flow.associationCode}`}
                </td>
                <td>
                  <ol className="plain">
                    {flow.mappings.map((step) => (
                      <li key={`${step.mappingId}-${step.version}`}>
                        {t("flows.mappingStep", {
                          name:
                            mappings.data?.items.find((m) => m.id === step.mappingId)?.name ??
                            step.mappingId,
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
                <td>{t(flow.enabled ? "flows.enabled" : "flows.disabled")}</td>
                {editable && (
                  <td>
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
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function FlowForm({
  environment,
  onSaved,
  onCancel,
}: {
  environment: EnvironmentKey;
  onSaved: (name: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  // The form opens on its heading, so that a keyboard or screen reader user lands in it.
  const heading = useFocusOnOpen<HTMLHeadingElement>();
  const partners = useQuery({
    queryKey: ["partners", environment],
    queryFn: () => api.listPartners({ params: { environment } }),
  });
  const mappings = useQuery({ queryKey: ["mappings"], queryFn: () => api.listMappings() });
  const endpoints = useQuery({
    queryKey: ["endpoints", environment],
    queryFn: () => api.listEndpoints({ params: { environment } }),
  });
  const [flow, setFlow] = useState({
    partnerId: "",
    name: "",
    direction: "inbound" as NewFlow["direction"],
    messageType: "ORDERS",
    messageVersion: "D96A",
    associationCode: "",
    validation: "strict" as NonNullable<NewFlow["validation"]>,
    acknowledgement: "none" as NonNullable<NewFlow["acknowledgement"]>,
    sourceEndpointId: "",
    destinationEndpointId: "",
    mappingId: "",
    version: "",
  });
  const set = (key: keyof typeof flow) => ({
    id: `${id}-${key}`,
    value: flow[key],
    onChange: (event: { target: { value: string } }) =>
      setFlow((current) => ({ ...current, [key]: event.target.value })),
  });

  const save = useMutation({
    mutationFn: () =>
      api.createFlow({
        params: { environment },
        body: {
          partnerId: flow.partnerId,
          name: flow.name.trim(),
          direction: flow.direction,
          messageType: flow.messageType.trim(),
          messageVersion: flow.messageVersion.trim(),
          associationCode: flow.associationCode.trim(),
          validation: flow.validation,
          acknowledgement: flow.acknowledgement,
          sourceEndpointId: flow.sourceEndpointId === "" ? null : flow.sourceEndpointId,
          destinationEndpointId:
            flow.destinationEndpointId === "" ? null : flow.destinationEndpointId,
          mappings:
            flow.mappingId === ""
              ? []
              : [{ mappingId: flow.mappingId, version: Number(flow.version) }],
        },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["flows", environment] }),
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    // Given to this call: a form closed meanwhile no longer acts on the page.
    save.mutate(undefined, { onSuccess: (done) => onSaved(done.name) });
  };
  const endpointOptions = (
    <>
      <option value="">{t("flows.noEndpoint")}</option>
      {endpoints.data?.items.map((endpoint) => (
        <option key={endpoint.id} value={endpoint.id}>
          {endpoint.name}
        </option>
      ))}
    </>
  );
  const selectedMapping = mappings.data?.items.find((m) => m.id === flow.mappingId);

  return (
    <form onSubmit={submit} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
        {t("flows.new")}
      </h2>
      <label htmlFor={`${id}-name`}>{t("flows.column.name")}</label>
      <input {...set("name")} required maxLength={200} />
      <label htmlFor={`${id}-partnerId`}>{t("flows.column.partner")}</label>
      <select {...set("partnerId")} required>
        <option value="">{t("flows.choosePartner")}</option>
        {partners.data?.items.map((partner) => (
          <option key={partner.id} value={partner.id}>
            {partner.name}
          </option>
        ))}
      </select>
      <label htmlFor={`${id}-direction`}>{t("flows.field.direction")}</label>
      <select {...set("direction")}>
        <option value="inbound">{t("flows.direction.inbound")}</option>
        <option value="outbound">{t("flows.direction.outbound")}</option>
      </select>
      <label htmlFor={`${id}-messageType`}>{t("flows.field.messageType")}</label>
      <input
        {...set("messageType")}
        required
        pattern="[A-Z0-9]{1,6}"
        aria-describedby={`${id}-type-hint`}
      />
      <p id={`${id}-type-hint`} className="hint">
        {t("flows.field.messageTypeHint")}
      </p>
      <label htmlFor={`${id}-messageVersion`}>{t("flows.field.messageVersion")}</label>
      <input {...set("messageVersion")} required maxLength={17} />
      <label htmlFor={`${id}-associationCode`}>{t("flows.field.associationCode")}</label>
      <input {...set("associationCode")} maxLength={35} />
      <label htmlFor={`${id}-validation`}>{t("flows.field.validation")}</label>
      <select {...set("validation")}>
        <option value="strict">{t("flows.validation.strict")}</option>
        <option value="lenient">{t("flows.validation.lenient")}</option>
      </select>
      <label htmlFor={`${id}-acknowledgement`}>{t("flows.field.acknowledgement")}</label>
      <select {...set("acknowledgement")}>
        <option value="none">{t("flows.acknowledgement.none")}</option>
        <option value="contrl">{t("flows.acknowledgement.contrl")}</option>
      </select>
      <label htmlFor={`${id}-sourceEndpointId`}>{t("flows.field.source")}</label>
      <select {...set("sourceEndpointId")}>{endpointOptions}</select>
      <label htmlFor={`${id}-destinationEndpointId`}>{t("flows.field.destination")}</label>
      <select {...set("destinationEndpointId")}>{endpointOptions}</select>
      <label htmlFor={`${id}-mappingId`}>{t("flows.field.mapping")}</label>
      <select
        {...set("mappingId")}
        onChange={(event) => {
          const chosen = mappings.data?.items.find((m) => m.id === event.target.value);
          setFlow((current) => ({
            ...current,
            mappingId: event.target.value,
            version:
              chosen?.latestVersion === null || chosen === undefined
                ? ""
                : String(chosen.latestVersion),
          }));
        }}
      >
        <option value="">{t("flows.noMapping")}</option>
        {mappings.data?.items.map((mapping) => (
          <option key={mapping.id} value={mapping.id} disabled={mapping.latestVersion === null}>
            {mapping.name}
          </option>
        ))}
      </select>
      <label htmlFor={`${id}-version`}>{t("flows.field.version")}</label>
      <input
        {...set("version")}
        type="number"
        min={1}
        max={selectedMapping?.latestVersion ?? undefined}
        required={flow.mappingId !== ""}
        disabled={flow.mappingId === ""}
      />
      {save.isError && <ProblemMessage error={save.error} message="flows.saveError" />}
      <div className="row">
        <BusyButton type="submit" busy={save.isPending}>
          {t(save.isPending ? "form.saving" : "form.save")}
        </BusyButton>
        {/* Not while it is being saved: it could no longer be stopped, and would not be said. */}
        <BusyButton busy={save.isPending} onClick={onCancel}>
          {t("form.cancel")}
        </BusyButton>
      </div>
    </form>
  );
}
