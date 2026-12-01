import { ApiError } from "@libredi/api-client";
import type { MessageKey } from "./i18n/en.ts";
import { useI18n } from "./i18n/i18n.tsx";

/**
 * A request the api refused: the console's own sentence, then the api's detail. The detail is
 * written by the api in English, so it is marked as such for screen readers.
 */
export function ProblemMessage({ error, message }: { error: unknown; message: MessageKey }) {
  const { t } = useI18n();
  const detail = error instanceof ApiError ? error.problem?.detail : undefined;
  return (
    <p role="alert">
      {t(message)}
      {detail !== undefined && (
        <>
          {" "}
          <span lang="en">{detail}</span>
        </>
      )}
    </p>
  );
}
