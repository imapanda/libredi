import type { MappingErrorData } from "@libredi/mapping";
import { isMap, isScalar, LineCounter, parseDocument } from "yaml";

/** The line, from 1, where the expression of an output field is written, such as `lines[2].unit`. */
export type Lines = (field: string) => number | undefined;

/**
 * Where the fields of a mapping file are written, by the field of the output they give: the line of
 * its expression, or of the `forEach` of a list. Empty for a text that is not such a file, whose
 * errors have said so already.
 */
export function linesOf(text: string): Lines {
  const lineCounter = new LineCounter();
  const document = parseDocument(text, { lineCounter, logLevel: "silent" });
  const lines = new Map<string, number>();
  const visit = (fields: unknown, path: string): void => {
    if (!isMap(fields)) return;
    for (const { key, value } of fields.items) {
      if (!isScalar(key) || !isMap(value)) continue;
      const field = path === "" ? String(key.value) : `${path}.${String(key.value)}`;
      const expression = value.get("expression", true) ?? value.get("forEach", true);
      const start = isScalar(expression) ? expression.range?.[0] : key.range?.[0];
      if (start !== undefined) lines.set(field, lineCounter.linePos(start).line);
      visit(value.get("fields", true), field);
    }
  };
  visit(document.get("fields", true), "");
  // The items of a list have one rule: lines[2].unit is given by lines.unit.
  return (field) => {
    let path = field.replace(/\[\d+\]/g, "");
    // A value inside what an expression gives has the line of that expression.
    for (;;) {
      const line = lines.get(path);
      if (line !== undefined || path === "") return line;
      const end = Math.max(path.lastIndexOf("."), path.lastIndexOf("["));
      path = end === -1 ? "" : path.slice(0, end);
    }
  };
}

/** Characters of an expression shown on a line, around the place where it failed. */
const SHOWN = 90;

/** The expression that failed, on one line, and a caret under the place, or nothing without one. */
export function pointer({ expression, position }: MappingErrorData, label = ""): string[] {
  if (expression === undefined) return [];
  // One character for one: the caret stays where it is.
  const line = expression.replace(/\s/g, " ");
  const at = Math.max(0, (position ?? 1) - 1);
  const from =
    line.length <= SHOWN ? 0 : Math.max(0, Math.min(at - SHOWN / 2, line.length - SHOWN));
  const before = `${label}${from === 0 ? "" : "..."}`;
  const after = from + SHOWN < line.length ? "..." : "";
  const text = `${before}${line.slice(from, from + SHOWN)}${after}`;
  return position === null ? [text] : [text, `${" ".repeat(before.length + at - from)}^`];
}

/** What stands before the expression of a field: its line in the file, when there is one. */
export function lineLabel(field: string | null, lines?: Lines): string {
  const line = field === null ? undefined : lines?.(field);
  return line === undefined ? "" : `line ${line}: `;
}

/**
 * An error of a mapping as the program shows it: what failed and why, then the expression, with its
 * line in the file when there is one, and a caret under the call or the operator that failed.
 */
export function describeError(error: MappingErrorData, lines?: Lines): string[] {
  const { code, field, message } = error;
  return [
    `${code}${field === null ? "" : ` in ${field}`}: ${message}`,
    ...pointer(error, lineLabel(field, lines)).map((text) => `  ${text}`),
  ];
}
