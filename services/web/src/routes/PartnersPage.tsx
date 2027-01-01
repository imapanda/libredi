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

  return (
    <section>
      <PageHeading title="partners.title" />
      <EnvironmentSelect
        value={environment}
        onChange={(value) => {
          setEditing(undefined);
          setEnvironment(value);
        }}
      />
      <p className="hint">{t("partners.environmentHint")}</p>
      {admin && editing === undefined && (
        <button type="button" onClick={() => setEditing("new")}>
          {t("partners.new")}
        </button>
      )}
      {admin && editing !== undefined && (
        <PartnerForm
          key={editing === "new" ? "new" : editing.id}
          environment={environment}
          partner={editing === "new" ? undefined : editing}
          onDone={() => setEditing(undefined)}
        />
      )}
      {admin && editing !== undefined && editing !== "new" && (
        <PartnerNumbering key={editing.id} environment={environment} partner={editing} />
      )}
      {partners.isPending ? (
        <p role="status">{t("partners.loading")}</p>
      ) : partners.isError ? (
        <ProblemMessage error={partners.error} message="partners.error" />
      ) : partners.data.items.length === 0 ? (
        <p>{t("partners.empty")}</p>
      ) : (
        <table>
          <caption className="visually-hidden">{t("partners.title")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("partners.column.name")}</th>
              <th scope="col">{t("partners.column.identifiers")}</th>
              <th scope="col">{t("partners.column.status")}</th>
              {admin && <th scope="col">{t("partners.column.actions")}</th>}
            </tr>
          </thead>
          <tbody>
            {partners.data.items.map((partner) => (
              <tr key={partner.id}>
                <th scope="row">{partner.name}</th>
                <td>
                  <ul className="plain">
                    {partner.identifiers.map((identifier) => (
                      <li key={`${identifier.scheme}-${identifier.qualifier}-${identifier.value}`}>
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
                      aria-label={t("partners.editLabel", { name: partner.name })}
                      onClick={() => setEditing(partner)}
                    >
                      {t("partners.edit")}
                    </button>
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

function PartnerForm({
  environment,
  partner,
  onDone,
}: {
  environment: EnvironmentKey;
  partner: Partner | undefined;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const [name, setName] = useState(partner?.name ?? "");
  const [active, setActive] = useState(partner?.active ?? true);
  const [identifiers, setIdentifiers] = useState<Identifier[]>(partner?.identifiers ?? []);
  const [invalid, setInvalid] = useState<ReturnType<typeof identifierProblem>>();

  const save = useMutation({
    mutationFn: () =>
      partner === undefined
        ? api.createPartner({ params: { environment }, body: { name: name.trim(), identifiers } })
        : api.updatePartner({
            params: { environment, id: partner.id },
            body: { name: name.trim(), active, identifiers },
          }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["partners"] });
      onDone();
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
    if (problem === undefined) save.mutate();
  };

  return (
    <form onSubmit={submit} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{t(partner === undefined ? "partners.new" : "partners.editTitle")}</h2>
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
              onClick={() => setIdentifiers((current) => current.filter((_, i) => i !== index))}
            >
              {t("partners.identifier.remove")}
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() =>
            setIdentifiers((current) => [...current, { scheme: "gln", qualifier: "14", value: "" }])
          }
        >
          {t("partners.identifier.add")}
        </button>
      </fieldset>
      {invalid !== undefined && <p role="alert">{t(invalid)}</p>}
      {save.isError && <ProblemMessage error={save.error} message="partners.saveError" />}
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
