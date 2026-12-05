import { useI18n } from "../../i18n/i18n.tsx";
import "./errors.css";
import { explainIssue, explainMappingError, type MappingProblem } from "./catalogue.ts";
import { type FileCheck, type FileIssue, rowOf } from "./check.ts";
import { type ErrorsTranslate, useErrorsText } from "./messages.ts";
import { type Rows, segmentRowId } from "./rows.tsx";

const SEVERITY = { error: "errors.severity.error", warning: "errors.severity.warning" } as const;

/** Moves to a row of the table and gives it the focus, so that the keyboard follows the link. */
function goToRow(event: React.MouseEvent<HTMLAnchorElement>, row: number) {
  const target = document.getElementById(segmentRowId(row));
  if (target === null) return;
  event.preventDefault();
  target.focus();
  target.scrollIntoView?.({ block: "center" });
}

function Where({ issue, rows, et }: { issue: FileIssue; rows: Rows; et: ErrorsTranslate }) {
  const index = rowOf(rows.starts, issue.offset);
  const parts = [
    ...(issue.element === null
      ? []
      : [et("errors.where.element", { element: String(issue.element) })]),
    ...(issue.component === null
      ? []
      : [et("errors.where.component", { component: String(issue.component) })]),
  ];
  const rest = parts.length > 0 ? `, ${parts.join(", ")}` : "";
  if (index === undefined) return <>{et("errors.where.file")}</>;
  // The table shows a limited number of segments: past its end, a row cannot be linked.
  if (index >= rows.shown) return <>{et("errors.where.notShown") + rest}</>;
  const row = index + 1;
  const label =
    issue.tag === null
      ? et("errors.where.segmentOnly", { row: String(row) })
      : et("errors.where.segment", { row: String(row), tag: issue.tag });
  return (
    <>
      <a href={`#${segmentRowId(row)}`} onClick={(event) => goToRow(event, row)}>
        {label}
      </a>
      {rest}
    </>
  );
}

function Compared({ issue, et }: { issue: FileIssue; et: ErrorsTranslate }) {
  if (issue.expected === null && issue.found === null) return null;
  return (
    <dl className="details">
      {issue.expected !== null && (
        <>
          <dt>{et("errors.expected")}</dt>
          <dd>
            <code>{issue.expected}</code>
          </dd>
        </>
      )}
      {issue.found !== null && (
        <>
          <dt>{et("errors.found")}</dt>
          <dd>
            <code>{issue.found}</code>
          </dd>
        </>
      )}
    </dl>
  );
}

/**
 * The problems of a message in plain language: for each, what is wrong, where (a link to its
 * segment in the table of the file), what was expected and found, and what to do, from the
 * catalogue of docs/validation-errors.md.
 */
export function ErrorPanel({
  check,
  rows,
  mappingErrors = [],
  locate,
  scope,
}: {
  /** Undefined while the file is being checked. */
  check: FileCheck | undefined;
  rows: Rows;
  mappingErrors?: readonly MappingProblem[];
  /**
   * Where an issue is, for a page without the table of the file (the sample page, whose file the
   * api checked): replaces the link to the segment's row.
   */
  locate?: (issue: FileIssue, index: number) => React.ReactNode;
  /** What was checked, instead of the browser's scope; null shows nothing. */
  scope?: string | null;
}) {
  const et = useErrorsText();
  const { language } = useI18n();

  return (
    <section aria-labelledby="problems-title" className="error-panel">
      <h2 id="problems-title">{et("errors.title")}</h2>
      {mappingErrors.length > 0 && (
        <ul className="problems">
          {mappingErrors.map((error, index) => {
            const guide = explainMappingError(error.code, language);
            return (
              <li key={index} className="problem problem-error">
                <h3>
                  {et("errors.heading", {
                    severity: `${et("errors.severity.error")} (${et("errors.mapping.title")})`,
                    title: guide.title,
                  })}
                </h3>
                <p>
                  {error.field === null
                    ? et("errors.mapping.document")
                    : et("errors.mapping.field", { field: error.field })}
                  {error.position !== null &&
                    `, ${et("errors.mapping.position", { position: String(error.position) })}`}
                </p>
                <p>
                  <strong>{et("errors.fix")}</strong> {guide.hint}
                </p>
                <details>
                  <summary>{et("errors.mapping.details")}</summary>
                  <p>{error.message}</p>
                  <p>
                    {et("errors.code")} <code>{error.code}</code>
                  </p>
                </details>
              </li>
            );
          })}
        </ul>
      )}
      {check === undefined ? (
        <p role="status">{et("errors.checking")}</p>
      ) : !check.ok ? (
        <p className="hint">
          {et(check.reason === "timeout" ? "errors.timeout" : "errors.failed")}
        </p>
      ) : check.issueCount === 0 ? (
        <p role="status">{et("errors.none")}</p>
      ) : (
        <>
          <p role="status">
            {et("errors.counts", {
              errors: String(check.errorCount),
              warnings: String(check.warningCount),
            })}
            {check.issues.length < check.issueCount &&
              ` ${et("errors.more", { shown: String(check.issues.length), count: String(check.issueCount) })}`}
          </p>
          {!check.complete && <p>{et("errors.incomplete")}</p>}
          <ul className="problems">
            {check.issues.map((issue, index) => {
              const guide = explainIssue(issue.code, language);
              return (
                <li key={index} className={`problem problem-${issue.severity}`}>
                  <h3>
                    {et("errors.heading", {
                      severity: et(SEVERITY[issue.severity]),
                      title: guide.title,
                    })}
                  </h3>
                  <p>
                    {locate === undefined ? (
                      <Where issue={issue} rows={rows} et={et} />
                    ) : (
                      locate(issue, index)
                    )}
                  </p>
                  <Compared issue={issue} et={et} />
                  <p>
                    <strong>{et("errors.fix")}</strong> {guide.hint}
                  </p>
                  <details>
                    <summary>{et("errors.details")}</summary>
                    <p>{issue.message}</p>
                    <p>
                      {et("errors.code")} <code>{issue.code}</code>
                    </p>
                  </details>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {scope === undefined ? (
        <p className="hint">{et("errors.scope")}</p>
      ) : scope === null ? null : (
        <p className="hint">{scope}</p>
      )}
    </section>
  );
}
