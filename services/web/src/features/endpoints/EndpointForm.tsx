import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { ChangedSinceNotice, useRecord } from "../../changed-since.tsx";
import { changesOf } from "../../changes.ts";
import type { EnvironmentKey } from "../../EnvironmentSelect.tsx";
import { BusyButton, useFocusNext, useFocusOnOpen } from "../../focus.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { ProblemMessage } from "../../ProblemMessage.tsx";
import { useSession } from "../../session.tsx";
import { useFormGuard } from "../../unsaved.ts";
import { useEndpointsText } from "./messages.ts";
import {
  draftOf,
  type EndpointKind,
  emptyRow,
  KNOWN_SETTINGS,
  type KnownSetting,
  looksSecret,
  missingForTest,
  ROW_TYPES,
  type Row,
  type RowType,
  SECRET_FIELD,
  SECRET_SOURCES,
  type SecretSource,
  type Settings,
  type SettingsDraft,
  type SettingsProblem,
  settingsOf,
  shownValue,
  storedSecrets,
} from "./settings.ts";

type Endpoint = Components["schemas"]["Endpoint"];

const KINDS = Object.keys(KNOWN_SETTINGS) as EndpointKind[];

/** What the name of a secret looks like, so that a password pasted in its place is refused. */
const NAME_PATTERNS: Readonly<Record<SecretSource, string>> = {
  stored: SECRET_FIELD,
  env: "[A-Za-z_][A-Za-z0-9_.\\-]*",
  file: "/.+",
};

/** What the connection test still needs, in words; nothing when it has everything. */
export function MissingForTest({ kind, settings }: { kind: EndpointKind; settings: Settings }) {
  const { language } = useI18n();
  const et = useEndpointsText();
  const missing = missingForTest(kind, settings);
  if (missing.length === 0) return null;
  const either = new Intl.ListFormat(language, { type: "disjunction" });
  const all = new Intl.ListFormat(language, { type: "conjunction" });
  return (
    <p className="hint">
      {et("endpointForm.missing", { settings: all.format(missing.map((g) => either.format(g))) })}
    </p>
  );
}

/** What ties a control to the problem of its setting, whose text is the element of this id. */
const problemProps = (problemId: string | undefined) =>
  problemId === undefined ? {} : { "aria-invalid": true, "aria-describedby": problemId };

/** Where a secret is, and its name there: never its value. */
function SecretFields({
  row,
  stored,
  optional,
  problemId,
  onChange,
}: {
  row: Row | undefined;
  /** The fields already stored for this endpoint, offered as it is typed. */
  stored: readonly string[];
  /** Whether the setting may be left out: a row added by hand is removed instead. */
  optional?: { readonly name: string };
  problemId: string | undefined;
  onChange: (row: Row | undefined) => void;
}) {
  const et = useEndpointsText();
  const id = useId();
  const base = row ?? emptyRow(optional?.name, "secret");
  const choose = (source: string) => {
    if (source === "") return onChange(undefined);
    // The field of a sealed secret is usually named as the setting.
    const named = source === "stored" && new RegExp(`^${SECRET_FIELD}$`).test(base.name);
    onChange({ ...base, source: source as SecretSource, value: named ? base.name : "" });
  };
  return (
    <>
      <label>
        {et("endpointForm.secret.where")}
        <select
          value={row === undefined ? "" : row.source}
          onChange={(event) => choose(event.target.value)}
        >
          {optional !== undefined && <option value="">{et("endpointForm.secret.unset")}</option>}
          {SECRET_SOURCES.map((source) => (
            <option key={source} value={source}>
              {et(`endpointForm.secret.source.${source}`)}
            </option>
          ))}
        </select>
      </label>
      {row !== undefined && (
        <label>
          {et(`endpointForm.secret.name.${row.source}`)}
          <input
            required
            pattern={NAME_PATTERNS[row.source]}
            title={et(`endpointForm.secret.format.${row.source}`)}
            {...problemProps(problemId)}
            maxLength={row.source === "stored" ? 32 : 1024}
            autoComplete="off"
            spellCheck={false}
            {...(row.source === "stored" ? { list: `${id}-stored` } : {})}
            value={row.value}
            onChange={(event) => onChange({ ...row, value: event.target.value })}
          />
        </label>
      )}
      {row?.source === "stored" && (
        <datalist id={`${id}-stored`}>
          {stored.map((field) => (
            <option key={field} value={field} />
          ))}
        </datalist>
      )}
    </>
  );
}

