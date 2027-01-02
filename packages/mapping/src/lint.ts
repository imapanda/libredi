import jsonata from "jsonata";
import { MappingError } from "./errors.ts";
import { compileMapping, type FieldNode, type Mapping } from "./evaluate.ts";
import { closest } from "./explain.ts";
import { FUNCTIONS, UNAVAILABLE_FUNCTIONS } from "./expression.ts";
import { LIBRARY } from "./library.ts";
import { edifactShape, type Schema, type Shape, sampleShape, schemaShape } from "./shape.ts";

/*
 * Mistakes that a mapping can be read for, before a document shows them: JSONata gives nothing,
 * without a word, for a name that does not exist, and a field that gives nothing is left out. Each
 * rule speaks only when it is certain from the mapping, its contract and its fixtures: a mapping
 * that works gets no finding. docs/mapping-reference.md explains the rules to authors.
 */

export const LINT_RULES = [
  "unknown-field",
  "unknown-path",
  "unknown-variable",
  "unknown-lookup",
  "wrong-value",
  "wrong-kind",
  "never-true",
  "always-true",
  "date-without-picture",
  "two-digit-year",
  "text-without-value",
  "unused-lookup",
] as const;
export type LintRule = (typeof LINT_RULES)[number];

export interface Finding {
  readonly rule: LintRule;
  /** The field of the output whose expression it is about, or null for the whole mapping. */
  readonly field: string | null;
  /** What is wrong and what to change. */
  readonly message: string;
  /** The expression, and where in it, as in a {@link MappingError}. */
  readonly expression?: string;
  readonly position: number | null;
}

/** A mapping with what the lint reads besides its fields: contracts/mapping. */
export interface LintedMapping extends Mapping {
  readonly flow?: {
    readonly direction?: unknown;
    readonly message?: { readonly syntax?: unknown };
    readonly canonical?: { readonly documentType?: unknown };
  };
  readonly fixtures?: readonly { readonly input?: unknown; readonly expected?: unknown }[];
}

export interface LintOptions {
  /** The schema of a canonical document type, and those it refers to. */
  readonly canonical?: (documentType: string) => readonly [Schema, ...Schema[]] | undefined;
}

type Node = Readonly<Record<string, unknown>>;
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** What the variables of an expression are known to hold, by name. */
type Scope = Map<string, Shape | undefined>;
/** What a literal or a lookup table can give. */
type Literal = string | number | boolean;

/** The kind of what a function of JSONata gives, for those that give one kind. */
const GIVES: Readonly<Record<string, "text" | "number" | "boolean">> = {
  ...Object.fromEntries(Object.keys(LIBRARY).map((name) => [name, "text"])),
  ...Object.fromEntries(
    "string substring substringBefore substringAfter lowercase uppercase trim pad join replace formatNumber formatBase formatInteger fromMillis type base64encode base64decode encodeUrl encodeUrlComponent decodeUrl decodeUrlComponent"
      .split(" ")
      .map((name) => [name, "text"]),
  ),
  ...Object.fromEntries(
    "number count sum max min average abs floor ceil round power sqrt length toMillis parseInteger"
      .split(" ")
      .map((name) => [name, "number"]),
  ),
  ...Object.fromEntries("boolean not exists contains".split(" ").map((name) => [name, "boolean"])),
};
/** The functions that give their first argument, or some of its items. */
const GIVES_ITS_LIST: ReadonlySet<string> = new Set([
  "filter",
  "sort",
  "reverse",
  "distinct",
  "single",
]);
/** The functions whose function argument receives the items of their first argument. */
const GOES_THROUGH: ReadonlySet<string> = new Set(["map", "filter", "single", "sort"]);

/** What an expression computes, of a known kind. */
const plain = (kind: Shape["kind"]): Shape => ({
  read: false,
  kind,
  label: "a value",
  child: () => undefined,
  nearest: () => undefined,
});

const KNOWN: ReadonlySet<string> = new Set([
  ...FUNCTIONS,
  ...Object.keys(LIBRARY),
  ...UNAVAILABLE_FUNCTIONS,
  "root",
  "lookups",
  "index",
]);

