import { Allowance } from "./allowance.ts";
import { MappingError, overLimit, withDetails } from "./errors.ts";
import { compileExpression, type Expression, functionsFor, type Run } from "./expression.ts";
import { DEFAULT_LIMITS, type Limits } from "./limits.ts";
import type { RecentlyUsed } from "./recently-used.ts";
import { isFunction, Scale } from "./weigh.ts";

/** A field of a mapping (contracts/mapping): a leaf with an expression, or a group of fields. */
export interface FieldNode {
  readonly expression?: string;
  readonly forEach?: string;
  readonly fields?: Readonly<Record<string, FieldNode>>;
  readonly confidence?: "high" | "medium" | "low";
}

/** What the runner reads of a mapping document: its lookup tables and its fields. */
export interface Mapping {
  readonly lookups?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly fields: Readonly<Record<string, FieldNode>>;
}

interface CompiledNode {
  readonly name: string;
  readonly expression?: Expression;
  readonly forEach?: { readonly source: string; readonly expression: Expression };
  readonly fields?: readonly CompiledNode[];
}

export interface JsonOptions {
  /** The time of this document, in milliseconds, when it is not that of the limits. */
  readonly timeoutMs?: number;
  /** Sees the output before it is text, and throws to refuse it. */
  readonly inspect?: (output: unknown) => void;
}

/** A mapping whose expressions are parsed once, to run on any number of documents. */
export interface CompiledMapping {
  /** The output for one input document, as JSON data. Throws a {@link MappingError}. */
  run(input: unknown): Promise<Record<string, unknown>>;
  /**
   * The same output as JSON text, for a caller that writes it to a file.
   */
  runToJson(input: unknown, options?: JsonOptions): Promise<string>;
}

/**
 * The lookup tables of a mapping, copied and frozen at every depth (#539): every document of the
 * mapping reads the same tables, which no expression can change for the documents that follow
 * (the transform operator, with `$clone` bound to a function that gives its argument, would
 * otherwise change them in place), and the caller's object is left alone. The tables are JSON.
 */
function frozenCopy<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value)) as T;
  const stack: unknown[] = [copy];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === "object" && item !== null) {
      Object.freeze(item);
      // One at a time: spreading a table of a million values would overflow the call stack.
      for (const value of Object.values(item)) stack.push(value);
    }
  }
  return copy;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The shape the runner relies on, so that a mapping that skipped its schema fails with a message
 * instead of a TypeError, and its size, before anything is parsed: the api compiles a mapping it is
 * given, in a process of its own. The schema of contracts/mapping says more: validate against it first.
 */
function checkShape(mapping: unknown, limits: Limits): void {
  const fail = (field: string | null, message: string) =>
    new MappingError({ code: "INVALID_MAPPING", message, field, position: null });
  if (!isRecord(mapping)) throw fail(null, "A mapping is an object.");
  const lookups = mapping["lookups"];
  if (lookups !== undefined) {
    const tables = isRecord(lookups) ? Object.values(lookups) : [null];
    const strings = (table: unknown) =>
      isRecord(table) && Object.values(table).every((value) => typeof value === "string");
    if (!tables.every(strings)) {
      throw fail(null, "lookups holds tables of string keys to string values.");
    }
  }
  let count = 0;
  let length = 0;
  const measureText = (text: string, field: string): void => {
    if (text.length > limits.maxExpressionLength) {
      throw overLimit("maxExpressionLength", limits, field);
    }
    length += text.length;
    if (length > limits.maxMappingLength) throw overLimit("maxMappingLength", limits, field);
  };
  const visit = (fields: unknown, path: string, depth: number): void => {
    if (!isRecord(fields) || Object.keys(fields).length === 0) {
      throw fail(path || null, "fields is an object of at least one field.");
    }
    if (depth > limits.maxNesting) throw overLimit("maxNesting", limits, path);
    for (const [name, node] of Object.entries(fields)) {
      const field = path === "" ? name : `${path}.${name}`;
      count += 1;
      if (count > limits.maxFields) throw overLimit("maxFields", limits, field);
      if (!isRecord(node)) throw fail(field, "A field is an object.");
      const { expression, forEach, fields: children } = node;
      if ((expression === undefined) === (children === undefined)) {
        throw fail(field, "A field has either an expression or fields.");
      }
      if (expression !== undefined && typeof expression !== "string") {
        throw fail(field, "An expression is text.");
      }
      if (forEach !== undefined && (typeof forEach !== "string" || children === undefined)) {
        throw fail(field, "forEach is text, in a field that has fields.");
      }
      for (const text of [expression, forEach]) {
        if (typeof text === "string") measureText(text, field);
      }
      if (children !== undefined) visit(children, field, depth + 1);
    }
  };
  visit(mapping["fields"], "", 1);
}

