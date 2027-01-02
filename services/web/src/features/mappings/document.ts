import { compileMapping, type Mapping, MappingError } from "@libredi/mapping";
import { type Document, isMap, parseDocument } from "yaml";
import { validate } from "./generated/mapping-validator.js";

/*
 * A mapping file (contracts/mapping) as the editor holds it: the YAML document itself, so that
 * the comments, the order of the keys and the layout the author chose stay when a field is
 * changed and the file is written again. Everything here is pure, and runs in tests as in the
 * browser.
 */

export type Confidence = "high" | "medium" | "low";

export interface SpecRef {
  readonly source: string;
  readonly location?: string;
  readonly url?: string;
}

/** One field of the mapping, in the order of the file, its group fields before their children. */
export interface FieldRow {
  /** The names from the top of `fields`, such as ["rows", "unit"]. */
  readonly path: readonly string[];
  /** The path joined with dots: how the editor and the preview name the field. */
  readonly key: string;
  readonly kind: "leaf" | "group" | "repeat";
  readonly expression?: string;
  readonly forEach?: string;
  readonly confidence?: Confidence;
  readonly specRef?: SpecRef;
  readonly note?: string;
}

/** A place where the mapping does not follow contracts/mapping/mapping.schema.json. */
export interface Problem {
  /** Where, such as `fields.rows.fields.unit`; empty for the whole document. */
  readonly where: string;
  readonly message: string;
}

/** What the editor can change on a field. `null` removes the property. */
export interface FieldChange {
  readonly expression?: string;
  readonly forEach?: string;
  readonly confidence?: Confidence | null;
  readonly note?: string | null;
  readonly specRef?: SpecRef | null;
}

export type ParsedMapping =
  | { readonly ok: true; readonly document: Document }
  | { readonly ok: false; readonly message: string };

/** Reads the text of a mapping file. Only the YAML is checked here; validateMapping says the rest. */
export function parseMapping(text: string): ParsedMapping {
  const document = parseDocument(text);
  const error = document.errors[0];
  if (error) {
    // The first line says what and where ("... at line 2, column 6:"); the next ones quote the text.
    return {
      ok: false,
      message: (error.message.split("\n")[0] ?? error.message).replace(/:$/, ""),
    };
  }
  // An expression that starts with * or & without quotes is an alias or an anchor of YAML, which
  // only reading the values refuses.
  try {
    document.toJS();
  } catch (problem) {
    return { ok: false, message: problem instanceof Error ? problem.message : String(problem) };
  }
  return { ok: true, document };
}

/** The mapping as plain data. */
export function mappingData(document: Document): Record<string, unknown> {
  const data = document.toJS() as unknown;
  return typeof data === "object" && data !== null && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : {};
}

/** The text of the file, with its comments and layout. */
export function serializeMapping(document: Document): string {
  return document.toString({ lineWidth: 0 });
}

/**
 * Where the mapping does not follow the contract. The schema is compiled ahead of time
 * (generate-validator.ts), so no code is compiled in the browser.
 */
