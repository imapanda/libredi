import { validate } from "@libredi/edifact";
import { type FileCheck, MAX_ISSUES } from "./check.ts";

/** Validates a file here and now: what the worker runs, and the page where there is no worker. */
export function checkInPlace(bytes: Uint8Array): FileCheck {
  try {
    const report = validate(bytes, { maxIssues: MAX_ISSUES, summary: true });
    return {
      ok: true,
      senders: report.interchanges.flatMap(({ index, sender }) => {
        const [id, qualifier] = sender ?? [];
        return id === undefined || id === ""
          ? []
          : [{ interchange: index, id, qualifier: qualifier || null }];
      }),
      issues: report.issues.map((issue) => ({
        code: issue.code,
        severity: issue.severity,
        message: issue.message,
        expected: issue.expected,
        found: issue.found,
        tag: issue.position.tag,
        element: issue.position.element,
        component: issue.position.component,
        offset: issue.offset,
      })),
      issueCount: report.issueCount,
      errorCount: report.errorCount,
      warningCount: report.warningCount,
      complete: report.complete,
    };
  } catch {
    return { ok: false, reason: "failed" };
  }
}