/** Reads one expression: what it gives, as far as it is known, and what is wrong in it. */
class Reader {
  readonly #root: Shape | undefined;
  readonly #lookups: Mapping["lookups"];
  readonly #report: (rule: LintRule, message: string, node: Node) => void;
  /** Called with the name of a lookup table that is read, or null when it may be any. */
  readonly #uses: (table: string | null) => void;
  /** Whether the values of the input are texts, whatever they look like: EDIFACT and CSV. */
  readonly #texts: boolean;
  /** How many predicates are around what is being read. */
  #filters = 0;
  /** It read, outside any predicate, what a document may always have. */
  readsWhatIsThere = false;

  constructor(options: {
    root: Shape | undefined;
    lookups: Mapping["lookups"];
    report: (rule: LintRule, message: string, node: Node) => void;
    uses: (table: string | null) => void;
    texts: boolean;
  }) {
    this.#root = options.root;
    this.#lookups = options.lookups ?? {};
    this.#report = options.report;
    this.#uses = options.uses;
    this.#texts = options.texts;
  }

  read(node: unknown, context: Shape | undefined, scope: Scope): Shape | undefined {
    if (Array.isArray(node)) {
      for (const item of node) this.read(item, context, scope);
      return undefined;
    }
    if (!isNode(node)) return undefined;
    const shape = this.#value(node, context, scope);
    // `lines@$l#$i[...]`: the predicate reads the item and its place.
    if (typeof node["focus"] === "string") scope.set(node["focus"], shape);
    if (typeof node["index"] === "string") scope.set(node["index"], plain("number"));
    this.#filters += 1;
    for (const filter of [...list(node["predicate"]), ...list(node["stages"])]) {
      if (isNode(filter)) this.read(filter["expr"], shape, scope);
    }
    this.#filters -= 1;
    if (isNode(node["group"])) {
      // `SG2@$p{$p.NAD.e1: ...}`: the grouping reads the variables of its path.
      const inner = new Map(scope);
      for (const step of list(node["steps"]).filter(isNode)) {
        for (const name of [step["focus"], step["index"]]) {
          if (typeof name === "string") inner.set(name, undefined);
        }
      }
      for (const pair of list(node["group"]["lhs"])) this.read(pair, shape, inner);
      return undefined;
    }
    return shape;
  }

