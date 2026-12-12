import type { Components } from "@libredi/contracts/api";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useId, useState } from "react";
import {
  type EnvironmentKey,
  useAllowedEnvironments,
  useStartEnvironment,
} from "../EnvironmentSelect.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { localMidnight } from "../local-midnight.ts";
import { PageHeading } from "../PageHeading.tsx";
import { useSession } from "../session.tsx";

type State = Components["schemas"]["Message"]["state"];
const STATES: readonly State[] = [
  "received",
  "duplicate",
  "parsed",
  "validated",
  "mapped",
  "delivered",
  "acknowledged",
  "failed",
];

interface Filters {
  readonly environment: EnvironmentKey;
  readonly state: State | "";
  readonly partnerId: string;
  /** Dates of <input type="date">, YYYY-MM-DD: days of the operator's time zone. */
  readonly from: string;
  readonly to: string;
  readonly q: string;
}

const EMPTY: Filters = { environment: "test", state: "", partnerId: "", from: "", to: "", q: "" };
const PAGE_SIZE = "50";

/** The query of the api for these filters: empty fields are left out. */
function query(filters: Filters, cursor: string | undefined) {
  return {
    environment: filters.environment,
    limit: PAGE_SIZE,
    ...(filters.state === "" ? {} : { state: filters.state }),
    ...(filters.partnerId.trim() === "" ? {} : { partnerId: filters.partnerId.trim() }),
    ...(filters.from === "" ? {} : { receivedFrom: localMidnight(filters.from) }),
    ...(filters.to === "" ? {} : { receivedTo: localMidnight(filters.to) }),
    ...(filters.q.trim() === "" ? {} : { q: filters.q.trim() }),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export function MessagesPage() {
  const { t, language } = useI18n();
  const { api } = useSession();
  const id = useId();
  // The token's environments only (#274): test first when it has it.
  const environments = useAllowedEnvironments();
  const start: Filters = { ...EMPTY, environment: useStartEnvironment("test") };
  const [draft, setDraft] = useState<Filters>(start);
  const [filters, setFilters] = useState<Filters>(start);
  const messages = useInfiniteQuery({
    queryKey: ["messages", filters],
    queryFn: ({ pageParam }) => api.listMessages({ query: query(filters, pageParam) }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium" });
  const sizes = new Intl.NumberFormat(language, {
    style: "unit",
    unit: "byte",
    unitDisplay: "narrow",
  });
  const items = messages.data?.pages.flatMap((page) => page.items) ?? [];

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
      <PageHeading title="messages.title" />
      <form onSubmit={submit} aria-labelledby={`${id}-filters`} className="filters">
        <h2 id={`${id}-filters`}>{t("messages.filters")}</h2>
        <label htmlFor={`${id}-environment`}>{t("messages.environment")}</label>
        <select {...field("environment")}>
          {environments.map((key) => (
            <option key={key} value={key}>
              {t(`environment.${key}`)}
            </option>
          ))}
        </select>
        <label htmlFor={`${id}-state`}>{t("messages.state")}</label>
        <select {...field("state")}>
          <option value="">{t("messages.state.any")}</option>
          {STATES.map((state) => (
            <option key={state} value={state}>
              {t(`state.${state}`)}
            </option>
          ))}
        </select>
        <label htmlFor={`${id}-partnerId`}>{t("messages.partner")}</label>
        <input {...field("partnerId")} maxLength={64} />
        <label htmlFor={`${id}-from`}>{t("messages.from")}</label>
        <input type="date" {...field("from")} />
        <label htmlFor={`${id}-to`}>{t("messages.to")}</label>
        <input type="date" {...field("to")} />
        <label htmlFor={`${id}-q`}>{t("messages.search")}</label>
        <input type="search" {...field("q")} maxLength={200} />
        <button type="submit">{t("messages.apply")}</button>
      </form>

      {messages.isPending ? (
        <p role="status">{t("messages.loading")}</p>
      ) : messages.isError ? (
        <p role="alert">{t("messages.error")}</p>
      ) : items.length === 0 ? (
        <p role="status">{t("messages.empty")}</p>
      ) : (
        <>
          <p role="status">{t("messages.count", { count: String(items.length) })}</p>
          <table>
            <caption className="visually-hidden">{t("messages.title")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("messages.column.received")}</th>
                <th scope="col">{t("messages.column.file")}</th>
                <th scope="col">{t("messages.column.partner")}</th>
                <th scope="col">{t("messages.column.state")}</th>
                <th scope="col">{t("messages.column.size")}</th>
                <th scope="col">{t("messages.column.id")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((message) => (
                <tr key={message.id}>
                  <td>{dates.format(new Date(message.receivedAt))}</td>
                  <th scope="row">
                    <Link to="/messages/$id" params={{ id: message.id }}>
                      {message.fileName ?? t("messages.noFileName")}
                    </Link>
                  </th>
                  <td>{message.partnerId ?? t("messages.noPartner")}</td>
                  <td>{t(`state.${message.state}`)}</td>
                  <td>{sizes.format(message.size)}</td>
                  <td>
                    <code>{message.id}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {messages.hasNextPage && (
            <button
              type="button"
              disabled={messages.isFetchingNextPage}
              onClick={() => void messages.fetchNextPage()}
            >
              {t("messages.loadMore")}
            </button>
          )}
        </>
      )}
    </section>
  );
}
