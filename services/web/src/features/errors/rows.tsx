import { type FileCheck, rowOf } from "./check.ts";
import { useErrorsText } from "./messages.ts";
import "./rows.css";

/*
 * What the table of the file needs from the error panel, apart from the panel itself, which is
 * loaded with the catalogue when the page shows it.
 */

/** The table of the file: where each of its rows starts in the file, and how many it shows. */
export interface Rows {
  readonly starts: readonly number[];
  readonly shown: number;
}

/** The id of the row of the file table that shows a segment, from 1, for links to it. */
export const segmentRowId = (row: number) => `segment-${row}`;

/** The rows of the table, from 1, that have a problem of the file. */
export function rowsWithProblems(check: FileCheck | undefined, rows: Rows): ReadonlySet<number> {
  const marked = new Set<number>();
  if (check?.ok !== true) return marked;
  for (const issue of check.issues) {
    const index = rowOf(rows.starts, issue.offset);
    if (index !== undefined && index < rows.shown) marked.add(index + 1);
  }
  return marked;
}

/** The mark of a row of the table that has a problem: a sign, and its words for screen readers. */
export function ProblemMark() {
  const et = useErrorsText();
  return (
    <span className="problem-mark" title={et("errors.row.marked")}>
      <span aria-hidden="true">⚠</span>
      <span className="visually-hidden">{et("errors.row.marked")}</span>
    </span>
  );
}
