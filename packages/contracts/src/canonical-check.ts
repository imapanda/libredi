import { disagreementOf } from "./canonical-rules.ts";
import { canonicalSchemas } from "./generated/canonical-schemas.ts";
import * as generated from "./generated/canonical-validators.ts";

/*
 * The check of a canonical document against its schema (contracts/canonical, #638), where the
 * document is produced: the output of a mapping that gives one (`flow.direction: inbound`), or
 * what the reader of an ERP format gives to a mapping that reads one. The process that runs the
 * mappings, the worker and the CLI run it on every document of every message, and the fixtures of a
 * mapping go through the same one (`./fixtures.ts`), so that what promotion accepts is what
 * production accepts.
 *
 * It runs for every message, so:
 *
 * - nothing is compiled: the validators are code, generated from the schemas (`./generate-types.ts`),
 *   which also runs where no code may be made from text, as in the process of the mappings;
 * - the document is read where it is, never copied, and the check stops at its first problem: a
 *   document of a million wrong lines makes one problem, not a million.
 */

/** The code of a canonical document that does not follow its schema, wherever it is shown. */
export const CANONICAL_INVALID = "CANONICAL_INVALID";

/** The first thing wrong in a canonical document. */
export interface CanonicalProblem {
  /** The schema, such as `contracts/canonical/v1/invoice.schema.json`. */
  readonly schema: string;
  /**
   * Where in the document, written as mapping errors and fixture differences write it:
   * `lines[2].unitPrice`, empty for the whole document. What is missing is named, not its parent.
   */
  readonly path: string;
  /**
   * The rule that is broken: a JSON Schema keyword of the schema, such as `required`, or the name
   * of a rule between fields (contracts/canonical, "Rules between fields"), such as `netTotal`.
   */
  readonly rule: string;
  /** What is wrong there, to read after the path: `it is missing, ...`. */
  readonly message: string;
}

/** What a generated validator says of the first problem of a document. */
interface ValidationError {
  readonly keyword: string;
  /** A JSON pointer in the document. */
  readonly instancePath: string;
  /** Where the rule is in the schemas, such as `common.schema.json#/$defs/decimal/pattern`. */
  readonly schemaPath: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly message?: string;
}

interface Validator {
  (document: unknown): boolean;
  errors?: readonly ValidationError[] | null;
}

const validators = new Map(
  Object.entries(generated.validators) as [documentType: string, Validator][],
);

/** Takes from the validators what they hold of the last document they refused: names of its own. */
function forget(): void {
  for (const validate of generated.parts as readonly Validator[]) validate.errors = null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Characters that a problem quotes of a value, and of a name, which a mapping can take from a value
 * (ADR 14), and of a path. No name of the schemas is as long.
 */
const MOST_QUOTED = 32;
const MOST_PATH = 200;

/** A text cut, never in the middle of a character, which a database would refuse to store. */
const cut = (text: string, most: number): string =>
  text.length > most ? `${text.slice(0, most).replace(/[\ud800-\udbff]$/, "")}...` : text;

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** A property added to a path, as `diffJson` of @libredi/mapping writes it. */
function member(path: string, key: string): string {
  const name = cut(key, MOST_QUOTED);
  if (!IDENTIFIER.test(name)) return `${path}[${JSON.stringify(name)}]`;
  return path === "" ? name : `${path}.${name}`;
}

/** A JSON pointer as a path of the document: `/lines/2/unitPrice` is `lines[2].unitPrice`. */
function pathOf(pointer: string): string {
  let path = "";
  for (const part of pointer.split("/").slice(1)) {
    if (/^[0-9]+$/.test(part)) path += `[${part}]`;
    else path = member(path, part.replaceAll("~1", "/").replaceAll("~0", "~"));
  }
  return path;
}

/** The value a JSON pointer names in a document. */
function valueAt(document: unknown, pointer: string): unknown {
  let value = document;
  for (const part of pointer.split("/").slice(1)) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    value = (value as Readonly<Record<string, unknown>>)[key];
  }
  return value;
}

/** A value of the document as a problem quotes it, cut. */
function shown(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(cut(value, MOST_QUOTED));
  if (Array.isArray(value)) return "a list";
  return isObject(value) ? "an object" : String(value);
}

const KINDS: Readonly<Record<string, string>> = {
  string: 'text, in quotes ("2.50")',
  integer: "a whole number, without quotes",
  number: "a number, without quotes",
  object: "an object",
  array: "a list",
  boolean: "true or false",
};