export function validateMapping(data: unknown): Problem[] {
  if (validate(data)) return [];
  const errors = validate.errors ?? [];
  // A field is one of two shapes (oneOf): a typo also fails both shapes, which says less.
  const useful = errors.filter((error) => error.keyword !== "oneOf");
  const seen = new Set<string>();
  const problems: Problem[] = [];
  for (const error of useful.length > 0 ? useful : errors) {
    const where = error.instancePath
      .split("/")
      .slice(1)
      .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
      .join(".");
    const detail = error.params["additionalProperty"] ?? error.params["missingProperty"];
    const message = `${error.message ?? "is not valid"}${detail === undefined ? "" : ` (${String(detail)})`}`;
    const id = `${where}\u0000${message}`;
    if (seen.has(id)) continue;
    seen.add(id);
    problems.push({ where, message });
  }
  return problems;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** The fields of the mapping, as rows of the field table. */
export function fieldRows(data: Record<string, unknown>): FieldRow[] {
  const rows: FieldRow[] = [];
  const walk = (fields: unknown, path: readonly string[]) => {
    if (!isRecord(fields)) return;
    for (const [name, value] of Object.entries(fields)) {
      if (!isRecord(value)) continue;
      const at = [...path, name];
      const confidence = value["confidence"];
      const specRef = value["specRef"];
      const link = isRecord(specRef) ? webAddress(text(specRef["url"])) : undefined;
      const forEach = text(value["forEach"]);
      const expression = text(value["expression"]);
      const note = text(value["note"]);
      rows.push({
        path: at,
        key: at.join("."),
        kind: isRecord(value["fields"]) ? (forEach === undefined ? "group" : "repeat") : "leaf",
        ...(expression === undefined ? {} : { expression }),
        ...(forEach === undefined ? {} : { forEach }),
        ...(confidence === "high" || confidence === "medium" || confidence === "low"
          ? { confidence }
          : {}),
        ...(isRecord(specRef)
          ? {
              specRef: {
                source: text(specRef["source"]) ?? "",
                ...(text(specRef["location"]) === undefined
                  ? {}
                  : { location: text(specRef["location"]) as string }),
                ...(link === undefined ? {} : { url: link }),
              },
            }
          : {}),
        ...(note === undefined ? {} : { note }),
      });
      walk(value["fields"], at);
    }
  };
  walk(data["fields"], []);
  return rows;
}

/** The YAML path of a field: fields.a.fields.b for ["a", "b"]. */
const yamlPath = (path: readonly string[]): string[] => path.flatMap((name) => ["fields", name]);

/**
 * A copy of the document with one field changed. The rest of the file, comments included, is
 * kept as it was.
 */
export function changeField(
  document: Document,
  path: readonly string[],
  change: FieldChange,
): Document {
  const next = document.clone();
  const at = yamlPath(path);
  if (!isMap(next.getIn(at))) throw new Error(`no field ${path.join(".")}`);
  for (const [key, value] of Object.entries(change) as [keyof FieldChange, unknown][]) {
    if (value === undefined) continue;
    if (key === "expression" || key === "forEach") {
      // Kept even when emptied, so that the field keeps its kind while it is typed again; the
      // contract then says it is empty.
      next.setIn([...at, key], value);
    } else if (value === null || value === "") {
      next.deleteIn([...at, key]);
    } else if (key === "specRef") {
      const ref = value as SpecRef;
      const clean = Object.fromEntries(
        Object.entries(ref).filter(([, part]) => typeof part === "string" && part !== ""),
      );
      // Without a source but with a location or a link, it stays, and the contract says what
      // is missing.
      if (Object.keys(clean).length > 0) next.setIn([...at, key], next.createNode(clean));
      else next.deleteIn([...at, key]);
    } else {
      next.setIn([...at, key], value);
    }
  }
  return next;
}

/** What is wrong with one expression, as the runner of the translator says it. */
export interface ExpressionProblem {
  readonly code: string;
  readonly message: string;
  /** In characters from the start of the expression, when JSONata says. */
  readonly position: number | null;
}

/**
 * Checks one expression with the compiler of the translator: its syntax, and the functions a
 * mapping may not call. Null when it is valid.
 */
export function checkExpression(expression: string): ExpressionProblem | null {
  try {
    compileMapping({ fields: { value: { expression } } });
    return null;
  } catch (error) {
    if (error instanceof MappingError) {
      return { code: error.code, message: error.message, position: error.position };
    }
    return { code: "INVALID_EXPRESSION", message: String(error), position: null };
  }
}

/** The line and column, from 1, of a position given in characters from the start of a text. */
export function lineAndColumn(source: string, position: number): { line: number; column: number } {
  const before = source.slice(0, Math.max(0, Math.min(position, source.length)));
  const lines = before.split("\n");
  return { line: lines.length, column: (lines[lines.length - 1]?.length ?? 0) + 1 };
}

/** The part of the mapping the runner reads. */
export function runnable(data: Record<string, unknown>): Mapping {
  return data as unknown as Mapping;
}

/**
 * The field of the mapping that gives a place of the output: `rows[2].unit` is the field
 * `rows.unit`, the items of a repeated group sharing its fields.
 */
export function fieldOfOutputPath(path: string): string {
  return path
    .replace(/\[\d+\]/g, "")
    .replace(/\["((?:[^"\\]|\\.)*)"\]/g, (_match, name: string) => `.${JSON.parse(`"${name}"`)}`)
    .replace(/^\./, "");
}

/** A copy of the document with the input or the expected output of a fixture replaced. */
export function changeFixture(
  document: Document,
  index: number,
  part: "input" | "expected",
  value: unknown,
): Document {
  const next = document.clone();
  if (!isMap(next.getIn(["fixtures", index]))) throw new Error(`no fixture ${index}`);
  next.setIn(["fixtures", index, part], next.createNode(value));
  return next;
}

/** The fixtures of the mapping, as the preview shows them. */
export function fixtures(
  data: Record<string, unknown>,
): { readonly name: string; readonly input: unknown; readonly expected: unknown }[] {
  const list = data["fixtures"];
  if (!Array.isArray(list)) return [];
  return list.filter(isRecord).map((fixture, index) => ({
    name: text(fixture["name"]) ?? String(index + 1),
    input: fixture["input"],
    expected: fixture["expected"],
  }));
}

/**
 * A link a page may follow: an http or https address, else nothing. A mapping comes from a person
 * or an assistant; the contract asks for such an address, and the console does not rely on it.
 */
export function webAddress(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}