  #value(node: Node, context: Shape | undefined, scope: Scope): Shape | undefined {
    switch (node["type"]) {
      case "name":
        return this.#child(context, node);
      case "variable":
        return this.#variable(node, context, scope);
      case "string":
        return plain("text");
      case "number":
        return plain("number");
      case "path":
        return this.#path(node, context, scope);
      case "block": {
        const inner = new Map(scope);
        let last: Shape | undefined;
        for (const expression of list(node["expressions"])) {
          last = this.read(expression, context, inner);
        }
        return last;
      }
      case "bind": {
        const name = isNode(node["lhs"]) ? String(node["lhs"]["value"]) : "";
        // A function bound to a name may call itself by that name.
        const rhs = node["rhs"];
        if (isNode(rhs) && rhs["type"] === "lambda") scope.set(name, undefined);
        const shape = this.read(rhs, context, scope);
        scope.set(name, shape);
        return shape;
      }
      case "condition": {
        this.read(node["condition"], context, scope);
        const then = this.read(node["then"], context, scope);
        if (node["else"] === undefined) return then;
        const other = this.read(node["else"], context, scope);
        // A refusal gives nothing: `value ?? $error(...)` and `wrong ? $error(...) : value` give the value.
        if (isError(node["else"])) return then;
        if (isError(node["then"])) return other;
        return then?.kind !== undefined && then.kind === other?.kind && then.kind !== "object"
          ? plain(then.kind)
          : undefined;
      }
      case "binary":
        return this.#binary(node, context, scope);
      case "function":
        return this.#call(node, context, scope);
      case "lambda":
        return this.#lambda(node, [], context, scope);
      case "unary":
        for (const key of ["expression", "expressions", "lhs"])
          this.read(node[key], context, scope);
        return node["value"] === "-" ? plain("number") : undefined;
      case "template":
        for (const part of list(node["parts"])) {
          if (isNode(part)) this.read(part["expression"], context, scope);
        }
        return plain("text");
      case "apply":
        this.read(node["lhs"], context, scope);
        this.#applied(node["rhs"], context, scope);
        return undefined;
      case "transform":
        // What a transform reads and writes is relative to what it is given: not followed.
        return undefined;
      default:
        for (const [key, child] of Object.entries(node)) {
          if (!["predicate", "stages", "group"].includes(key)) this.read(child, undefined, scope);
        }
        return undefined;
    }
  }

  /** The right side of `~>`: a function, or a call that receives the left side first. */
  #applied(node: unknown, context: Shape | undefined, scope: Scope): void {
    if (isNode(node) && node["type"] === "function") {
      this.read(node["procedure"], context, scope);
      for (const argument of list(node["arguments"])) this.read(argument, context, scope);
    } else this.read(node, context, scope);
  }

  #child(context: Shape | undefined, node: Node, quote = false): Shape | undefined {
    const name = String(node["value"]);
    const found = context?.child(name);
    if (found !== "none" || context === undefined) return found === "none" ? undefined : found;
    const near = context.nearest(name);
    const meant = near === undefined ? "" : ` Did you mean ${near}?`;
    // `[e1 = BY]` compares with an element named BY: a code is a text, in quotes.
    const hint = quote && near === undefined ? ` A code is a text: write "${name}".` : meant;
    this.#report("unknown-path", `There is no ${name} in ${context.label}.${hint}`, node);
    return undefined;
  }

  #variable(node: Node, context: Shape | undefined, scope: Scope): Shape | undefined {
    const name = String(node["value"]);
    if (name === "") return context;
    if (scope.has(name)) return scope.get(name);
    if (name === "root") return this.#root;
    if (name === "index") return plain("number");
    if (name === "lookups") this.#uses(null);
    if (KNOWN.has(name)) return undefined;
    if (name === "$") {
      this.#report("unknown-variable", "$$ is not available in a mapping: write $root.", node);
      return undefined;
    }
    const near = closest(name, [...scope.keys(), ...KNOWN]);
    const meant = near === undefined ? "" : ` Did you mean $${near}?`;
    const message = `Nothing gives $${name} a value, so it gives nothing.${meant}`;
    this.#report("unknown-variable", message, node);
    return undefined;
  }

  #path(node: Node, context: Shape | undefined, outer: Scope): Shape | undefined {
    const steps = list(node["steps"]).filter(isNode);
    const scope = new Map(outer);
    const [first, second] = steps;
    if (first?.["type"] === "variable" && first["value"] === "lookups" && !outer.has("lookups")) {
      if (second?.["type"] === "name") {
        this.#table(second);
        for (const step of steps.slice(1)) {
          // What selects a key of the table, such as `$lookups.units.*` or `[...]`, is not followed.
          for (const filter of list(step["stages"])) {
            if (isNode(filter)) this.read(filter["expr"], undefined, scope);
          }
        }
        return undefined;
      }
    }
    let shape = context;
    // What starts with a variable was read where the variable was given its value.
    const isOwn = first?.["type"] !== "variable" || ["", "root"].includes(String(first["value"]));
    let mayBeMissing = false;
    for (const step of steps) {
      if (step["type"] === "sort") {
        for (const term of list(step["terms"])) {
          if (isNode(term)) this.read(term["expression"], shape, scope);
        }
        continue;
      }
      const before = shape;
      shape = this.read(step, shape, scope);
      // `lines@$l.x` goes on from where `lines` was read, with the item in $l.
      if (typeof step["focus"] === "string") shape = before;
      // A qualifier that no segment has, or a property that the schema does not require.
      if (shape?.optional === true || list(step["stages"]).some(isCondition)) mayBeMissing = true;
    }
    if (isOwn && !mayBeMissing && this.#filters === 0) this.readsWhatIsThere = true;
    return shape;
  }

  /** The lookup table that `$lookups.units` names. */
  #table(node: Node): Readonly<Record<string, string>> | undefined {
    const tables = this.#lookups ?? {};
    const name = String(node["value"]);
    this.#uses(name);
    if (Object.hasOwn(tables, name)) return tables[name];
    const near = closest(name, Object.keys(tables));
    const meant = near === undefined ? "" : ` Did you mean ${near}?`;
    this.#report("unknown-lookup", `The mapping has no lookup table ${name}.${meant}`, node);
    return undefined;
  }

  #binary(node: Node, context: Shape | undefined, scope: Scope): Shape | undefined {
    const operator = String(node["value"]);
    const sides = [node["lhs"], node["rhs"]];
    const compares = operator === "=" || operator === "!=";
    const shapes = sides.map((side) => {
      const name = bareName(side);
      return compares && name !== undefined
        ? this.#child(context, name, true)
        : this.read(side, context, scope);
    });
    if (compares) this.#comparison(node, operator, sides, shapes);
    if (operator === "and" || operator === "or") {
      for (const side of sides) {
        if (isNode(side) && side["type"] === "string" && side["value"] !== "") {
          const text = JSON.stringify(side["value"]);
          const message = `${text} alone is always true here: repeat the comparison on each side of "${operator}", or write x in ["a", "b"].`;
          this.#report("always-true", message, side);
        }
      }
    }
    if (operator === "&") return plain("text");
    if (["+", "-", "*", "/", "%"].includes(operator)) return plain("number");
    if (["=", "!=", "<", "<=", ">", ">=", "and", "or", "in"].includes(operator)) {
      return plain("boolean");
    }
    return undefined;
  }

  #comparison(
    node: Node,
    operator: string,
    sides: readonly unknown[],
    shapes: readonly (Shape | undefined)[],
  ): void {
    const never = operator === "=" ? "never true" : "always true";
    for (const [i, side] of sides.entries()) {
      const other = shapes[1 - i];
      if (!isNode(side) || other === undefined) continue;
      const value = literalOf(side);
      if (value === undefined) continue;
      if (typeof value === "number" && (other.kind === "text" || this.#isRaw(other))) {
        const message = `A text is compared with the number ${value}, which is ${never}: write "${value}" in quotes.`;
        this.#report("never-true", message, node);
        continue;
      }
      if (typeof value === "string" && other.kind === "number") {
        const text = JSON.stringify(value);
        const instead = /^-?\d+(?:\.\d+)?$/.test(value) ? `: write ${value} without quotes` : "";
        const message = `A number is compared with the text ${text}, which is ${never}${instead}.`;
        this.#report("never-true", message, node);
        continue;
      }
      const why = other.refuses?.(value);
      if (why !== undefined) {
        const message = `${other.label} is never ${JSON.stringify(value)}, so this is ${never}: ${why}.`;
        this.#report("never-true", message, node);
      }
    }
  }

  /** A value of a message that only holds texts, as the message has it. */
  #isRaw(shape: Shape): boolean {
    return this.#texts && shape.read && (shape.kind === undefined || shape.kind === "text");
  }

  #call(node: Node, context: Shape | undefined, scope: Scope): Shape | undefined {
    const procedure = node["procedure"];
    const given = list(node["arguments"]);
    const named = isNode(procedure) && procedure["type"] === "variable";
    const name = named && !scope.has(String(procedure["value"])) ? String(procedure["value"]) : "";
    if (name === "" || KNOWN.has(name)) this.read(procedure, context, scope);
    else {
      // It fails by itself, but only in a document that gets there.
      const near = closest(name, [...scope.keys(), ...KNOWN]);
      const meant = near === undefined ? "" : ` Did you mean $${near}()?`;
      this.#report("unknown-variable", `There is no function $${name}().${meant}`, node);
    }
    if (name === "lookup") {
      const values = this.#looksUp(given);
      if (values !== undefined) {
        this.read(given[1], context, scope);
        return plain("text");
      }
    }
    const first = this.read(given[0], context, scope);
    for (const argument of given.slice(1)) {
      if (isNode(argument) && argument["type"] === "lambda" && GOES_THROUGH.has(name)) {
        const items = name === "sort" ? [first, first] : [first];
        this.#lambda(argument, items, context, scope);
      } else this.read(argument, context, scope);
    }
    if (name === "toMillis" || name === "fromMillis") this.#dates(name, node, given, first);
    if (GIVES_ITS_LIST.has(name)) return first;
    const kind = Object.hasOwn(GIVES, name) ? GIVES[name] : undefined;
    return kind === undefined ? undefined : plain(kind);
  }

  /** The table of `$lookup($lookups.units, key)`, with a key that is there when it is a literal. */
  #looksUp(given: readonly unknown[]): Readonly<Record<string, string>> | undefined {
    const [table, key] = given;
    const steps = isNode(table) && table["type"] === "path" ? list(table["steps"]) : [];
    const [variable, name] = steps.filter(isNode);
    if (variable?.["value"] !== "lookups" || name?.["type"] !== "name") return undefined;
    const values = this.#table(name);
    const literal = isNode(key) ? literalOf(key) : undefined;
    if (values !== undefined && literal !== undefined && !Object.hasOwn(values, String(literal))) {
      const near = closest(String(literal), Object.keys(values));
      const meant = near === undefined ? "" : ` Did you mean "${near}"?`;
      const message = `The lookup table ${String(name["value"])} has no key ${JSON.stringify(literal)}.${meant}`;
      this.#report("unknown-lookup", message, key as Node);
    }
    return values;
  }

  #dates(name: string, node: Node, given: readonly unknown[], first: Shape | undefined): void {
    const picture = given[1];
    if (name === "toMillis" && given.length === 1 && first?.read && /\bDTM\b/.test(first.label)) {
      const message =
        'A date of this message is not written as 2030-10-15, the only form $toMillis() reads without a picture: read it with its format, as in $fromEdiDate(DTM[e1.c1 = "137"].e1).';
      this.#report("date-without-picture", message, node);
    }
    const text = isNode(picture) && picture["type"] === "string" ? String(picture["value"]) : "";
    if (name === "toMillis" && /\[Y(?:[0-9#]{2}|[0-9#]*,\s*(?:\d+-)?2)\]/.test(text)) {
      const message =
        'A year of two digits is read in the 1900s: 30 gives 1930. Put the century before the date, or read it with its format: $fromEdiDate(date, "101") reads 301015.';
      this.#report("two-digit-year", message, picture as Node);
    }
  }

  #lambda(
    node: Node,
    given: readonly (Shape | undefined)[],
    context: Shape | undefined,
    outer: Scope,
  ): undefined {
    const scope = new Map(outer);
    for (const [i, parameter] of list(node["arguments"]).entries()) {
      if (isNode(parameter)) scope.set(String(parameter["value"]), given[i]);
    }
    this.read(node["body"], context, scope);
    return undefined;
  }
}

