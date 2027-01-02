import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { ChangedSinceNotice, useRecord } from "../../changed-since.tsx";
import { canonical, changesOf } from "../../changes.ts";
import type { EnvironmentKey } from "../../EnvironmentSelect.tsx";
import { BusyButton, useFocusNext, useFocusOnOpen } from "../../focus.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { ProblemMessage } from "../../ProblemMessage.tsx";
import { usePartners } from "../../partners.ts";
import { useSession } from "../../session.tsx";
import { useFormGuard } from "../../unsaved.ts";
import { messageTypeName, NAMED_MESSAGE_TYPES } from "../message-types/names.ts";
import {
  type Flow,
  type FlowDraft,
  type FlowNeed,
  type FormatProblem,
  flowDraft,
  flowFields,
  flowSettings,
  MOST_MAPPINGS,
  needsOf,
} from "./flow.ts";
import { useFlowsText } from "./messages.ts";

type Mapping = Components["schemas"]["Mapping"];

/** What a flow still needs before the worker can run it; nothing when it has everything. */
export function FlowNeeds({ needs }: { needs: readonly FlowNeed[] }) {
  const ft = useFlowsText();
  if (needs.length === 0) return null;
  return (
    <div className="hint">
      <p>{ft("flowForm.needs")}</p>
      <ul className="plain">
        {needs.map((need) => (
          <li key={need}>{ft(`flowForm.need.${need}`)}</li>
        ))}
      </ul>
    </div>
  );
}

