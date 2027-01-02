import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { ChangedSinceNotice, useRecord } from "../changed-since.tsx";
import { changesOf } from "../changes.ts";
import {
  type EnvironmentKey,
  EnvironmentSelect,
  useStartEnvironment,
} from "../EnvironmentSelect.tsx";
import { BusyButton, useFocusNext, useFocusOnOpen } from "../focus.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { useListFilter } from "../ListFilter.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage, StaleNotice } from "../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../session.tsx";
import { useFormGuard } from "../unsaved.ts";
import { PartnerNumbering } from "./PartnerNumbering.tsx";

type Partner = Components["schemas"]["Partner"];
type Identifier = Components["schemas"]["PartnerIdentifier"];
const SCHEMES: readonly Identifier["scheme"][] = [
  "gln",
  "siret",
  "duns",
  "edifact",
  "x12",
  "other",
];

/** What the filter of the list looks in: the name, the id and the identifiers. */
const partnerText = ({ id, name, identifiers }: Partner) =>
  [name, id, ...identifiers.map(({ value }) => value)].join(" ");

/** Checks the console can make before the api does: the format of the well-known identifiers. */
export function identifierProblem(
  identifier: Identifier,
): "partners.invalid.gln" | "partners.invalid.siret" | undefined {
  if (identifier.scheme === "gln" && !/^\d{13}$/.test(identifier.value))
    return "partners.invalid.gln";
  if (identifier.scheme === "siret" && !/^\d{14}$/.test(identifier.value))
    return "partners.invalid.siret";
  return undefined;
}