/** Whether a predicate is a condition, and not a place in the list. */
const isCondition = (filter: unknown): boolean =>
  isNode(filter) && isNode(filter["expr"]) && filter["expr"]["type"] !== "number";

/** The one name that an operand is, such as `BY` in `e1 = BY`. */
function bareName(node: unknown): Node | undefined {
  if (!isNode(node) || node["type"] !== "path") return undefined;
  const steps = list(node["steps"]).filter(isNode);
  const [step] = steps;
  const bare = steps.length === 1 && step?.["type"] === "name" && step["stages"] === undefined;
  return bare && node["group"] === undefined ? step : undefined;
}

const isError = (node: unknown): boolean =>
  isNode(node) &&
  node["type"] === "function" &&
  isNode(node["procedure"]) &&
  node["procedure"]["value"] === "error";

function literalOf(node: Node): Literal | undefined {
  const { type, value } = node;
  if (type === "string" || type === "number") return value as Literal;
  if (type === "value" && typeof value === "boolean") return value;
  return undefined;
}

/**
 * The values an expression can give, for those that are written in the mapping: constants, and the
 * values of a lookup table, with its name.
 */
function literalsOf(node: unknown, lookups: Mapping["lookups"]): [Literal, Node, table?: string][] {
  if (!isNode(node) || node["predicate"] !== undefined || node["group"] !== undefined) return [];
  const literal = literalOf(node);
  if (literal !== undefined) return [[literal, node]];
  if (node["type"] === "condition") {
    return [node["then"], node["else"]].flatMap((branch) => literalsOf(branch, lookups));
  }
  if (node["type"] === "block") return literalsOf(list(node["expressions"]).at(-1), lookups);
  if (node["type"] === "function" && isNode(node["procedure"])) {
    const [table] = list(node["arguments"]);
    const steps = isNode(table) ? list(table["steps"]).filter(isNode) : [];
    if (node["procedure"]["value"] !== "lookup" || steps[0]?.["value"] !== "lookups") return [];
    const name = String(steps[1]?.["value"]);
    const values = lookups !== undefined && Object.hasOwn(lookups, name) ? lookups[name] : {};
    return Object.values(values ?? {}).map((value) => [value, node, name]);
  }
  return [];
}