const FORMATS: Readonly<Record<string, string>> = {
  date: "a date written YYYY-MM-DD",
  "date-time": "a date and a time with its UTC offset (RFC 3339)",
};

/** The end of the sentence "it ...", for each keyword the canonical schemas use. */
function messageOf(error: ValidationError, data: unknown, documentType: string): string {
  const { params } = error;
  // The definition that the value does not follow: decimal, gln, sscc...
  const definition = /\$defs\/([a-zA-Z]+)\/[a-zA-Z]+$/.exec(error.schemaPath)?.[1];
  const kind = definition === undefined ? "" : ` (${definition})`;
  switch (error.keyword) {
    case "required":
      return `it is missing, and a canonical ${documentType} needs it`;
    case "additionalProperties":
      return `it is not a property a canonical ${documentType} has there`;
    case "type":
      return `it is ${shown(data)}, and must be ${KINDS[String(params["type"])] ?? String(params["type"])}`;
    case "const":
      return `it is ${shown(data)}, and must be ${JSON.stringify(params["allowedValue"])}`;
    case "enum":
      return `it is ${shown(data)}, and must be one of ${(params["allowedValues"] as unknown[]).map((value) => JSON.stringify(value)).join(", ")}`;
    case "format":
      return `it is ${shown(data)}, and must be ${FORMATS[String(params["format"])] ?? `a ${String(params["format"])}`}`;
    case "anyOf":
      // The one choice of the schemas: a moment (common.schema.json).
      return `it is ${shown(data)}, and must be ${FORMATS["date"]}, or ${FORMATS["date-time"]}`;
    case "pattern":
      return `it is ${shown(data)}, and must match ${String(params["pattern"])}${kind}`;
    case "minLength":
    case "minItems":
    case "minProperties":
      return Number(params["limit"]) === 1
        ? "it is empty"
        : `it must have at least ${String(params["limit"])} ${error.keyword === "minLength" ? "characters" : "items"}`;
    case "contains":
      return "it has no entry of the kind it needs";
    case "false schema":
      return `it is not expected in this canonical ${documentType}`;
    case "maxLength":
      return `it has ${(data as string).length} characters, and may have at most ${String(params["limit"])}`;
    default:
      return `it is ${shown(data)}, and ${error.message ?? "is not valid"}`;
  }
}

/** The check, which counts what it did. */
export class CanonicalChecker {
  #checked = 0;

  /** How many documents it checked, for metrics and tests. */
  get checked(): number {
    return this.#checked;
  }

  /**
   * The first problem of a document that says to be of a canonical type and version, or null when
   * it is valid. A type or a version this release does not know is a problem: a document that
   * nothing can check does not go on.
   */
  check(documentType: string, schemaVersion: number, document: unknown): CanonicalProblem | null {
    const validate = schemaVersion === 1 ? validators.get(documentType) : undefined;
    if (validate === undefined) {
      return {
        schema: "contracts/canonical",
        path: "",
        rule: "schemaVersion",
        message: `this release of Libredi has no version ${schemaVersion} of a canonical ${cut(documentType, MOST_QUOTED)}, so it cannot be checked`,
      };
    }
    this.#checked++;
    const id = String(canonicalSchemas.documents[documentType]?.["$id"]);
    const schema = id.slice(id.indexOf("contracts/"));
    let error: ValidationError;
    let valid = false;
    try {
      valid = validate(document);
      if (valid) {
        const disagreement = disagreementOf(documentType, document);
        return disagreement === null ? null : { schema, ...disagreement };
      }
      // Of a failed choice (`anyOf`), the last error is the choice, after those of its branches; of
      // a condition (`if`), it only says that the condition applied.
      const errors = validate.errors ?? [];
      error = (errors.findLast(({ keyword }) => keyword !== "if") ?? errors[0]) as ValidationError;
    } catch (thrown) {
      // Packages hold packages: a document nested by the thousand overflows the stack.
      if (!(thrown instanceof RangeError && /call stack/i.test(thrown.message))) throw thrown;
      return { schema, path: "", rule: "depth", message: "it is nested too deeply to be checked" };
    } finally {
      // The process serves other partners after this one.
      if (!valid) forget();
    }
    const at = pathOf(error.instancePath);
    const named = error.params["missingProperty"] ?? error.params["additionalProperty"];
    return {
      schema,
      path: cut(named === undefined ? at : member(at, String(named)), MOST_PATH),
      rule: error.keyword,
      message: messageOf(error, valueAt(document, error.instancePath), documentType),
    };
  }
}

