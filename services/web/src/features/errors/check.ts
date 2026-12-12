import type { IssueCode, Severity } from "@libredi/edifact";

/*
 * The check of a received file in the console: the validator of @libredi/edifact, the code the
 * worker runs, on the bytes the page has already downloaded (check-in-place.ts), in a Web Worker
 * so that neither a large file nor the validator itself weighs on the page. Without the registry of the
 * directory (derived data, not shipped with the console), it checks what needs none: the file can
 * be read, its character set, and its envelopes (UNB, UNG, UNH and the segments that close them,
 * with their counts and references).
 */

/** One problem of the file, as plain data that crosses the worker boundary. */
export interface FileIssue {
  readonly code: IssueCode;
  readonly severity: Severity;
  /** The validator's sentence, in English, with the values of this file. */
  readonly message: string;
  readonly expected: string | null;
  readonly found: string | null;
  /** The segment tag, the element and the component, when the problem is in one. */
  readonly tag: string | null;
  readonly element: number | null;
  readonly component: number | null;
  /** Offset in the file of the byte at fault, from 0: what finds its row in the table. */
  readonly offset: number;
}

/** A party of UNB (the sender, here): its identifier and, when written, its qualifier. */
export interface UnbParty {
  /** Which interchange of the file, from 0. */
  readonly interchange: number;
  readonly id: string;
  readonly qualifier: string | null;
}

export type FileCheck =
  | {
      readonly ok: true;
      /**
       * The sender each interchange names (UNB), for a file refused for its sender. Only a check
       * of the bytes has it; the reports of the worker and of the api do not.
       */
      readonly senders?: readonly UnbParty[];
      readonly issues: readonly FileIssue[];
      /** All the issues found, including those not kept. */
      readonly issueCount: number;
      readonly errorCount: number;
      readonly warningCount: number;
      /** False when the check stopped where the file stops being readable. */
      readonly complete: boolean;
    }
  | { readonly ok: false; readonly reason: "timeout" | "failed" };

/** Problems shown at most: a file that has more is one to fix at its source. */
export const MAX_ISSUES = 200;

/** How long a check may take before it is given up. */
export const TIME_LIMIT_MS = 10_000;

/**
 * The bytes of a message the check worker received, or undefined for anything it must ignore.
 *
 * A dedicated worker only receives messages from the page that created it, and the browser gives
 * them an empty `origin`; a message from any other origin than the page's own is not one of ours,
 * and anything but bytes is not a file to check.
 */
export function checkRequestOf(
  event: { readonly origin: string; readonly data: unknown },
  ownOrigin: string,
): Uint8Array | undefined {
  if (event.origin !== "" && event.origin !== ownOrigin) return undefined;
  // Not instanceof: the bytes can come from another realm, such as the window of a test.
  const isBytes = Object.prototype.toString.call(event.data) === "[object Uint8Array]";
  return isBytes ? (event.data as Uint8Array) : undefined;
}

/** Checks the file in a Web Worker, stopped after {@link TIME_LIMIT_MS}; in place where there is none. */
export function checkFile(bytes: Uint8Array): Promise<FileCheck> {
  if (typeof Worker === "undefined")
    return import("./check-in-place.ts").then(({ checkInPlace }) => checkInPlace(bytes));
  return new Promise((resolve) => {
    const worker = new Worker(new URL("./check.worker.ts", import.meta.url), { type: "module" });
    const done = (result: FileCheck) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(result);
    };
    const timer = setTimeout(() => done({ ok: false, reason: "timeout" }), TIME_LIMIT_MS);
    worker.addEventListener("message", (event: MessageEvent<FileCheck>) => done(event.data));
    worker.addEventListener("error", () => done({ ok: false, reason: "failed" }));
    // A copy: the page keeps its bytes for the table and the download.
    worker.postMessage(bytes.slice());
  });
}

/**
 * The row of the table that holds a byte: the last segment starting at or before it. `starts`
 * is the offsets of the rows, in order. Undefined before the first row.
 */
export function rowOf(starts: readonly number[], offset: number): number | undefined {
  let low = 0;
  let high = starts.length - 1;
  let found: number | undefined;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((starts[middle] as number) <= offset) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found;
}