/** Whether the value of an expression is a text put together with `&` or a template. */
function joinsText(node: unknown): boolean {
  if (!isNode(node)) return false;
  if (node["type"] === "template") return true;
  if (node["type"] === "binary") return node["value"] === "&";
  if (node["type"] === "block") return joinsText(list(node["expressions"]).at(-1));
  return false;
}

/** Whether an expression has a regular expression, whose search nothing in this process can stop. */
function hasPattern(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasPattern);
  return isNode(node) && (node["type"] === "regex" || Object.values(node).some(hasPattern));
}

/** Whether an expression reads its input: a name, or `$`. */
function readsInput(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(readsInput);
  if (!isNode(node)) return false;
  if (node["type"] === "name") return true;
  return Object.entries(node).some(([key, child]) => key !== "position" && readsInput(child));
}

/** The mistakes of a mapping that no fixture needs to show, in the order of its fields. */
export async function lintMapping(
  mapping: LintedMapping,
  options: LintOptions = {},
): Promise<Finding[]> {
  // Refuses an expression that does not parse, with the error that says why.
  compileMapping(mapping);
  const { flow, lookups, fixtures = [] } = mapping;
  const inbound = flow?.direction === "inbound";
  const documentType = String(flow?.canonical?.documentType ?? "");
  const schemas = options.canonical?.(documentType);
  const canonical =
    schemas === undefined
      ? undefined
      : schemaShape(schemas[0], schemas.slice(1), `a canonical ${documentType}`);
  const syntax = flow?.message?.syntax;
  const message = syntax === "edifact" ? edifactShape() : undefined;
  const samples = sampleShape(
    fixtures.map((fixture) => fixture.input),
    "the input of the fixtures",
  );
  const input = (inbound ? message : canonical) ?? samples;
  const output = inbound ? canonical : message;

  /** With the table a finding is about, which another field may read for its other values. */
  const findings: (Finding & { readonly table?: string })[] = [];
  const readers = new Map<string, Set<string>>();
  let anyTable = false;
  const usedBy = (field: string) => (table: string | null) => {
    if (table === null) anyTable = true;
    else readers.set(table, (readers.get(table) ?? new Set()).add(field));
  };
  const texts = inbound && syntax === "edifact";

  const readField = (
    source: string,
    field: string,
    context: Shape | undefined,
    target?: Shape,
  ): Reader & { shape?: Shape } => {
    const said = new Set<string>();
    const report = (rule: LintRule, text: string, node: Node, table?: string): void => {
      const position = typeof node["position"] === "number" ? node["position"] : null;
      // JSONata's tree holds the left side of `??` twice.
      const key = `${rule} ${position} ${text}`;
      if (said.has(key)) return;
      said.add(key);
      const finding = { rule, field, message: text, expression: source, position };
      findings.push(table === undefined ? finding : { ...finding, table });
    };
    const ast: unknown = jsonata(source).ast();
    const reader = new Reader({ root: input, lookups, report, uses: usedBy(field), texts });
    const shape = reader.read(ast, context, new Map());
    if (target !== undefined) {
      for (const [value, node, table] of literalsOf(ast, lookups)) {
        const why = target.refuses?.(value);
        if (why !== undefined) {
          const says = `${target.label} cannot be ${JSON.stringify(value)}: ${why}.`;
          report("wrong-value", says, node, table);
        }
      }
      // An element of a message is a text or an object, which the registry knows, and no number.
      const isText = shape?.kind === "text" || (texts && shape?.read && shape.kind === undefined);
      if (target.kind === "number" && isText) {
        report(
          "wrong-kind",
          `${target.label} is a number, and this gives a text: put it in $number().`,
          ast as Node,
        );
      }
      // A whole number is written as it is in an EDIFACT message, not in a canonical document.
      if (inbound && target.kind === "text" && shape?.kind === "number") {
        report(
          "wrong-kind",
          `${target.label} is a text, and this gives a number: copy the text of the message, or write it with $string() or $formatNumber().`,
          ast as Node,
        );
      }
    }
    return Object.assign(reader, shape === undefined ? {} : { shape });
  };

  const visit = async (
    fields: Readonly<Record<string, FieldNode>>,
    path: string,
    context: Shape | undefined,
    target: Shape | undefined,
  ): Promise<void> => {
    for (const [name, node] of Object.entries(fields)) {
      const field = path === "" ? name : `${path}.${name}`;
      const child = target?.child(name);
      if (child === "none" && target !== undefined) {
        const near = target.nearest(name);
        const meant = near === undefined ? "" : ` Did you mean ${near}?`;
        findings.push({
          rule: "unknown-field",
          field,
          message: `There is no ${name} in ${target.label}.${meant}`,
          position: null,
        });
      }
      const under = child === "none" ? undefined : child;
      if (node.expression !== undefined) {
        const { readsWhatIsThere } = readField(node.expression, field, context, under);
        const text = readsWhatIsThere ? undefined : await textWithoutValue(node.expression);
        if (text !== undefined) findings.push({ ...text, field });
        continue;
      }
      const item =
        node.forEach === undefined ? context : readField(node.forEach, field, context).shape;
      await visit(node.fields ?? {}, field, item, under);
    }
  };
  await visit(mapping.fields, "", input, output);

  for (const name of Object.keys(lookups ?? {})) {
    if (!readers.has(name) && !anyTable) {
      findings.push({
        rule: "unused-lookup",
        field: null,
        message: `No expression reads the lookup table ${name}: remove it, or use it as $lookup($lookups.${name}, code).`,
        position: null,
      });
    }
  }
  // A table that several fields read has values for each: none has to accept them all.
  return findings
    .filter(({ table }) => table === undefined || (readers.get(table)?.size === 1 && !anyTable))
    .map(({ table: _table, ...finding }) => finding);
}

/**
 * A text put together with `&` from values that are missing: only the separators are left, `--` for
 * a date whose segment is not there. Found by running the expression on an empty input, for one
 * that reads only what may be missing: a qualifier, a property that is not required. Words or digits
 * beside the separators may be meant: a prefix, a count of nothing.
 */
async function textWithoutValue(expression: string): Promise<Omit<Finding, "field"> | undefined> {
  const ast: unknown = jsonata(expression).ast();
  if (!joinsText(ast) || !readsInput(ast) || hasPattern(ast)) return undefined;
  try {
    const { value } = await compileMapping({ fields: { value: { expression } } }).run({});
    if (typeof value !== "string" || !/^[^\p{L}\p{N}]+$/u.test(value)) return undefined;
    return {
      rule: "text-without-value",
      message: `When what it reads is missing, this gives ${JSON.stringify(value)} rather than nothing: test the value first, as in $d ? $substring($d, 0, 4) & "-" & ...`,
      expression,
      position: null,
    };
  } catch (error) {
    // It refuses an empty input, which is a guard.
    if (error instanceof MappingError) return undefined;
    throw error;
  }
}