/** The chain of mapping versions, in the order the worker runs them. */
function Chain({
  steps,
  mappings,
  onChange,
}: {
  steps: FlowDraft["mappings"];
  mappings: readonly Mapping[];
  onChange: (steps: FlowDraft["mappings"]) => void;
}) {
  const { t } = useI18n();
  const ft = useFlowsText();
  const id = useId();
  const focusNext = useFocusNext();
  const change = (index: number, step: FlowDraft["mappings"][number]) =>
    onChange(steps.map((current, i) => (i === index ? step : current)));
  return (
    <fieldset>
      <legend>{ft("flowForm.chain")}</legend>
      <p className="hint">{ft("flowForm.chainHint")}</p>
      {steps.map((step, index) => {
        const chosen = mappings.find((mapping) => mapping.id === step.mappingId);
        const number = String(index + 1);
        return (
          <fieldset key={index} className="row">
            <legend className="visually-hidden">{ft("flowForm.step", { number })}</legend>
            <label>
              {t("flows.field.mapping")}
              <select
                id={`${id}-${index}`}
                value={step.mappingId}
                onChange={(event) => {
                  const latest = mappings.find(({ id: of }) => of === event.target.value);
                  change(index, {
                    mappingId: event.target.value,
                    version: latest?.latestVersion == null ? "" : String(latest.latestVersion),
                  });
                }}
              >
                <option value="">{t("flows.noMapping")}</option>
                {step.mappingId !== "" && chosen === undefined && (
                  <option value={step.mappingId}>{step.mappingId}</option>
                )}
                {mappings.map((mapping) => (
                  <option
                    key={mapping.id}
                    value={mapping.id}
                    disabled={mapping.latestVersion === null}
                  >
                    {mapping.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("flows.field.version")}
              <input
                type="number"
                min={1}
                max={chosen?.latestVersion ?? undefined}
                required={step.mappingId !== ""}
                disabled={step.mappingId === ""}
                value={step.version}
                onChange={(event) => change(index, { ...step, version: event.target.value })}
              />
            </label>
            {steps.length > 1 && (
              <button
                type="button"
                aria-label={ft("flowForm.removeStepLabel", { number })}
                onClick={() => {
                  onChange(steps.filter((_, i) => i !== index));
                  focusNext(`${id}-add`);
                }}
              >
                {ft("flowForm.removeStep")}
              </button>
            )}
          </fieldset>
        );
      })}
      <button
        type="button"
        id={`${id}-add`}
        disabled={steps.length >= MOST_MAPPINGS}
        onClick={() => {
          onChange([...steps, { mappingId: "", version: "" }]);
          focusNext(`${id}-${steps.length}`);
        }}
      >
        {ft("flowForm.addStep")}
      </button>
    </fieldset>
  );
}

/**
 * Creates a flow of test, or changes one: what the worker needs to run it, and nothing it would
 * only miss when the first message fails (#734). A flow may be saved before it has everything: the
 * form and the list say what is missing.
 */
export function FlowForm({
  environment,
  flow,
  onSaved,
  onCancel,
}: {
  environment: EnvironmentKey;
  /** The flow to change; absent for a new one. */
  flow?: Flow | undefined;
  onSaved: (name: string) => void;
  onCancel: () => void;
}) {
  const { t, language } = useI18n();
  const ft = useFlowsText();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  // The form opens on its heading, so that a keyboard or screen reader user lands in it.
  const heading = useFocusOnOpen<HTMLHeadingElement>();
  const formatField = useRef<HTMLTextAreaElement>(null);
  const { partners, nameOf } = usePartners(environment);
  const mappings = useQuery({ queryKey: ["mappings"], queryFn: () => api.listMappings() });
  const endpoints = useQuery({
    queryKey: ["endpoints", environment],
    queryFn: () => api.listEndpoints({ params: { environment } }),
  });
  const [draft, setDraft] = useState<FlowDraft>(() => flowDraft(flow));
  const keep = useFormGuard(draft);
  const { record, changed, onRefused } = useRecord(flow, {
    held: draft,
    heldOf: flowDraft,
    read: async () => {
      // With what the flow may now name: a version just published, an endpoint just made. Without
      // them, the form shows their ids, and refuses nothing.
      const [{ items }] = await Promise.all([
        queryClient.fetchQuery({
          queryKey: ["flows", environment],
          queryFn: () => api.listFlows({ params: { environment } }),
        }),
        queryClient.invalidateQueries({ queryKey: ["mappings"] }),
        queryClient.invalidateQueries({ queryKey: ["endpoints", environment] }),
      ]);
      return items.find(({ id: of }) => of === flow?.id);
    },
    take: setDraft,
  });
  /** Whether the recipient was typed: until then, it is the identifier of the partner chosen. */
  const [addressed, setAddressed] = useState(flow !== undefined);
  const [problem, setProblem] = useState<{ readonly reason: FormatProblem } | undefined>();
  const change = (patch: Partial<FlowDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const field = (key: Exclude<keyof FlowDraft, "mappings">) => ({
    id: `${id}-${key}`,
    value: draft[key],
    onChange: (event: { target: { value: string } }) => change({ [key]: event.target.value }),
  });
  useEffect(() => {
    if (problem !== undefined) formatField.current?.focus();
  }, [problem]);

  const save = useMutation({
    mutationFn: async (settings: Flow["settings"]) => {
      if (record === undefined) {
        return api.createFlow({
          params: { environment },
          body: {
            ...flowFields(draft),
            partnerId: draft.partnerId,
            direction: draft.direction,
            messageType: draft.messageType.trim(),
            messageVersion: draft.messageVersion.trim(),
            associationCode: draft.associationCode.trim(),
            settings,
          },
        });
      }
      const changes = changesOf(record, { ...flowFields(draft), settings });
      if (changes === undefined) return record;
      return api.updateFlow({
        params: { environment, id: record.id },
        body: { ...changes, expectedUpdatedAt: record.updatedAt },
      });
    },
    onError: (error) => onRefused(error),
    onSuccess: () => {
      keep(draft);
      return queryClient.invalidateQueries({ queryKey: ["flows", environment] });
    },
  });
  const read = flowSettings(draft, record?.settings ?? {});
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setProblem("problem" in read ? { reason: read.problem } : undefined);
    // Given to this call: a form closed meanwhile no longer acts on the page.
    if ("settings" in read) {
      save.mutate(read.settings, { onSuccess: (done) => onSaved(done.name) });
    }
  };
  const nameOfEndpoint = (of: string) => endpoints.data?.items.find((e) => e.id === of)?.name;
  const needs =
    "problem" in read
      ? []
      : needsOf(
          {
            ...flowFields(draft),
            environment,
            direction: draft.direction,
            messageVersion: draft.messageVersion.trim(),
            settings: read.settings,
          },
          nameOfEndpoint,
        );
  // The partner, the direction and the message never change: those fields are not named here.
  const labelOf = (field: keyof FlowDraft): string => {
    switch (field) {
      case "name":
        return t("flows.column.name");
      case "validation":
        return t("flows.field.validation");
      case "acknowledgement":
        return t("flows.field.acknowledgement");
      case "acknowledgementEndpoint":
        return ft("flowForm.acknowledgements");
      case "sourceEndpointId":
        return t("flows.field.source");
      case "destinationEndpointId":
        return t("flows.field.destination");
      case "mappings":
        return ft("flowForm.chain");
      case "format":
        return ft("flowForm.format");
      default:
        return ft("flowForm.envelope");
    }
  };
  const textOf = (field: keyof FlowDraft, now: FlowDraft): string => {
    switch (field) {
      case "validation":
        return t(`flows.validation.${now.validation}`);
      case "acknowledgement":
        return t(`flows.acknowledgement.${now.acknowledgement}`);
      case "sourceEndpointId":
      case "destinationEndpointId":
        return now[field] === ""
          ? t("flows.noEndpoint")
          : (nameOfEndpoint(now[field]) ?? now[field]);
      case "mappings":
        return now.mappings
          .map(({ mappingId, version }) => {
            const mapping = mappings.data?.items.find(({ id: of }) => of === mappingId);
            return `${mapping?.name ?? mappingId} v${version}`;
          })
          .join(", ");
      default:
        return canonical(now[field]);
    }
  };
  const endpointOptions = (chosen: string) => (
    <>
      <option value="">{t("flows.noEndpoint")}</option>
      {/* One the flow has and the list does not is shown, as it is what would be saved. */}
      {chosen !== "" && endpoints.data?.items.some(({ id: of }) => of === chosen) === false && (
        <option value={chosen}>{chosen}</option>
      )}
      {endpoints.data?.items.map((endpoint) => (
        <option key={endpoint.id} value={endpoint.id}>
          {endpoint.name}
        </option>
      ))}
    </>
  );
  /** The partner's identifier is the recipient of what is sent to it, unless one was typed. */
  const choosePartner = (partnerId: string) => {
    const identifier = partners.data?.items.find(({ id: of }) => of === partnerId)?.identifiers[0];
    change({
      partnerId,
      ...(addressed
        ? {}
        : {
            recipientId: identifier?.value ?? "",
            recipientQualifier: identifier?.qualifier ?? "14",
          }),
    });
  };

  return (
    <form onSubmit={submit} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
        {flow === undefined ? t("flows.new") : ft("flowForm.edit", { name: flow.name })}
      </h2>
      {flow !== undefined && (
        <p>
          {ft("flowForm.fixed", {
            partner: nameOf(flow.partnerId),
            direction: t(`flows.direction.${flow.direction}`),
            message: [flow.messageType, flow.messageVersion, flow.associationCode]
              .filter((part) => part !== "")
              .join(" "),
          })}
        </p>
      )}
      {/* A list that did not come is said: its empty menu would look like there is nothing. */}
      {partners.isError && <ProblemMessage error={partners.error} message="partners.error" />}
      {endpoints.isError && <ProblemMessage error={endpoints.error} message="endpoints.error" />}
      {mappings.isError && <ProblemMessage error={mappings.error} message="replay.mappingsError" />}
      <label htmlFor={`${id}-name`}>{t("flows.column.name")}</label>
      <input {...field("name")} required maxLength={200} />
      {flow === undefined && (
        <>
          <label htmlFor={`${id}-partnerId`}>{t("flows.column.partner")}</label>
          <select
            {...field("partnerId")}
            required
            onChange={(event) => choosePartner(event.target.value)}
          >
            <option value="">{t("flows.choosePartner")}</option>
            {partners.data?.items.map((partner) => (
              <option key={partner.id} value={partner.id}>
                {partner.name}
              </option>
            ))}
          </select>
          <label htmlFor={`${id}-direction`}>{t("flows.field.direction")}</label>
          <select {...field("direction")}>
            <option value="inbound">{t("flows.direction.inbound")}</option>
            <option value="outbound">{t("flows.direction.outbound")}</option>
          </select>
          <label htmlFor={`${id}-messageType`}>{t("flows.field.messageType")}</label>
          <input
            {...field("messageType")}
            required
            pattern="[A-Z0-9]{1,6}"
            list={`${id}-types`}
            aria-describedby={`${id}-type-hint`}
          />
          <datalist id={`${id}-types`}>
            {NAMED_MESSAGE_TYPES.filter((type) => type !== "CONTRL").map((type) => (
              <option key={type} value={type}>
                {messageTypeName(type, language)}
              </option>
            ))}
          </datalist>
          <p id={`${id}-type-hint`} className="hint">
            {t("flows.field.messageTypeHint")}
          </p>
          <label htmlFor={`${id}-messageVersion`}>{t("flows.field.messageVersion")}</label>
          <input {...field("messageVersion")} required maxLength={17} />
          <label htmlFor={`${id}-associationCode`}>{t("flows.field.associationCode")}</label>
          <input {...field("associationCode")} maxLength={35} />
        </>
      )}
      <label htmlFor={`${id}-validation`}>{t("flows.field.validation")}</label>
      <select {...field("validation")}>
        <option value="strict">{t("flows.validation.strict")}</option>
        <option value="lenient">{t("flows.validation.lenient")}</option>
      </select>
      <label htmlFor={`${id}-acknowledgement`}>{t("flows.field.acknowledgement")}</label>
      <select {...field("acknowledgement")}>
        <option value="none">{t("flows.acknowledgement.none")}</option>
        <option value="contrl">{t("flows.acknowledgement.contrl")}</option>
      </select>
      {draft.direction === "inbound" && draft.acknowledgement === "contrl" && (
        <>
          <label htmlFor={`${id}-acknowledgementEndpoint`}>{ft("flowForm.acknowledgements")}</label>
          <select {...field("acknowledgementEndpoint")}>
            <option value="">{ft("flowForm.chooseEndpoint")}</option>
            {/* One the flow has and the list does not is shown, as it is what would be saved. */}
            {draft.acknowledgementEndpoint !== "" &&
              endpoints.data?.items.some((e) => e.name === draft.acknowledgementEndpoint) ===
                false && <option>{draft.acknowledgementEndpoint}</option>}
            {/* The settings name it, where the source and the destination have its id. */}
            {endpoints.data?.items.map((endpoint) => (
              <option key={endpoint.id} value={endpoint.name}>
                {endpoint.name}
              </option>
            ))}
          </select>
        </>
      )}
      <label htmlFor={`${id}-sourceEndpointId`}>{t("flows.field.source")}</label>
      <select {...field("sourceEndpointId")}>{endpointOptions(draft.sourceEndpointId)}</select>
      <label htmlFor={`${id}-destinationEndpointId`}>{t("flows.field.destination")}</label>
      <select {...field("destinationEndpointId")}>
        {endpointOptions(draft.destinationEndpointId)}
      </select>
      <Chain
        steps={draft.mappings}
        mappings={mappings.data?.items ?? []}
        onChange={(steps) => change({ mappings: steps })}
      />
      <label htmlFor={`${id}-format`}>{ft("flowForm.format")}</label>
      <p id={`${id}-format-hint`} className="hint">
        {ft("flowForm.formatHint")}
      </p>
      <textarea
        {...field("format")}
        ref={formatField}
        rows={8}
        spellCheck={false}
        aria-describedby={
          problem === undefined ? `${id}-format-hint` : `${id}-format-hint ${id}-problem`
        }
        {...(problem === undefined ? {} : { "aria-invalid": true })}
      />
      <label htmlFor={`${id}-format-file`}>{ft("flowForm.formatFile")}</label>
      <input
        id={`${id}-format-file`}
        type="file"
        accept=".yaml,.yml,.json"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file !== undefined) void file.text().then((text) => change({ format: text }));
        }}
      />
      {draft.direction === "outbound" && (
        <fieldset>
          <legend>{ft("flowForm.envelope")}</legend>
          <div className="row">
            <label>
              {ft("flowForm.sender")}
              <input {...field("senderId")} maxLength={35} />
            </label>
            <label>
              {ft("flowForm.senderQualifier")}
              <input {...field("senderQualifier")} maxLength={4} />
            </label>
          </div>
          <div className="row">
            <label>
              {ft("flowForm.recipient")}
              <input
                {...field("recipientId")}
                maxLength={35}
                onChange={(event) => {
                  setAddressed(true);
                  change({ recipientId: event.target.value });
                }}
              />
            </label>
            <label>
              {ft("flowForm.recipientQualifier")}
              <input {...field("recipientQualifier")} maxLength={4} />
            </label>
          </div>
          <div className="row">
            <label>
              {ft("flowForm.syntax")}
              <select {...field("syntaxIdentifier")}>
                {["UNOA", "UNOB", "UNOC", "UNOW"].map((level) => (
                  <option key={level}>{level}</option>
                ))}
              </select>
            </label>
            <label>
              {ft("flowForm.syntaxVersion")}
              <select {...field("syntaxVersion")}>
                <option>3</option>
                <option>4</option>
              </select>
            </label>
            <label>
              {ft("flowForm.lineBreak")}
              <select {...field("lineBreak")}>
                <option value="">{ft("flowForm.lineBreak.none")}</option>
                <option value="lf">{ft("flowForm.lineBreak.lf")}</option>
                <option value="crlf">{ft("flowForm.lineBreak.crlf")}</option>
              </select>
            </label>
          </div>
        </fieldset>
      )}
      <FlowNeeds needs={needs} />
      {problem !== undefined && (
        <p role="alert" id={`${id}-problem`}>
          {ft(`flowForm.problem.${problem.reason}`)}
        </p>
      )}
      {save.isError &&
        (changed === undefined ? (
          <ProblemMessage error={save.error} message="flows.saveError" />
        ) : (
          <ChangedSinceNotice changed={changed} labelOf={labelOf} textOf={textOf} />
        ))}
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
