import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  type EnvironmentKey,
  rememberEnvironment,
  useAllowedEnvironments,
  useStartEnvironment,
} from "../EnvironmentSelect.tsx";
import { BULK_LIMIT, BulkReplayPanel } from "../features/bulk-replay/BulkReplayPanel.tsx";
import { useBulkText } from "../features/bulk-replay/messages.ts";
import { plainError } from "../features/errors/plain.ts";
import { BusyButton, useFocusNext } from "../focus.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { localMidnight } from "../local-midnight.ts";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage, StaleNotice } from "../ProblemMessage.tsx";
import { usePartners } from "../partners.ts";
import {
  MESSAGE_STATES,
  type MessageState,
  messagesSearch,
  rememberMessagesSearch,
} from "../search.ts";
import { useMe, useSession } from "../session.tsx";
import { mayReplay, replaysInBulk } from "./ReplayPanel.tsx";

/** The filters as the form holds them: an empty one is text too. */
interface Filters {
  readonly environment: EnvironmentKey;
  readonly state: MessageState | "";
  readonly partner: string;
  /** Dates of <input type="date">, YYYY-MM-DD: days of the operator's time zone. */
  readonly from: string;
  readonly to: string;
  readonly q: string;
}

const PAGE_SIZE = "50";

/** The query of the api for these filters: empty fields are left out. */
function query(filters: Filters, cursor: string | undefined) {
  return {
    environment: filters.environment,
    limit: PAGE_SIZE,
    ...(filters.state === "" ? {} : { state: filters.state }),
    ...(filters.partner === "" ? {} : { partnerId: filters.partner }),
    ...(filters.from === "" ? {} : { receivedFrom: localMidnight(filters.from) }),
    ...(filters.to === "" ? {} : { receivedTo: localMidnight(filters.to) }),
    ...(filters.q.trim() === "" ? {} : { q: filters.q.trim() }),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

/** Why a failed message failed, in a few words under its state. */
function Why({ error }: { error: { code: string; message: string } }) {
  const { language } = useI18n();
  const plain = plainError(error, language);
  return (
    <span className="why" {...(plain.known ? {} : { lang: "en" })}>
      {plain.text}
    </span>
  );
}

export function MessagesPage() {
  const { t, language } = useI18n();
  const { api } = useSession();
  const id = useId();
  const focusNext = useFocusNext();
  // The token's environments only (#274): test first when it has it.
  const environments = useAllowedEnvironments();
  const preferred = useStartEnvironment("test");
  // The address holds the filters: a reload, a link or the way back from a message keeps them.
  const search = useSearch({ from: "/messages" });
  const navigate = useNavigate();
  const filters = useMemo<Filters>(
    () => ({
      // An address of an environment the token does not have shows the one it has.
      environment: environments.find((key) => key === search.environment) ?? preferred,
      state: search.state ?? "",
      partner: search.partner ?? "",
      from: search.from ?? "",
      to: search.to ?? "",
      q: search.q ?? "",
    }),
    [search, environments, preferred],
  );
  const [draft, setDraft] = useState<Filters>(filters);
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set());
  const [capped, setCapped] = useState(false);
  useEffect(() => {
    setDraft(filters);
    if (search.environment !== undefined) rememberEnvironment(filters.environment);
    // Whatever changed them, the back button included: what was chosen in a list stays in it.
    setSelection(new Set());
    setCapped(false);
    rememberMessagesSearch(messagesSearch({ ...filters }));
  }, [filters, search.environment]);
  const messages = useInfiniteQuery({
    queryKey: ["messages", filters],
    queryFn: ({ pageParam }) => api.listMessages({ query: query(filters, pageParam) }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  // Partners are per environment: those of the filters being chosen, and those of the list.
  const { partners: offered } = usePartners(draft.environment);
  const { nameOf } = usePartners(filters.environment);
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium" });
  const sizes = new Intl.NumberFormat(language, {
    style: "unit",
    unit: "byte",
    unitDisplay: "narrow",
  });
  const items = messages.data?.pages.flatMap((page) => page.items) ?? [];
  const bt = useBulkText();
  const me = useMe();
  // Bulk replay (#124): in the environment of the list, for those who may replay there.
  const replays = mayReplay(me, filters.environment);
  const replayable = items.filter(replaysInBulk);
  const selected = replayable.filter((message) => selection.has(message.id));
  // "All" leaves out those whose replay went through, or is on its way: one may still be ticked.
  const wanted = replayable.filter(({ replay }) => replay == null || replay.state === "failed");
  const most = Math.min(wanted.length, BULK_LIMIT);
  const all = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (all.current !== null) {
      all.current.indeterminate = selected.length > 0 && selected.length < most;
    }
  });
  const toggle = (messageId: string) => {
    setCapped(false);
    // Only the messages still shown and replayable count towards the limit.
    const shown = new Set(replayable.map((message) => message.id));
    setSelection((current) => {
      const next = new Set([...current].filter((id) => shown.has(id)));
      if (next.has(messageId)) next.delete(messageId);
      else if (next.size < BULK_LIMIT) next.add(messageId);
      return next;
    });
  };
  const toggleAll = () => {
    const none = selected.length === most;
    setSelection(new Set(none ? [] : wanted.slice(0, BULK_LIMIT).map((message) => message.id)));
    setCapped(!none && wanted.length > BULK_LIMIT);
  };
  const clear = () => {
    setSelection(new Set());
    setCapped(false);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    clear();
    const next = messagesSearch({ ...draft, q: draft.q.trim() });
    // The same filters again: the person wants the messages received since.
    if (JSON.stringify(next) === JSON.stringify(messagesSearch({ ...filters }))) {
      void messages.refetch();
    } else {
      void navigate({ to: "/messages", search: next });
    }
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
        <div className="field">
          <label htmlFor={`${id}-environment`}>{t("messages.environment")}</label>
          <select
            {...field("environment")}
            onChange={(event) => {
              const environment = event.target.value as EnvironmentKey;
              // A partner of one environment does not exist in the other.
              setDraft((current) => ({ ...current, environment, partner: "" }));
            }}
          >
            {environments.map((key) => (
              <option key={key} value={key}>
                {t(`environment.${key}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-state`}>{t("messages.state")}</label>
          <select {...field("state")}>
            <option value="">{t("messages.state.any")}</option>
            {MESSAGE_STATES.map((state) => (
              <option key={state} value={state}>
                {t(`state.${state}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-partner`}>{t("messages.partner")}</label>
          <select {...field("partner")}>
            <option value="">{t("messages.partner.any")}</option>
            {offered.data?.items.map((partner) => (
              <option key={partner.id} value={partner.id}>
                {partner.name}
              </option>
            ))}
          </select>
        </div>
        {offered.isError && <ProblemMessage error={offered.error} message="partners.error" />}
        <div className="field">
          <label htmlFor={`${id}-from`}>{t("messages.from")}</label>
          <input type="date" {...field("from")} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-to`}>{t("messages.to")}</label>
          <input type="date" {...field("to")} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-q`}>{t("messages.search")}</label>
          <input type="search" {...field("q")} maxLength={200} />
        </div>
        <button type="submit">{t("messages.apply")}</button>
      </form>

      <StaleNotice query={messages} />
      {messages.isPending ? (
        <p role="status">{t("messages.loading")}</p>
      ) : messages.data === undefined ? (
        <p role="alert">{t("messages.error")}</p>
      ) : items.length === 0 ? (
        <p role="status">{t("messages.empty")}</p>
      ) : (
        <>
          <p role="status" id={`${id}-count`} tabIndex={-1}>
            {t("messages.count", { count: items.length })}
          </p>
          <table>
            <caption className="visually-hidden">{t("messages.title")}</caption>
            <thead>
              <tr>
                {replays && (
                  <th scope="col">
                    <span className="visually-hidden">{bt("bulk.column")}</span>
                    <input
                      ref={all}
                      type="checkbox"
                      aria-label={bt("bulk.selectAll")}
                      disabled={wanted.length === 0}
                      checked={most > 0 && selected.length === most}
                      onChange={toggleAll}
                    />
                  </th>
                )}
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
                  {replays && (
                    <td>
                      {replaysInBulk(message) && (
                        <input
                          type="checkbox"
                          aria-label={bt("bulk.select", {
                            name: message.fileName ?? message.id,
                          })}
                          checked={selected.includes(message)}
                          disabled={!selected.includes(message) && selected.length >= BULK_LIMIT}
                          onChange={() => toggle(message.id)}
                        />
                      )}
                    </td>
                  )}
                  <td>{dates.format(new Date(message.receivedAt))}</td>
                  <th scope="row">
                    <Link to="/messages/$id" params={{ id: message.id }}>
                      {message.fileName ?? t("messages.noFileName")}
                    </Link>
                  </th>
                  <td>
                    {message.partnerId === null
                      ? t("messages.noPartner")
                      : nameOf(message.partnerId)}
                  </td>
                  <td>
                    {t(`state.${message.state}`)}
                    {message.error !== null && <Why error={message.error} />}
                    {message.replay != null && (
                      <p className="hint">
                        <Link to="/messages/$id" params={{ id: message.replay.id }}>
                          {t("messages.replayed", { state: t(`state.${message.replay.state}`) })}
                        </Link>
                      </p>
                    )}
                  </td>
                  <td>{sizes.format(message.size)}</td>
                  <td>
                    <code>{message.id}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {messages.hasNextPage && (
            <BusyButton
              busy={messages.isFetchingNextPage}
              onClick={() => {
                // With the last page, the button goes: the focus goes to the count.
                void messages.fetchNextPage().then((after) => {
                  if (!after.hasNextPage) focusNext(`${id}-count`);
                });
              }}
            >
              {t("messages.loadMore")}
            </BusyButton>
          )}
          {replays && replayable.length > 0 && (
            // A panel per list: what was reviewed in one is never sent from another, where its
            // messages are not shown.
            <BulkReplayPanel
              key={JSON.stringify(filters)}
              environment={filters.environment}
              selected={selected}
              capped={capped}
              onClear={clear}
              onReplayed={(ids) =>
                setSelection((current) => new Set([...current].filter((id) => !ids.includes(id))))
              }
            />
          )}
        </>
      )}
    </section>
  );
}
