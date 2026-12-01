import { ApiError } from "@libredi/api-client";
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

type Flow = Components["schemas"]["Flow"];
type NewFlow = Components["schemas"]["NewFlow"];
type Report = Components["schemas"]["PromotionReport"];

export function FlowsPage() {
  const { t } = useI18n();
  const { api } = useSession();
  const admin = roleAllows(useMe().role, "admin");
  const start = useStartEnvironment("test");
  const [environment, setEnvironment] = useState<EnvironmentKey>(start);
  const [creating, setCreating] = useState(false);
  const flows = useQuery({
    queryKey: ["flows", environment],
    queryFn: () => api.listFlows({ params: { environment } }),
  });
  const partners = useQuery({ queryKey: ["partners"], queryFn: () => api.listPartners() });
  const mappings = useQuery({ queryKey: ["mappings"], queryFn: () => api.listMappings() });
  const editable = admin && environment !== "production";

  return (
    <section>
      <PageHeading title="flows.title" />
      <EnvironmentSelect value={environment} onChange={setEnvironment} />
      {environment === "production" && <p className="hint">{t("flows.productionHint")}</p>}
      {editable && !creating && (
        <button type="button" onClick={() => setCreating(true)}>
          {t("flows.new")}
        </button>
      )}
      {editable && creating && (
        <FlowForm environment={environment} onDone={() => setCreating(false)} />
      )}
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
                {editable && (
                  <td>
                    <PromoteButton flow={flow} />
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

function PromoteButton({ flow }: { flow: Flow }) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const promote = useMutation({
    mutationFn: () => api.promoteFlow({ params: { environment: flow.environment, id: flow.id } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["flows"] }),
  });
  const refused =
    promote.error instanceof ApiError && promote.error.status === 422
      ? (promote.error.problem?.["promotion"] as Report | undefined)
      : undefined;
  return (
    <div>
      <button
        type="button"
        aria-label={t("flows.promoteLabel", { name: flow.name })}
        disabled={promote.isPending}
        onClick={() => promote.mutate()}
      >
        {t("flows.promote")}
      </button>
      <div aria-live="polite">
        {promote.isSuccess && <p role="status">{t("flows.promoted")}</p>}
        {refused !== undefined && <PromotionRefusal report={refused} />}
        {promote.isError && refused === undefined && (
          <ProblemMessage error={promote.error} message="flows.promoteError" />
        )}
      </div>
    </div>
  );
}

/** Why a promotion was refused, in the terms of the report. */
function PromotionRefusal({ report }: { report: Report }) {
  const { t } = useI18n();
  return (
    <div role="alert">
      <p>{t("flows.refused")}</p>
      <ul>
        {report.mappings.flatMap((check) => [
          ...check.fixtures
            .filter((fixture) => !fixture.passed)
            .map((fixture) => (
              <li key={`${check.mappingId}-${fixture.name}`}>
                {t("flows.fixtureFailed", { mapping: check.name, fixture: fixture.name })}
                <ul lang="en">
                  {[...fixture.differences, ...(fixture.error === null ? [] : [fixture.error])].map(
                    (line) => (
                      <li key={line}>
                        <code>{line}</code>
                      </li>
                    ),
                  )}
                </ul>
              </li>
            )),
          ...(check.lowConfidence.length === 0
            ? []
            : [
                <li key={`${check.mappingId}-low`}>
                  {t("flows.lowConfidence", {
                    mapping: check.name,
                    fields: check.lowConfidence.join(", "),
                  })}
                </li>,
              ]),
        ])}
        {report.problems.map((problem) => (
          <li key={problem} lang="en">
            {problem}
          </li>
        ))}
      </ul>
    </div>
  );
}

function FlowForm({ environment, onDone }: { environment: EnvironmentKey; onDone: () => void }) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const partners = useQuery({ queryKey: ["partners"], queryFn: () => api.listPartners() });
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
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["flows", environment] });
      onDone();
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate();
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
      <h2 id={`${id}-title`}>{t("flows.new")}</h2>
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
