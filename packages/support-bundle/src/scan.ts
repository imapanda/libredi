import type { Known } from "./known.ts";
import { DOCUMENT_SHAPES, opaqueRuns, SECRET_SHAPES } from "./text.ts";

/*
 * The last look at a bundle, on the files as they will be sent: whatever the rules above did, a file
 * that still holds a known value, or something with the shape of a secret or of a document, stops it.
 */

export interface Left {
  readonly line: number;
  /** What it looks like; never what it is. */
  readonly what: string;
}

/** An id of a trace is 32 random digits, and no secret: the log lines need it. */
const TRACE_IDS = /"(?:traceId|spanId|traceparent)":"[0-9a-f-]{16,55}"/g;

export function scan(known: Known, text: string): Left[] {
  const left: Left[] = [];
  text.split("\n").forEach((raw, index) => {
    const line = index + 1;
    const shown = raw.replace(TRACE_IDS, "");
    if (known.has(shown)) left.push({ line, what: "a secret or a name of this installation" });
    for (const { name, pattern } of SECRET_SHAPES) {
      if (shown.search(pattern) >= 0) left.push({ line, what: name });
    }
    if (opaqueRuns(shown).length > 0) left.push({ line, what: "a run of characters like a key" });
    if (DOCUMENT_SHAPES.test(shown)) left.push({ line, what: "the start of a document" });
    if (/[\w.%+-]+@[\w-]+\.[a-z]{2,}/i.test(shown)) left.push({ line, what: "an email address" });
  });
  return left;
}
