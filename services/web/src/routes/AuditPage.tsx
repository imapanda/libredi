import type { Components } from "@libredi/contracts/api";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useId, useState } from "react";
import { ENVIRONMENTS } from "../EnvironmentSelect.tsx";
import { BusyButton, useFocusNext } from "../focus.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage, StaleNotice } from "../ProblemMessage.tsx";
import { useSession } from "../session.tsx";

type Action = Components["schemas"]["AuditAction"];
type Via = Components["schemas"]["AuditVia"];
type Entry = Components["schemas"]["AuditEntry"];

/** Every action of the contract: one that the filter lacks is a type error here. */
const EVERY_ACTION: Readonly<Record<Action, true>> = {
  "token.create": true,
  "token.revoke": true,
  "token.rotate": true,
  "partner.create": true,
  "partner.update": true,
  "partner.numbering": true,
  "endpoint.create": true,
  "endpoint.update": true,
  "endpoint.test": true,
  "endpoint-secret.set": true,
  "endpoint-secret.delete": true,
  "certificate.add": true,
  "certificate.promote": true,
  "certificate.delete": true,
  "mapping.create": true,
  "mapping.run": true,
  "mapping-version.create": true,
  "flow.create": true,
  "flow.update": true,
  "flow.promote": true,
  "alert-settings.save": true,
  "alert-settings.test": true,
  "sample.validate": true,
  "mcp.call": true,
  "message.replay": true,
  "message.resend-acknowledgement": true,
  "message.receive": true,
  "message.bulk-replay": true,
  "alert.acknowledge": true,
  "message.refused": true,
  "specification.ingest": true,
  "specification.read": true,
  "specification.delete": true,
};
export const AUDIT_ACTIONS = Object.keys(EVERY_ACTION) as Action[];
const VIAS: readonly Via[] = ["console", "api", "mcp"];

interface Filters {
  readonly action: Action | "";
  readonly environment: string;
  readonly via: Via | "";
  readonly tokenId: string;
}
const EMPTY: Filters = { action: "", environment: "", via: "", tokenId: "" };

