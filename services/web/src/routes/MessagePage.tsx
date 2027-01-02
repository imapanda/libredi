import type { Components } from "@libredi/contracts/api";
import { useQuery } from "@tanstack/react-query";
import { Link, lazyRouteComponent, useParams } from "@tanstack/react-router";
import { Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import { saveBytes } from "../download.ts";
import { checkFile, type UnbParty } from "../features/errors/check.ts";
import { isFileProblem, isPartlyReceived, plainError } from "../features/errors/plain.ts";
import { ProblemMark, rowsWithProblems, segmentRowId } from "../features/errors/rows.tsx";
import { DocumentsPanel } from "../features/message-detail/DocumentsPanel.tsx";
import { FileProblem } from "../features/message-detail/FileProblem.tsx";
import { useDetailText } from "../features/message-detail/messages.ts";
import { OutputsPanel } from "../features/message-detail/OutputsPanel.tsx";
import { panelIdOf, Tabs } from "../features/message-detail/Tabs.tsx";
import { TimelinePanel } from "../features/message-detail/TimelinePanel.tsx";
import { workerCheck } from "../features/message-detail/timeline.ts";
import { versionLabels } from "../features/message-detail/versions.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { usePartners } from "../partners.ts";
import { lastMessagesSearch } from "../search.ts";
import { splitSegments } from "../segments.ts";
import { useSession } from "../session.tsx";
import { FILE_CALL } from "../slow-calls.ts";
import { ReplayPanel } from "./ReplayPanel.tsx";

type History = Components["schemas"]["MessageHistory"];
type TabId = "timeline" | "raw" | "documents" | "outputs";

// Loaded when a file is shown: it brings the catalogue of the errors, in two languages.
const ErrorPanel = lazyRouteComponent(
  () => import("../features/errors/ErrorPanel.tsx"),
  "ErrorPanel",
);

/** The states the worker moves a message out of by itself, and how often the page looks again. */
const IN_PROGRESS = ["received", "parsed", "validated", "mapped"] as const;
const REFRESH_MS = 3_000;

/** Segments shown at most: a larger file is downloaded rather than displayed. */
const SHOWN = 2000;

/**
 * Why the message failed, as the worker said it, above everything else, and what to do: fix, then
 * replay, as the same file sent again is only a duplicate. A file refused for its sender also
 * shows the sender its interchanges name, read from the file in this browser: the worker's
 * sentence does not give it.
 */
/** Control and direction characters a partner could put in a UNB party to make it look like another. */
const HIDDEN = /[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/** A UNB party as the page shows it: without hidden characters, and at most 35 of them (UNB 0004). */
export function shownParty(text: string): string {
  const visible = text.replace(HIDDEN, "");
  return visible.length <= 35 ? visible : `${visible.slice(0, 35)}…`;
}

function Failure({
  error,
  partnered,
  senders,
  onWhere,
}: {
  error: NonNullable<History["error"]>;
  /** The message came from a partner: only then can a sender be added to its identifiers. */
  partnered: boolean;
  /** The senders of the file's interchanges; "reading" while the check runs; "unread" without. */
  senders: readonly UnbParty[] | "reading" | "unread";
  onWhere: () => void;
}) {
  const dt = useDetailText();
  const { language } = useI18n();
  const id = useId();
  const plain = plainError(error, language);
  const named =
    typeof senders === "string"
      ? []
      : [
          ...new Set(
            senders.map((sender) =>
              sender.qualifier === null
                ? shownParty(sender.id)
                : dt("detail.failure.party", {
                    id: shownParty(sender.id),
                    qualifier: shownParty(sender.qualifier),
                  }),
            ),
          ),
        ];
  return (
    <section aria-labelledby={`${id}-title`} className="failure">
      <h2 id={`${id}-title`}>{dt("detail.failure.title")}</h2>
      {plain.known && (
        <p>
          <strong>{plain.text}</strong>
        </p>
      )}
      <p lang="en">{error.message}</p>
      <p>
        {dt("detail.failure.code")} <code>{error.code}</code>
      </p>
      {/* A file of no partner, or of a partner with no identifiers: the worker's sentence says
          what to do; the senders help only to add one to the partner's identifiers. */}
      {error.code === "SENDER_NOT_PARTNER" && partnered && (
        // Polite: the sender comes once the file is checked, after the rest of the section.
        <div aria-live="polite">
          {senders === "reading" ? (
            <p>{dt("detail.failure.sendersReading")}</p>
          ) : named.length === 0 ? (
            <p>{dt("detail.failure.sendersUnread")}</p>
          ) : (
            <>
              <p>
                {dt("detail.failure.senders", {
                  senders: new Intl.ListFormat(language, { type: "conjunction" }).format(named),
                })}
              </p>
              <p className="hint">{dt("detail.failure.sendersHint")}</p>
            </>
          )}
        </div>
      )}
      <p className="hint">
        {error.code === "PROCESSING_STOPPED"
          ? dt("detail.failure.stopped")
          : isPartlyReceived(error)
            ? dt("detail.failure.partlyReceived")
            : isFileProblem(error.code)
              ? dt("detail.failure.fileProblem")
              : dt("detail.failure.fixThenReplay")}
      </p>
      {error.issues.length > 0 && (
        <p>
          <button type="button" onClick={onWhere}>
            {dt("detail.failure.where")}
          </button>
        </p>
      )}
    </section>
  );
}

/** A partner by its name: a message names it by its id. */
function PartnerName({ environment, id }: { environment: string; id: string }) {
  return usePartners(environment).nameOf(id);
}

/** The endpoint a file came through, by its name. */
function EndpointName({ environment, id }: { environment: string; id: string }) {
  const { api } = useSession();
  const endpoints = useQuery({
    queryKey: ["endpoints", environment],
    queryFn: () => api.listEndpoints({ params: { environment } }),
  });
  return endpoints.data?.items.find((endpoint) => endpoint.id === id)?.name ?? id;
}

/** A panel that needs the history: while it loads, or when it cannot. */
function WithHistory({
  history,
  children,
}: {
  history: { isPending: boolean; isError: boolean; error: unknown; data?: History | undefined };
  children: (history: History) => React.ReactNode;
}) {
  const dt = useDetailText();
  if (history.data !== undefined) return children(history.data);
  if (history.isError)
    return <FileProblem error={history.error} text={dt("detail.history.error")} />;
  return <p role="status">{dt("detail.history.loading")}</p>;
}

/**
 * One message (#122): what it is, why it failed, and four views of it in tabs: what happened
 * (every move, output, delivery and replay), the file as received with its problems, its documents
 * in their two forms side by side, and its outputs.
 */
export function MessagePage() {
  const { id } = useParams({ from: "/messages/$id" });
  // A page of its own per message: going to a replay or an original starts from its first tab.
  return <MessageDetail key={id} id={id} />;
}

function MessageDetail({ id }: { id: string }) {
  const { t, language } = useI18n();
  const dt = useDetailText();
  const { api } = useSession();
  const tabsId = useId();
  const [tab, setTab] = useState<TabId>("timeline");
  // Set by "See where in the file": the panel of the file takes the focus once shown.
  const [focusFile, setFocusFile] = useState(false);
  const message = useQuery({
    queryKey: ["message", id],
    queryFn: () => api.getMessage({ params: { id } }),
    // Read again while the worker has it: what it becomes shows without a reload.
    // Less and less often: one that does not move is stuck, and a page may stay open all night.
    refetchInterval: ({ state: { data, dataUpdateCount } }) =>
      IN_PROGRESS.some((state) => state === data?.state)
        ? Math.min(REFRESH_MS * 2 ** Math.floor(dataUpdateCount / 10), 60_000)
        : false,
  });
  const history = useQuery({
    queryKey: ["message-history", id],
    queryFn: () => api.getMessageHistory({ params: { id } }),
  });
  // A move of the message is a new line of its history.
  const state = message.data?.state;
  const shownState = useRef(state);
  const readHistory = history.refetch;
  useEffect(() => {
    if (shownState.current !== undefined && shownState.current !== state) void readHistory();
    shownState.current = state;
  }, [state, readHistory]);
  const content = useQuery({
    queryKey: ["message-content", id],
    queryFn: () => api.getMessageContent({ params: { id } }, FILE_CALL),
    // The bytes of a message never change.
    staleTime: Number.POSITIVE_INFINITY,
  });
  // The problems of the file, found in this browser by the validator of the gateway (#123).
  const check = useQuery({
    queryKey: ["message-check", id],
    queryFn: () => checkFile(content.data as Uint8Array),
    enabled: content.data !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
  });
  useEffect(() => {
    if (!focusFile || tab !== "raw") return;
    document.getElementById(panelIdOf(tabsId, "raw"))?.focus();
    setFocusFile(false);
  }, [focusFile, tab, tabsId]);
  const sizes = new Intl.NumberFormat(language, {
    style: "unit",
    unit: "byte",
    unitDisplay: "long",
  });

  // Kept across renders: a tab change must not split and mark 2,000 segments again.
  const segments = useMemo(
    () => (content.data === undefined ? [] : splitSegments(content.data, SHOWN + 1)),
    [content.data],
  );
  const rows = useMemo(
    () => ({
      starts: segments.map((segment) => segment.offset),
      shown: Math.min(segments.length, SHOWN),
    }),
    [segments],
  );
  // What the worker found, with the rules of the flow, is more than this browser can check.
  const found = useMemo(() => workerCheck(history.data?.error ?? null), [history.data]);
  const marked = useMemo(
    () => rowsWithProblems(found ?? check.data, rows),
    [found, check.data, rows],
  );

  if (message.isPending) return <p role="status">{t("message.loading")}</p>;
  if (message.data === undefined)
    return <ProblemMessage error={message.error} message="message.error" />;
  const m = message.data;
  const replays = history.data?.replays ?? [];
  const processed = history.data?.processedWith;
  // The flow and the versions of the move to mapped; nothing to say when it names neither.
  const processedParts =
    processed == null
      ? []
      : [
          ...(processed.flow === null
            ? []
            : [
                processed.flow.name === null || processed.flow.name === ""
                  ? dt("detail.processed.flowId", { id: processed.flow.id })
                  : dt("detail.processed.flow", { name: processed.flow.name }),
              ]),
          ...(processed.mappings.length === 0
            ? []
            : [
                dt("detail.processed.versions", {
                  versions: versionLabels(processed.mappings).join(", "),
                }),
              ]),
        ];
  const replayedWith = history.data?.replayedWith;

  const raw = (
    <>
      <h2 className="visually-hidden">{t("message.raw")}</h2>
      {content.isSuccess && (
        <Suspense fallback={null}>
          <ErrorPanel
            check={found ?? check.data}
            rows={rows}
            {...(found === undefined ? {} : { scope: dt("detail.worker.scope") })}
          />
        </Suspense>
      )}
      {content.isPending ? (
        <p role="status">{t("message.rawLoading")}</p>
      ) : content.isError ? (
        <ProblemMessage error={content.error} message="message.rawError" />
      ) : (
        <>
          <button
            type="button"
            onClick={() => saveBytes(content.data, m.fileName ?? `${m.id}.edi`)}
          >
            {t("message.download")}
          </button>
          {segments.length > SHOWN && (
            <p className="hint">{t("message.truncated", { count: SHOWN })}</p>
          )}
          <table className="segments">
            <caption className="visually-hidden">{t("message.raw")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("message.segment")}</th>
                <th scope="col">{t("message.offset")}</th>
                <th scope="col">{t("message.text")}</th>
              </tr>
            </thead>
            <tbody>
              {segments.slice(0, SHOWN).map((segment, index) => (
                <tr
                  key={segment.offset}
                  id={segmentRowId(index + 1)}
                  tabIndex={-1}
                  className={marked.has(index + 1) ? "has-problem" : undefined}
                >
                  <th scope="row">
                    {index + 1}
                    {marked.has(index + 1) && <ProblemMark />}
                  </th>
                  <td>{segment.offset}</td>
                  <td>
                    <code>{segment.text}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );

  return (
    <section>
      <PageHeading title="message.title">{m.fileName ?? t("messages.noFileName")}</PageHeading>
      <p>
        <Link to="/messages" search={lastMessagesSearch()}>
          {t("message.back")}
        </Link>
      </p>
      <dl className="details">
        <dt>{t("messages.column.id")}</dt>
        <dd>
          <code>{m.id}</code>
        </dd>
        <dt>{t("messages.environment")}</dt>
        <dd>
          {m.environment === "test" || m.environment === "production"
            ? t(`environment.${m.environment}`)
            : m.environment}
        </dd>
        <dt>{t("message.direction")}</dt>
        <dd>{t(`flows.direction.${m.direction}`)}</dd>
        <dt>{t("messages.column.partner")}</dt>
        <dd>
          {m.partnerId === null ? (
            t("messages.noPartner")
          ) : (
            <PartnerName environment={m.environment} id={m.partnerId} />
          )}
        </dd>
        {m.endpointId !== null && (
          <>
            <dt>{t("message.endpoint")}</dt>
            <dd>
              <EndpointName environment={m.environment} id={m.endpointId} />
            </dd>
          </>
        )}
        <dt>{t("messages.column.state")}</dt>
        <dd>{t(`state.${m.state}`)}</dd>
        {processedParts.length > 0 && (
          <>
            <dt>{dt("detail.processedWith")}</dt>
            <dd>{processedParts.join(", ")}</dd>
          </>
        )}
        {replayedWith != null && (
          <>
            <dt>{dt("detail.replayedWith")}</dt>
            <dd>
              {replayedWith.length === 0
                ? dt("detail.replayedWith.none")
                : versionLabels(replayedWith).join(", ")}
            </dd>
          </>
        )}
        {m.duplicateOf !== null && (
          <>
            <dt>{t("message.duplicateOf")}</dt>
            <dd>
              <Link to="/messages/$id" params={{ id: m.duplicateOf }}>
                <code>{m.duplicateOf}</code>
              </Link>
            </dd>
          </>
        )}
        {m.replayOf !== null && (
          <>
            <dt>{t("message.replayOf")}</dt>
            <dd>
              <Link to="/messages/$id" params={{ id: m.replayOf }}>
                <code>{m.replayOf}</code>
              </Link>
            </dd>
          </>
        )}
        {replays.length > 0 && (
          <>
            <dt>{dt("detail.replays")}</dt>
            {replays.map((replay) => (
              <dd key={replay.id}>
                <Link to="/messages/$id" params={{ id: replay.id }}>
                  <code>{replay.id}</code>
                </Link>{" "}
                ({t(`state.${replay.state}`)})
              </dd>
            ))}
          </>
        )}
        <dt>{t("messages.column.size")}</dt>
        <dd>{sizes.format(m.size)}</dd>
        <dt>{t("message.sha256")}</dt>
        <dd>
          <code className="wrap">{m.fileSha256}</code>
        </dd>
      </dl>

      {history.data !== undefined && history.data.error !== null && (
        <Failure
          error={history.data.error}
          partnered={m.partnerId !== null}
          senders={
            check.data !== undefined
              ? check.data.ok
                ? (check.data.senders ?? "unread")
                : "unread"
              : content.isError || check.isError
                ? "unread"
                : "reading"
          }
          onWhere={() => {
            setTab("raw");
            setFocusFile(true);
          }}
        />
      )}

      {/* To send back a message that failed is the next thing to do; any other, a rare one. */}
      {m.state === "failed" && <ReplayPanel message={m} />}

      <Tabs
        label={dt("detail.tabs")}
        baseId={tabsId}
        selected={tab}
        onSelect={setTab}
        tabs={[
          {
            id: "timeline",
            label: dt("detail.tab.timeline"),
            panel: (
              <WithHistory history={history}>
                {(data) => <TimelinePanel message={m} history={data} />}
              </WithHistory>
            ),
          },
          { id: "raw", label: dt("detail.tab.raw"), panel: raw },
          {
            id: "documents",
            label: dt("detail.tab.documents"),
            panel: (
              <WithHistory history={history}>
                {(data) => <DocumentsPanel message={m} history={data} />}
              </WithHistory>
            ),
          },
          {
            id: "outputs",
            label: dt("detail.tab.outputs"),
            panel: (
              <WithHistory history={history}>
                {(data) => <OutputsPanel messageId={m.id} history={data} />}
              </WithHistory>
            ),
          },
        ]}
      />
      {m.state !== "failed" && <ReplayPanel message={m} />}
    </section>
  );
}
