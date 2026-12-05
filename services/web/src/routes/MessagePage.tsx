import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { checkFile } from "../features/errors/check.ts";
import { ProblemMark, rowsWithProblems, segmentRowId } from "../features/errors/rows.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { decodeFile, splitSegments } from "../segments.ts";
import { useSession } from "../session.tsx";
import { ReplayPanel } from "./ReplayPanel.tsx";

// Loaded when a file is shown: it brings the catalogue of the errors, in two languages.
const ErrorPanel = lazy(() =>
  import("../features/errors/ErrorPanel.tsx").then(({ ErrorPanel }) => ({ default: ErrorPanel })),
);

/** Segments shown at most: a larger file is downloaded rather than displayed. */
const SHOWN = 2000;

export function MessagePage() {
  const { t, language } = useI18n();
  const { api } = useSession();
  const { id } = useParams({ from: "/messages/$id" });
  const message = useQuery({
    queryKey: ["message", id],
    queryFn: () => api.getMessage({ params: { id } }),
  });
  const content = useQuery({
    queryKey: ["message-content", id],
    queryFn: () => api.getMessageContent({ params: { id } }),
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
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium" });
  const sizes = new Intl.NumberFormat(language, {
    style: "unit",
    unit: "byte",
    unitDisplay: "long",
  });

  if (message.isPending) return <p role="status">{t("message.loading")}</p>;
  if (message.isError) return <ProblemMessage error={message.error} message="message.error" />;
  const m = message.data;
  const segments =
    content.data === undefined ? [] : splitSegments(decodeFile(content.data), SHOWN + 1);
  const rows = {
    starts: segments.map((segment) => segment.offset),
    shown: Math.min(segments.length, SHOWN),
  };
  const marked = rowsWithProblems(check.data, rows);

  const download = () => {
    if (content.data === undefined) return;
    const url = URL.createObjectURL(new Blob([content.data], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = m.fileName ?? `${m.id}.edi`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section>
      <PageHeading title="message.title">{m.fileName ?? t("messages.noFileName")}</PageHeading>
      <p>
        <Link to="/messages">{t("message.back")}</Link>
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
        <dd>{m.partnerId ?? t("messages.noPartner")}</dd>
        <dt>{t("messages.column.state")}</dt>
        <dd>{t(`state.${m.state}`)}</dd>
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
        <dt>{t("messages.column.size")}</dt>
        <dd>{sizes.format(m.size)}</dd>
        <dt>{t("message.sha256")}</dt>
        <dd>
          <code className="wrap">{m.fileSha256}</code>
        </dd>
      </dl>

      <h2>{t("message.timeline")}</h2>
      <ol>
        <li>
          {t("message.receivedAt", { date: dates.format(new Date(m.receivedAt)) })}
          {m.state === "duplicate" ? ` ${t("message.notProcessed")}` : ""}
        </li>
      </ol>
      <p className="hint">{t("message.timelineHint")}</p>

      {content.isSuccess && (
        <Suspense fallback={null}>
          <ErrorPanel check={check.data} rows={rows} />
        </Suspense>
      )}

      <ReplayPanel message={m} />

      <h2>{t("message.raw")}</h2>
      {content.isPending ? (
        <p role="status">{t("message.rawLoading")}</p>
      ) : content.isError ? (
        <ProblemMessage error={content.error} message="message.rawError" />
      ) : (
        <>
          <button type="button" onClick={download}>
            {t("message.download")}
          </button>
          {segments.length > SHOWN && (
            <p className="hint">{t("message.truncated", { count: String(SHOWN) })}</p>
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
    </section>
  );
}