export function PartnersPage() {
  const { t } = useI18n();
  const { api } = useSession();
  const admin = roleAllows(useMe().role, "admin");
  const start = useStartEnvironment("test");
  const [environment, setEnvironment] = useState<EnvironmentKey>(start);
  // Each environment has its own partners: their identifiers attribute its files.
  const partners = useQuery({
    queryKey: ["partners", environment],
    queryFn: () => api.listPartners({ params: { environment } }),
  });
  const [editing, setEditing] = useState<Partner | "new" | undefined>();
  const [saved, setSaved] = useState<string | undefined>();
  const id = useId();
  const focusNext = useFocusNext();
  const edit = (what: Partner | "new") => {
    setSaved(undefined);
    setEditing(what);
  };

  const { lines, filter, more, countId } = useListFilter(partners.data?.items, partnerText);

  return (
    <section>
      <PageHeading title="partners.title" />
      <EnvironmentSelect
        value={environment}
        onChange={(value) => {
          setEditing(undefined);
          setSaved(undefined);
          setEnvironment(value);
        }}
      />
      <p className="hint">{t("partners.environmentHint")}</p>
      {admin && editing === undefined && (
        <button type="button" id={`${id}-new`} onClick={() => edit("new")}>
          {t("partners.new")}
        </button>
      )}
      {admin && editing !== undefined && (
        <PartnerForm
          key={editing === "new" ? "new" : editing.id}
          environment={environment}
          partner={editing === "new" ? undefined : editing}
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
      {admin && editing !== undefined && editing !== "new" && (
        // A key of its own: with that of the form beside it, React keeps one of the two on the page.
        <PartnerNumbering
          key={`numbers-${editing.id}`}
          environment={environment}
          partner={editing}
        />
      )}
      {saved !== undefined && (
        <p id={`${id}-saved`} tabIndex={-1}>
          {saved}
        </p>
      )}
      <StaleNotice query={partners} />
      {partners.isPending ? (
        <p role="status">{t("partners.loading")}</p>
      ) : partners.data === undefined ? (
        <ProblemMessage error={partners.error} message="partners.error" />
      ) : partners.data.items.length === 0 ? (
        <p>{t("partners.empty")}</p>
      ) : (
        <>
          {filter}
          <table>
            <caption className="visually-hidden">{t("partners.title")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("partners.column.name")}</th>
                <th scope="col">{t("column.id")}</th>
                <th scope="col">{t("partners.column.identifiers")}</th>
                <th scope="col">{t("partners.column.status")}</th>
                {admin && <th scope="col">{t("partners.column.actions")}</th>}
              </tr>
            </thead>
            <tbody>
              {lines.map((partner) => (
                <tr key={partner.id}>
                  <th scope="row">{partner.name}</th>
                  <td>
                    <code>{partner.id}</code>
                  </td>
                  <td>
                    <ul className="plain">
                      {partner.identifiers.map((identifier) => (
                        <li
                          key={`${identifier.scheme}-${identifier.qualifier}-${identifier.value}`}
                        >
                          {t(`partners.scheme.${identifier.scheme}`)} {identifier.qualifier}{" "}
                          <code>{identifier.value}</code>
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td>{t(partner.active ? "partners.active" : "partners.inactive")}</td>
                  {admin && (
                    <td>
                      <button
                        type="button"
                        id={`${id}-${partner.id}`}
                        aria-label={t("partners.editLabel", { name: partner.name })}
                        // A form being filled is not thrown away by a click in the list.
                        disabled={editing !== undefined}
                        onClick={() => edit(partner)}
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
    </section>
  );
}

const LABELS = {
  name: "partners.column.name",
  active: "partners.column.status",
  identifiers: "partners.column.identifiers",
} as const;

function PartnerForm({
  environment,
  partner,
  onSaved,
  onCancel,
}: {
  environment: EnvironmentKey;
  partner: Partner | undefined;
  onSaved: (name: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const focusNext = useFocusNext();
  // The form opens on its heading, so that a keyboard or screen reader user lands in it.
  const heading = useFocusOnOpen<HTMLHeadingElement>();
  const [name, setName] = useState(partner?.name ?? "");
  const [active, setActive] = useState(partner?.active ?? true);
  const [identifiers, setIdentifiers] = useState<Identifier[]>(partner?.identifiers ?? []);
  const [invalid, setInvalid] = useState<ReturnType<typeof identifierProblem>>();

  const held = { name, active, identifiers };
  const keep = useFormGuard(held);
  const { record, changed, onRefused } = useRecord(partner, {
    held,
    heldOf: (of): typeof held => ({
      name: of?.name ?? "",
      active: of?.active ?? true,
      identifiers: of?.identifiers ?? [],
    }),
    read: async () => {
      const { items } = await queryClient.fetchQuery({
        queryKey: ["partners", environment],
        queryFn: () => api.listPartners({ params: { environment } }),
      });
      return items.find(({ id: of }) => of === partner?.id);
    },
    take: (next) => {
      setName(next.name);
      setActive(next.active);
      setIdentifiers(next.identifiers);
    },
  });

  const save = useMutation({
    mutationFn: async () => {
      if (record === undefined) {
        return api.createPartner({
          params: { environment },
          body: { name: name.trim(), identifiers },
        });
      }
      const changes = changesOf(record, { name: name.trim(), active, identifiers });
      if (changes === undefined) return record;
      return api.updatePartner({
        params: { environment, id: record.id },
        body: { ...changes, expectedUpdatedAt: record.updatedAt },
      });
    },
    onError: (error) => onRefused(error),
    onSuccess: () => {
      keep(held);
      return queryClient.invalidateQueries({ queryKey: ["partners"] });
    },
  });

  const change = (index: number, patch: Partial<Identifier>) =>
    setIdentifiers((current) =>
      current.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const problem = identifiers.map(identifierProblem).find((found) => found !== undefined);
    setInvalid(problem);
    // Given to this call: a form closed meanwhile no longer acts on the page.
    if (problem === undefined) save.mutate(undefined, { onSuccess: (done) => onSaved(done.name) });
  };

  return (
    <form onSubmit={submit} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
        {t(partner === undefined ? "partners.new" : "partners.editTitle")}
      </h2>
      <label htmlFor={`${id}-name`}>{t("partners.column.name")}</label>
      <input
        id={`${id}-name`}
        required
        maxLength={200}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      {partner !== undefined && (
        <label className="inline">
          <input
            type="checkbox"
            checked={active}
            onChange={(event) => setActive(event.target.checked)}
          />
          {t("partners.active")}
        </label>
      )}
      <fieldset>
        <legend>{t("partners.column.identifiers")}</legend>
        {identifiers.map((identifier, index) => (
          <div key={index} className="row">
            <label>
              {t("partners.identifier.scheme")}
              <select
                value={identifier.scheme}
                onChange={(event) =>
                  change(index, { scheme: event.target.value as Identifier["scheme"] })
                }
              >
                {SCHEMES.map((scheme) => (
                  <option key={scheme} value={scheme}>
                    {t(`partners.scheme.${scheme}`)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("partners.identifier.qualifier")}
              <input
                maxLength={4}
                value={identifier.qualifier}
                onChange={(event) => change(index, { qualifier: event.target.value })}
              />
            </label>
            <label>
              {t("partners.identifier.value")}
              <input
                required
                maxLength={35}
                value={identifier.value}
                onChange={(event) => change(index, { value: event.target.value.trim() })}
              />
            </label>
            <button
              type="button"
              aria-label={t("partners.identifier.removeLabel", { value: identifier.value })}
              onClick={() => {
                setIdentifiers((current) => current.filter((_, i) => i !== index));
                focusNext(`${id}-add`);
              }}
            >
              {t("partners.identifier.remove")}
            </button>
          </div>
        ))}
        <button
          type="button"
          className="secondary"
          id={`${id}-add`}
          onClick={() =>
            setIdentifiers((current) => [...current, { scheme: "gln", qualifier: "14", value: "" }])
          }
        >
          {t("partners.identifier.add")}
        </button>
      </fieldset>
      {invalid !== undefined && <p role="alert">{t(invalid)}</p>}
      {save.isError &&
        (changed === undefined ? (
          <ProblemMessage error={save.error} message="partners.saveError" />
        ) : (
          <ChangedSinceNotice
            changed={changed}
            labelOf={(field) => t(LABELS[field])}
            textOf={(field, now) =>
              field === "name"
                ? now.name
                : field === "active"
                  ? t(now.active ? "partners.active" : "partners.inactive")
                  : now.identifiers
                      .map(({ scheme, qualifier, value }) =>
                        [t(`partners.scheme.${scheme}`), qualifier, value]
                          .filter(Boolean)
                          .join(" "),
                      )
                      .join(", ") || t("changed.none")
            }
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