function query(filters: Filters, cursor: string | undefined) {
  return {
    limit: "50",
    ...(filters.action === "" ? {} : { action: filters.action }),
    ...(filters.environment === "" ? {} : { environment: filters.environment }),
    ...(filters.via === "" ? {} : { via: filters.via }),
    ...(filters.tokenId.trim() === "" ? {} : { tokenId: filters.tokenId.trim() }),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

/** The facts of an entry, one `name: value` per line; lists joined, nested objects flattened. */
export function detailLines(details: Entry["details"], prefix = ""): string[] {
  return Object.entries(details).flatMap(([name, value]) => {
    const key = prefix === "" ? name : `${prefix}.${name}`;
    if (Array.isArray(value)) return [`${key}: ${value.map(String).join(", ")}`];
    if (value !== null && typeof value === "object") {
      return detailLines(value as Entry["details"], key);
    }
    return [`${key}: ${value === null ? "—" : String(value)}`];
  });
}

/** Who changed what, when: administrators only, like the api route. */
export function AuditPage() {
  const { t, language } = useI18n();
  const { api } = useSession();
  const id = useId();
  const focusNext = useFocusNext();
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const entries = useInfiniteQuery({
    queryKey: ["audit", filters],
    queryFn: ({ pageParam }) => api.listAuditEntries({ query: query(filters, pageParam) }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  // Who acted, by name: tokens are revoked, never deleted, so every entry's token is there.
  const tokens = useQuery({ queryKey: ["tokens"], queryFn: () => api.listTokens() });
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium" });
  const items = entries.data?.pages.flatMap((page) => page.items) ?? [];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setFilters(draft);
  };
  const field = <K extends keyof Filters>(key: K) => ({
    id: `${id}-${key}`,
    value: draft[key],
    onChange: (event: { target: { value: string } }) =>
      setDraft((current) => ({ ...current, [key]: event.target.value })),
  });

  return (
    <section>
      <PageHeading title="audit.title" />
      <p className="hint">{t("audit.hint")}</p>
      <form onSubmit={submit} aria-labelledby={`${id}-filters`} className="filters">
        <h2 id={`${id}-filters`}>{t("messages.filters")}</h2>
        <div className="field">
          <label htmlFor={`${id}-action`}>{t("audit.column.action")}</label>
          <select {...field("action")}>
            <option value="">{t("audit.any")}</option>
            {AUDIT_ACTIONS.map((action) => (
              <option key={action} value={action}>
                {t(`audit.action.${action}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-environment`}>{t("messages.environment")}</label>
          <select {...field("environment")}>
            <option value="">{t("audit.any")}</option>
            {ENVIRONMENTS.map((key) => (
              <option key={key} value={key}>
                {t(`environment.${key}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-via`}>{t("audit.column.via")}</label>
          <select {...field("via")}>
            <option value="">{t("audit.any")}</option>
            {VIAS.map((via) => (
              <option key={via} value={via}>
                {t(`audit.via.${via}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-tokenId`}>{t("audit.actor")}</label>
          <select {...field("tokenId")}>
            <option value="">{t("audit.any")}</option>
            {tokens.data?.items.map((token) => (
              <option key={token.id} value={token.id}>
                {token.revokedAt === null
                  ? t("audit.actorName", { name: token.name, role: t(`role.${token.role}`) })
                  : t("audit.actorRevoked", { name: token.name, role: t(`role.${token.role}`) })}
              </option>
            ))}
          </select>
        </div>
        <button type="submit">{t("messages.apply")}</button>
      </form>

      <StaleNotice query={entries} />
      {entries.isPending ? (
        <p role="status">{t("audit.loading")}</p>
      ) : entries.data === undefined ? (
        <ProblemMessage error={entries.error} message="audit.error" />
      ) : items.length === 0 ? (
        <p role="status">{t("audit.empty")}</p>
      ) : (
        <>
          <p role="status" id={`${id}-count`} tabIndex={-1}>
            {t("audit.count", { count: items.length })}
          </p>
          <table>
            <caption className="visually-hidden">{t("audit.title")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("audit.column.at")}</th>
                <th scope="col">{t("audit.column.who")}</th>
                <th scope="col">{t("audit.column.via")}</th>
                <th scope="col">{t("audit.column.action")}</th>
                <th scope="col">{t("messages.environment")}</th>
                <th scope="col">{t("audit.column.target")}</th>
                <th scope="col">{t("audit.column.outcome")}</th>
                <th scope="col">{t("audit.column.details")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((entry) => (
                <tr key={entry.id} className={entry.outcome === "success" ? undefined : "changed"}>
                  <td>{dates.format(new Date(entry.at))}</td>
                  <th scope="row">
                    {entry.tokenName} <span className="hint">({t(`role.${entry.role}`)})</span>
                  </th>
                  <td>{t(`audit.via.${entry.via}`)}</td>
                  <td>{t(`audit.action.${entry.action}`)}</td>
                  <td>
                    {entry.environment === null
                      ? "—"
                      : ENVIRONMENTS.includes(entry.environment as "test")
                        ? t(`environment.${entry.environment as "test" | "production"}`)
                        : entry.environment}
                  </td>
                  <td>
                    {entry.targetType}{" "}
                    {entry.targetType === "message" ? (
                      // The message the entry is about, one click away.
                      <Link to="/messages/$id" params={{ id: entry.targetId }}>
                        <code>{entry.targetId}</code>
                      </Link>
                    ) : (
                      <code>{entry.targetId}</code>
                    )}
                  </td>
                  <td>{t(`audit.outcome.${entry.outcome}`)}</td>
                  <td>
                    <ul className="plain facts">
                      {detailLines(entry.details).map((line) => (
                        <li key={line}>
                          <code>{line}</code>
                        </li>
                      ))}
                    </ul>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {entries.hasNextPage && (
            <BusyButton
              busy={entries.isFetchingNextPage}
              onClick={() => {
                // With the last page, the button goes: the focus goes to the count.
                void entries.fetchNextPage().then((after) => {
                  if (!after.hasNextPage) focusNext(`${id}-count`);
                });
              }}
            >
              {t("messages.loadMore")}
            </BusyButton>
          )}
        </>
      )}
    </section>
  );
}