/** A setting the kind is known to take: its own label, and one control of its type. */
function KnownField({
  setting,
  row,
  stored,
  problemId,
  onChange,
}: {
  setting: KnownSetting;
  row: Row | undefined;
  stored: readonly string[];
  problemId: string | undefined;
  onChange: (row: Row | undefined) => void;
}) {
  const et = useEndpointsText();
  const id = useId();
  const { name } = setting;
  const label = (
    <>
      {et(`endpointForm.known.${name}`)} <code>{name}</code>
    </>
  );
  const set = (value: string) =>
    onChange(
      value === ""
        ? undefined
        : { ...emptyRow(name, setting.type === "number" ? "number" : "text"), value },
    );
  if (setting.type === "secret") {
    return (
      <fieldset>
        <legend>{label}</legend>
        <div className="row">
          <SecretFields
            row={row}
            stored={stored}
            optional={{ name }}
            problemId={problemId}
            onChange={onChange}
          />
        </div>
      </fieldset>
    );
  }
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {setting.type === "choice" ? (
        <select id={id} value={row?.value ?? ""} onChange={(event) => set(event.target.value)}>
          <option value="">
            {et("endpointForm.choice.unset", {
              value: et(`endpointForm.choice.${setting.choices[0]}`),
            })}
          </option>
          {setting.choices.map((choice) => (
            <option key={choice} value={choice}>
              {et(`endpointForm.choice.${choice}`)}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={id}
          {...(setting.type === "number"
            ? { type: "number", min: 1, step: 1, ...(name === "port" ? { max: 65_535 } : {}) }
            : { spellCheck: false })}
          {...problemProps(problemId)}
          value={row?.value ?? ""}
          onChange={(event) => set(event.target.value)}
        />
      )}
    </div>
  );
}

/** A setting of any name: its name, its type and its value. */
function OtherField({
  row,
  number,
  stored,
  problem,
  onChange,
  onRemove,
}: {
  row: Row;
  /** Its place, from 1: what names it until it has a name. */
  number: number;
  stored: readonly string[];
  problem: { readonly id: string; readonly reason: SettingsProblem["reason"] } | undefined;
  onChange: (row: Row) => void;
  onRemove: () => void;
}) {
  const et = useEndpointsText();
  const id = useId();
  const value = (event: { target: { value: string } }) =>
    onChange({ ...row, value: event.target.value });
  // The problem is in the name when there is none or when it is another's, else in the value.
  const ofName = problem?.reason === "noName" || problem?.reason === "twice";
  const nameProblem = ofName ? problem?.id : undefined;
  const valueProblem = ofName ? undefined : problem?.id;
  const label = row.name.trim() || et("endpointForm.other.row", { number: String(number) });
  return (
    <fieldset className="row">
      <legend className="visually-hidden">{label}</legend>
      <label>
        {et("endpointForm.other.name")}
        <input
          data-row-name
          {...problemProps(nameProblem)}
          value={row.name}
          spellCheck={false}
          onChange={(event) => onChange({ ...row, name: event.target.value })}
        />
      </label>
      <label>
        {et("endpointForm.other.type")}
        <select
          value={row.type}
          onChange={(event) => {
            const type = event.target.value as RowType;
            // What was typed as a value is not the name of a secret, nor a yes or a no.
            const reset = type === "secret" || type === "boolean" || row.type === "secret";
            const blank = type === "boolean" ? "true" : "";
            const unread = type === "number" && Number.isNaN(Number(row.value));
            onChange({ ...row, type, value: reset || unread ? blank : row.value });
          }}
        >
          {ROW_TYPES.map((type) => (
            <option key={type} value={type}>
              {et(`endpointForm.type.${type}`)}
            </option>
          ))}
        </select>
      </label>
      {row.type === "secret" ? (
        <SecretFields
          row={row}
          stored={stored}
          problemId={valueProblem}
          onChange={(next) => next !== undefined && onChange(next)}
        />
      ) : (
        <div className="field">
          <label htmlFor={`${id}-value`}>{et("endpointForm.other.value")}</label>
          {row.type === "boolean" ? (
            <select id={`${id}-value`} value={row.value} onChange={value}>
              <option value="true">{et("endpointForm.yes")}</option>
              <option value="false">{et("endpointForm.no")}</option>
            </select>
          ) : row.type === "json" ? (
            <textarea
              id={`${id}-value`}
              rows={3}
              spellCheck={false}
              value={row.value}
              onChange={value}
            />
          ) : (
            <input
              id={`${id}-value`}
              {...(row.type === "number"
                ? { type: "number", step: "any" }
                : {
                    // Hidden under the same names as in the list of the endpoints.
                    type: looksSecret(row.name) ? "password" : "text",
                    spellCheck: false,
                    autoComplete: looksSecret(row.name) ? "new-password" : "off",
                  })}
              {...problemProps(valueProblem)}
              value={row.value}
              onChange={value}
            />
          )}
        </div>
      )}
      <button
        type="button"
        aria-label={et("endpointForm.other.removeLabel", { name: label })}
        onClick={onRemove}
      >
        {et("endpointForm.other.remove")}
      </button>
    </fieldset>
  );
}

/** The fields of the form, each known setting being one: two people may change two of them. */
const KNOWN = "known.";
interface FormFields {
  readonly name: string;
  readonly enabled: boolean;
  readonly others: readonly Row[];
  readonly [known: `known.${string}`]: Row;
}
const formFields = (name: string, enabled: boolean, draft: SettingsDraft): FormFields => ({
  name,
  enabled,
  others: draft.others,
  ...Object.fromEntries(
    Object.entries(draft.known).map(([setting, row]) => [`${KNOWN}${setting}`, row]),
  ),
});

/**
 * Creates an endpoint, or changes one: its name, its settings and whether it is enabled. Each
 * setting is sent in the type the connectors decode (#587): a port as a number, a password as the
 * reference of a secret, never its value.
 */
export function EndpointForm({
  environment,
  endpoint,
  onSaved,
  onCancel,
}: {
  environment: EnvironmentKey;
  /** The endpoint to change; absent for a new one. */
  endpoint?: Endpoint | undefined;
  /** Once saved: with the fields its settings name among the sealed secrets, not stored yet. */
  onSaved: (endpoint: Endpoint, toStore: readonly string[]) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const et = useEndpointsText();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  // The form opens on its heading, so that a keyboard or screen reader user lands in it.
  const heading = useFocusOnOpen<HTMLHeadingElement>();
  const partners = useQuery({
    queryKey: ["partners", environment],
    queryFn: () => api.listPartners({ params: { environment } }),
  });
  const secrets = useQuery({
    queryKey: ["endpoint-secrets", environment, endpoint?.id],
    queryFn: () => api.listEndpointSecrets({ params: { environment, id: endpoint?.id ?? "" } }),
    enabled: endpoint !== undefined,
  });
  const stored = secrets.data?.items.map((secret) => secret.field) ?? [];
  const [name, setName] = useState(endpoint?.name ?? "");
  const [kind, setKind] = useState<EndpointKind>(endpoint?.kind ?? "sftp-remote");
  const [partnerId, setPartnerId] = useState("");
  const [enabled, setEnabled] = useState(endpoint?.enabled ?? true);
  const [draft, setDraft] = useState<SettingsDraft>(() => draftOf(kind, endpoint?.settings ?? {}));
  const [problem, setProblem] = useState<SettingsProblem | undefined>(undefined);

  const held = { name, kind, partnerId, enabled, draft };
  const keep = useFormGuard(held);
  const { record, changed, onRefused } = useRecord(endpoint, {
    held: formFields(name, enabled, draft),
    heldOf: (of) =>
      formFields(of?.name ?? "", of?.enabled ?? true, draftOf(kind, of?.settings ?? {})),
    read: async () => {
      const { items } = await queryClient.fetchQuery({
        queryKey: ["endpoints", environment],
        queryFn: () => api.listEndpoints({ params: { environment } }),
      });
      return items.find(({ id: of }) => of === endpoint?.id);
    },
    take: (next) => {
      setName(next.name);
      setEnabled(next.enabled);
      const known = Object.entries(next).flatMap(([field, row]) =>
        field.startsWith(KNOWN) ? [[field.slice(KNOWN.length), row]] : [],
      );
      setDraft({ others: next.others, known: Object.fromEntries(known) });
    },
  });

  const form = useRef<HTMLFormElement>(null);
  const focusNext = useFocusNext();
  // The focus goes to the control of the problem, which is read with it.
  useEffect(() => {
    if (problem !== undefined)
      form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [problem]);
  // A setting just added takes the focus; its row is there once the page is rendered.
  const [added, setAdded] = useState(0);
  useEffect(() => {
    if (added > 0)
      [...(form.current?.querySelectorAll<HTMLElement>("[data-row-name]") ?? [])].at(-1)?.focus();
  }, [added]);

  const save = useMutation({
    mutationFn: async (settings: Settings) => {
      if (record === undefined) {
        return api.createEndpoint({
          params: { environment },
          body: {
            name: name.trim(),
            kind,
            partnerId: partnerId === "" ? null : partnerId,
            settings,
          },
        });
      }
      const changes = changesOf(record, { name: name.trim(), settings, enabled });
      if (changes === undefined) return record;
      return api.updateEndpoint({
        params: { environment, id: record.id },
        body: { ...changes, expectedUpdatedAt: record.updatedAt },
      });
    },
    onError: (error) => onRefused(error),
    onSuccess: () => {
      keep(held);
      return queryClient.invalidateQueries({ queryKey: ["endpoints", environment] });
    },
  });
  const done = (saved: Endpoint) => {
    // Without the list of the stored secrets, nothing is said about them.
    const known = endpoint === undefined || secrets.isSuccess;
    const named = known ? storedSecrets(saved.settings) : [];
    onSaved(
      saved,
      [...new Set(named)].filter((field) => !stored.includes(field)),
    );
  };

  const read = settingsOf(kind, draft);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setProblem("problem" in read ? read.problem : undefined);
    // Given to this call: a form closed meanwhile no longer acts on the page.
    if ("settings" in read) save.mutate(read.settings, { onSuccess: done });
  };
  const setOther = (index: number, row: Row) =>
    setDraft((current) => ({
      ...current,
      others: current.others.map((other, i) => (i === index ? row : other)),
    }));
  const partnerName = (of: string | null) =>
    of === null ? t("endpoints.erp") : (partners.data?.items.find((p) => p.id === of)?.name ?? of);

  return (
    <form ref={form} onSubmit={submit} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
        {endpoint === undefined
          ? t("endpoints.new")
          : et("endpointForm.edit", { name: endpoint.name })}
      </h2>
      {endpoint !== undefined && (
        <p>
          {et("endpointForm.fixed", {
            kind: t(`endpoints.kind.${endpoint.kind}`),
            partner: partnerName(endpoint.partnerId),
          })}
        </p>
      )}
      {partners.isError && <ProblemMessage error={partners.error} message="partners.error" />}
      <label htmlFor={`${id}-name`}>{t("endpoints.column.name")}</label>
      <input
        id={`${id}-name`}
        required
        maxLength={200}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      {endpoint === undefined ? (
        <>
          <label htmlFor={`${id}-kind`}>{t("endpoints.column.kind")}</label>
          <select
            id={`${id}-kind`}
            value={kind}
            onChange={(event) => setKind(event.target.value as EndpointKind)}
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
        </>
      ) : (
        <label className="inline">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          {et("endpointForm.enabled")}
        </label>
      )}
      <fieldset>
        <legend>{t("endpoints.column.settings")}</legend>
        <p className="hint">{et("endpointForm.settingsHint")}</p>
        {KNOWN_SETTINGS[kind].map((setting) => (
          <KnownField
            key={setting.name}
            setting={setting}
            row={draft.known[setting.name]}
            stored={stored}
            problemId={problem?.row === setting.name ? `${id}-problem` : undefined}
            onChange={(row) =>
              setDraft((current) => {
                const { [setting.name]: _previous, ...known } = current.known;
                return {
                  ...current,
                  known: row === undefined ? known : { ...known, [setting.name]: row },
                };
              })
            }
          />
        ))}
        {"settings" in read && <MissingForTest kind={kind} settings={read.settings} />}
      </fieldset>
      <fieldset>
        <legend>{et("endpointForm.others")}</legend>
        {draft.others.map((row, index) => (
          <OtherField
            key={index}
            row={row}
            number={index + 1}
            stored={stored}
            problem={
              problem?.row === index ? { id: `${id}-problem`, reason: problem.reason } : undefined
            }
            onChange={(next) => setOther(index, next)}
            onRemove={() => {
              // The rows move: a problem is that of a place.
              setProblem(undefined);
              setDraft((current) => ({
                ...current,
                others: current.others.filter((_, i) => i !== index),
              }));
              focusNext(`${id}-add`);
            }}
          />
        ))}
        <button
          id={`${id}-add`}
          type="button"
          className="secondary"
          onClick={() => {
            setDraft((current) => ({ ...current, others: [...current.others, emptyRow()] }));
            setAdded((count) => count + 1);
          }}
        >
          {et("endpointForm.other.add")}
        </button>
      </fieldset>
      {problem !== undefined && (
        <p role="alert" id={`${id}-problem`}>
          {et(`endpointForm.problem.${problem.reason}`, { name: problem.name })}
        </p>
      )}
      {save.isError &&
        (changed === undefined ? (
          <ProblemMessage error={save.error} message="endpoints.saveError" />
        ) : (
          <ChangedSinceNotice
            changed={changed}
            labelOf={(field) =>
              field === "name"
                ? t("endpoints.column.name")
                : field === "enabled"
                  ? t("endpoints.column.status")
                  : field === "others"
                    ? et("endpointForm.others")
                    : field.slice(KNOWN.length)
            }
            textOf={(field, now) => {
              if (field === "name") return now.name;
              if (field === "enabled")
                return t(now.enabled ? "endpoints.enabled" : "endpoints.disabled");
              const rows = field === "others" ? now.others : [now[field]];
              return (
                rows
                  .flatMap((row) => (row === undefined ? [] : [`${row.name}: ${shownValue(row)}`]))
                  .join(", ") || t("changed.none")
              );
            }}
          />
        ))}
      <div className="row">
        <BusyButton type="submit" busy={save.isPending}>
          {t(save.isPending ? "form.saving" : "form.save")}
        </BusyButton>
        {/* Not while it is being saved: it could no longer be stopped, and would not be said. */}
        <BusyButton className="secondary" busy={save.isPending} onClick={onCancel}>
          {t("form.cancel")}
        </BusyButton>
      </div>
    </form>
  );
}
