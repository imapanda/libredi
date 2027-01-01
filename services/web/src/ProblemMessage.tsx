import { ApiError } from "@libredi/api-client";
import type { MessageKey } from "./i18n/en.ts";
import { useI18n } from "./i18n/i18n.tsx";

/**
 * A request the api refused: the console's own sentence, then the api's detail. The detail is
 * written by the api in English, so it is marked as such for screen readers. An error of the api
 * itself gives the id of the request, which its log lines have; no answer at all says so.
 */
export function ProblemMessage({ error, message }: { error: unknown; message: MessageKey }) {
  const { t } = useI18n();
  const known = error instanceof ApiError ? error : undefined;
  const detail = known?.problem?.detail;
  const request =
    known !== undefined && known.status >= 500
      ? (known.requestId ?? known.problem?.requestId)
      : undefined;
  return (
    <p role="alert">
      {t(message)}
      {known?.status === 0 && ` ${t("problem.unreachable")}`}
      {known?.status === 429 && ` ${t("problem.tooMany")}`}
      {detail !== undefined && (
        <>
          {" "}
          <span lang="en">{detail}</span>
        </>
      )}
      {request !== undefined && (
        <>
          {" "}
          <span className="hint">
            <code>{t("problem.request", { id: request })}</code>
          </span>
        </>
      )}
    </p>
  );
}

/**
 * A list or a page that was read, and could not be read again: what is shown stays, with what was
 * loaded and chosen in it, and this says that it may be out of date (#689).
 */
export function StaleNotice({
  query,
}: {
  query: { readonly isError: boolean; readonly error: unknown; readonly data: unknown };
}) {
  return query.isError && query.data !== undefined ? (
    <ProblemMessage error={query.error} message="problem.stale" />
  ) : null;
}