function compileFields(
  fields: Readonly<Record<string, FieldNode>>,
  path: string,
  compile: (source: string, field: string) => Expression,
): CompiledNode[] {
  return Object.entries(fields).map(([name, node]) => {
    const field = path === "" ? name : `${path}.${name}`;
    if (node.expression !== undefined) {
      return { name, expression: compile(node.expression, field) };
    }
    const compiled = compileFields(node.fields ?? {}, field, compile);
    return node.forEach === undefined
      ? { name, fields: compiled }
      : {
          name,
          forEach: { source: node.forEach, expression: compile(node.forEach, field) },
          fields: compiled,
        };
  });
}

/** What a caller that compiles many mappings gives to all of them. */
export interface Surroundings {
  /**
   * The time of a processor used so far, in milliseconds, for the time limit to count that one: see
   * {@link Allowance}.
   */
  readonly spent?: () => number;
  /**
   * The expressions compiled so far, by their text. The mappings of several partners are for the most
   * part the same expressions, which are compiled once for all of them; and a mapping then finds its
   * own again for each document instead of holding them, so that this is all there is in memory. For
   * one set of limits: an expression is compiled with its own.
   */
  readonly expressions?: RecentlyUsed<Expression>;
}

/** Gives the same value each time. Outside of where it is used, whose variables it would keep alive. */
const always =
  <T>(value: T) =>
  (): T =>
    value;

/** Where the evaluation is in the input: what `$` and `$index` are, and how it got there. */
interface Place {
  readonly context: unknown;
  readonly index: number;
  /** In words, such as `item 2 of SG25`, or empty outside any `forEach`. */
  readonly from: string;
}

/** An expression in a message: a `forEach` is most often a path, a long one is cut. */
const shortened = (source: string): string => {
  const line = source.replace(/\s+/g, " ").trim();
  return line.length > 40 ? `${line.slice(0, 40)}...` : line;
};

/** What is left of the output budget of one document, in characters of JSON. */
interface Budget {
  left: number;
}

/**
 * Counts what a value adds to the output, as JSON, before anything is serialized: an output whose
 * parts are shared in memory can be small there and huge as JSON, and serializing it in one
 * allocation would abort the process. Refuses a function, and a number that is not finite, which
 * JSON cannot hold: `NaN` would come out as `null`, where a field that gives nothing is left out.
 */
function measure(value: unknown, field: string, budget: Budget, limits: Limits): void {
  const fail = (message: string) => {
    const reason = "NOT_DATA";
    return new MappingError({ code: "EXPRESSION_FAILED", message, field, position: null, reason });
  };
  const count = (item: unknown, depth: number): void => {
    if (typeof item === "string") budget.left -= item.length + 2;
    else if (typeof item === "number" && !Number.isFinite(item)) {
      throw fail(
        "The expression gives a number that is not one (NaN or infinity), which JSON cannot hold.",
      );
    } else if (isFunction(item)) {
      throw fail(
        "The expression gives a function, and a function cannot be part of the output: call it.",
      );
    } else if (item === null || typeof item !== "object") budget.left -= 8;
    else {
      if (depth > limits.maxNesting) throw overLimit("maxNesting", limits, field);
      budget.left -= 2;
      if (Array.isArray(item)) {
        for (const child of item) {
          budget.left -= 1;
          count(child, depth + 1);
        }
      } else {
        for (const key of Object.keys(item)) {
          budget.left -= key.length + 4;
          count((item as Record<string, unknown>)[key], depth + 1);
        }
      }
    }
    if (budget.left < 0) throw overLimit("maxOutputSize", limits, field);
  };
  count(value, 1);
}

