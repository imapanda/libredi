import { CONFIG_KEYS } from "./config.ts";
import type { Known } from "./known.ts";
import { TIMES, TRACE_FIELDS } from "./logs.ts";
import {
  companyNumbers,
  EMAIL,
  holdsDocument,
  LONG_NUMBER,
  LONGEST_LINE,
  opaqueRuns,
  publicAddresses,
  SECRET_SHAPES,
} from "./text.ts";

/*
 * The last look at a bundle, on the files as they will be sent: whatever the rules above did, a file
 * that still holds a known value, or something with the shape of a secret or of a document, stops it.
 */

export interface Left {
  readonly line: number;
  /** What it looks like; never what it is. */
  readonly what: string;
}

/** What is random or long by its nature, and no secret: the ids of a trace, and the times of a log. */
const HARMLESS = new RegExp(
  `"(?:${TRACE_FIELDS.join("|")})":"[0-9a-f-]{16,55}"|"(?:${TIMES.join("|")})":\\d{10,13}(?:\\.\\d{1,9})?`,
  "g",
);
/** A key of the configuration is a word of its contract, even when an endpoint has that name. */
const PROPERTY = /"([\w$-]{1,40})":/g;

/** What a line of a file of the bundle still holds. */
export function scanLine(known: Known, text: string): string[] {
  if (text.length > 2 * LONGEST_LINE) return ["a line too long to be checked"];
  const left: string[] = [];
  const line = text
    .replace(HARMLESS, "")
    .replace(PROPERTY, (match, key: string) => (CONFIG_KEYS.has(key) ? "" : match));
  if (known.has(line)) left.push("a secret or a name of this installation");
  for (const { name, pattern } of SECRET_SHAPES) if (line.search(pattern) >= 0) left.push(name);
  if (opaqueRuns(line).length > 0) left.push("a run of characters like a key");
  if (holdsDocument(line)) left.push("the start of a document");
  if (line.search(EMAIL) >= 0) left.push("an email address");
  if (publicAddresses(line).length > 0) left.push("a public IP address");
  if (line.search(LONG_NUMBER) >= 0 || companyNumbers(line).length > 0)
    left.push("a number as long as an identifier");
  return left;
}

/** What a whole text still holds, and where. */
export function scan(known: Known, text: string): Left[] {
  return text
    .split("\n")
    .flatMap((line, index) => scanLine(known, line).map((what) => ({ line: index + 1, what })));
}
