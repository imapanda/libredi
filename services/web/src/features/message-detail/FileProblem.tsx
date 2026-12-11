import { ApiError } from "@libredi/api-client";

/**
 * A file the api would not give: the page's own sentence, then the api's detail, in English and
 * marked as such for screen readers (as ProblemMessage does with the texts of src/i18n).
 */
export function FileProblem({ error, text }: { error: unknown; text: string }) {
  const detail = error instanceof ApiError ? error.problem?.detail : undefined;
  return (
    <p role="alert">
      {text}
      {detail !== undefined && (
        <>
          {" "}
          <span lang="en">{detail}</span>
        </>
      )}
    </p>
  );
}