/**
 * Parses the expressions of a mapping and checks that they call no unavailable function. Pure:
 * no Node.js API, so that the browser preview runs exactly what the translator runs. It applies
 * the evaluation rules of contracts/mapping/README.md, as the reference evaluator of
 * `@libredi/contracts` states them. The limits are checked between two steps of an evaluation, and
 * the size of every value is bounded so that a step ends: all but a regular expression that
 * backtracks, which is stopped only by the worker pool of `@libredi/mapping/pool`.
 */
export function compileMapping(
  mapping: Mapping,
  limits: Limits = DEFAULT_LIMITS,
  { spent, expressions: shared }: Surroundings = {},
): CompiledMapping {
  checkShape(mapping, limits);
  const functions = functionsFor(limits);
  const compile = (source: string, field: string): Expression => {
    const known = shared?.get(source);
    if (known !== undefined) return known;
    try {
      const expression = compileExpression(source, limits, functions);
      shared?.set(source, expression);
      return expression;
    } catch (error) {
      throw error instanceof MappingError ? withDetails(error, { field }) : error;
    }
  };
  const link = () => compileFields(mapping.fields, "", compile);
  // All of them before the document, now or as it comes: an expression that is wrong is refused even in
  // a branch that no document takes.
  const rootOf = shared === undefined ? always(link()) : link;
  const lookups = frozenCopy(mapping.lookups ?? {});

  return {
    async run(input) {
      // As JSON: no undefined, no function, no reference into the input.
      return JSON.parse(await this.runToJson(input)) as Record<string, unknown>;
    },

    async runToJson(input, { timeoutMs = limits.timeoutMs, inspect } = {}) {
      // Before its time begins: it is not for this document if they have to be compiled again.
      const root = rootOf();
      const run: Run = {
        time: new Allowance(timeoutMs, spent),
        scale: new Scale(limits),
        over: false,
        last: undefined,
      };
      const budget: Budget = { left: limits.maxOutputSize };

      const evaluate = async (
        expression: Expression,
        field: string,
        { context, index, from }: Place,
      ): Promise<unknown> => {
        try {
          return await expression.evaluate(context, { root: input, lookups, index }, run);
        } catch (error) {
          if (!(error instanceof MappingError)) throw error;
          const message = from === "" ? error.message : `${error.message} (${from})`;
          throw withDetails(error, { field, message });
        }
      };

      const build = async (
        nodes: readonly CompiledNode[],
        path: string,
        place: Place,
      ): Promise<Record<string, unknown> | undefined> => {
        const entries: [string, unknown][] = [];
        for (const node of nodes) {
          const field = path === "" ? node.name : `${path}.${node.name}`;
          const value = await evaluateNode(node, field, place);
          if (value !== undefined) entries.push([node.name, value]);
        }
        // fromEntries defines the properties: a field named __proto__ is a field like another.
        return entries.length > 0 ? Object.fromEntries(entries) : undefined;
      };

      const evaluateNode = async (
        node: CompiledNode,
        field: string,
        place: Place,
      ): Promise<unknown> => {
        if (node.expression !== undefined) {
          const value = await evaluate(node.expression, field, place);
          measure(value, field, budget, limits);
          return value;
        }
        const fields = node.fields ?? [];
        if (node.forEach === undefined) return build(fields, field, place);
        const selected = await evaluate(node.forEach.expression, field, place);
        const items = selected == null ? [] : Array.isArray(selected) ? selected : [selected];
        // One item after the other, so that the error reported is always that of the first item.
        const objects: Record<string, unknown>[] = [];
        for (const [index, context] of items.entries()) {
          const outer = place.from === "" ? "" : `, ${place.from}`;
          const from = `item ${index + 1} of ${shortened(node.forEach.source)}${outer}`;
          const built = await build(fields, `${field}[${index}]`, { context, index, from });
          if (built !== undefined) objects.push(built);
        }
        return objects.length > 0 ? objects : undefined;
      };

      const whole: Place = { context: input, index: 0, from: "" };
      const output = (await build(root, "", whole)) ?? {};
      inspect?.(output);
      const text = JSON.stringify(output);
      // `measure` counts characters as they are: written as JSON, a quote takes two and a control
      // character six.
      if (text.length > limits.maxOutputSize) throw overLimit("maxOutputSize", limits);
      return text;
    },
  };
}