/** The checker of the process, which every caller shares. */
export const canonicalChecker = new CanonicalChecker();

/** The canonical document a mapping names, and whether it gives it or reads it. */
export interface CanonicalSide {
  readonly side: "input" | "output";
  readonly documentType: string;
  readonly schemaVersion: number;
}

/**
 * The side of a mapping that is a canonical document: the output of an inbound one, the input of
 * an outbound one (contracts/mapping, `flow`). Null for a mapping that names none, which its schema
 * refuses: only a bare set of expressions has none.
 */
export function canonicalSide(mapping: object): CanonicalSide | null {
  const { flow } = mapping as { readonly flow?: unknown };
  if (!isObject(flow) || !isObject(flow["canonical"])) return null;
  const { documentType, schemaVersion } = flow["canonical"];
  const direction = flow["direction"];
  if (direction !== "inbound" && direction !== "outbound") return null;
  return {
    side: direction === "inbound" ? "output" : "input",
    documentType: String(documentType),
    schemaVersion: Number(schemaVersion),
  };
}

/**
 * The first problem of what a mapping gives, when it gives a canonical document; null when that
 * document is valid, and for a mapping that gives something else (the tree of a message, the rows
 * of an ERP file), which its own writer checks.
 */
export function outputProblem(
  mapping: object,
  output: unknown,
  checker: CanonicalChecker = canonicalChecker,
): CanonicalProblem | null {
  const canonical = canonicalSide(mapping);
  if (canonical?.side !== "output") return null;
  return checker.check(canonical.documentType, canonical.schemaVersion, output);
}

/**
 * What the reader of an ERP format gives to a mapping that reads a canonical document, named as
 * the mapping names it: the columns of a file hold the values of a document, seldom its
 * `documentType` and `schemaVersion`. Given as it is for a mapping that reads something else, and
 * never changed where the file says it: what it says is checked.
 */
export function withCanonicalType(mapping: object, document: unknown): unknown {
  const canonical = canonicalSide(mapping);
  if (canonical?.side !== "input" || !isObject(document)) return document;
  const { documentType, schemaVersion } = canonical;
  return { documentType, schemaVersion, ...document };
}

/** The first problem of what a mapping reads, when it reads a canonical document; null otherwise. */
export function inputProblem(
  mapping: object,
  input: unknown,
  checker: CanonicalChecker = canonicalChecker,
): CanonicalProblem | null {
  const canonical = canonicalSide(mapping);
  if (canonical?.side !== "input") return null;
  return checker.check(canonical.documentType, canonical.schemaVersion, input);
}

/**
 * Why the mappings of a flow, in the order they run, do not meet on one canonical document, or null
 * when they do: inbound, the first gives it and the others read it; outbound, the last reads it and
 * the others give it. The check follows what each mapping says of itself, so a flow whose mappings
 * do not say this would run with a document that nothing checked.
 */
export function chainProblem(
  direction: "inbound" | "outbound",
  mappings: readonly { readonly name?: unknown }[],
): string | null {
  const meeting = direction === "inbound" ? 0 : mappings.length - 1;
  const named = (index: number) => `mapping "${cut(String(mappings[index]?.name), 100)}"`;
  const sides = mappings.map(canonicalSide);
  const first = sides[meeting];
  for (const [index, side] of sides.entries()) {
    if (side === null) return `${named(index)} names no canonical document (flow.canonical).`;
    // The partner's mapping and those of the ERP are on either side of the document.
    const gives = (direction === "inbound") === (index === meeting);
    if ((side.side === "output") !== gives) {
      return `${named(index)} is ${side.side === "output" ? "inbound" : "outbound"}, and number ${index + 1} of an ${direction} flow ${gives ? "gives" : "reads"} the canonical document: its flow.direction must be ${gives ? "inbound" : "outbound"}.`;
    }
    if (side.documentType !== first?.documentType || side.schemaVersion !== first.schemaVersion) {
      return `${named(index)} is about a canonical ${cut(side.documentType, MOST_QUOTED)} (version ${side.schemaVersion}), and ${named(meeting)} about ${cut(String(first?.documentType), MOST_QUOTED)} (version ${first?.schemaVersion}).`;
    }
  }
  return null;
}

/** A problem in one line: what is wrong, then the schema and the rule that say so. */
export const canonicalProblemText = (problem: CanonicalProblem): string =>
  `${problem.message} (${problem.schema}, rule ${problem.rule})`;
