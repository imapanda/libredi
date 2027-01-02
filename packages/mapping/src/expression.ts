import jsonata from "jsonata";
import { toMillisUtc } from "./dates.ts";
import { MappingError, overLimit, toMappingError } from "./errors.ts";
import {
  boundedClone,
  boundedJoin,
  boundedPad,
  boundedReplace,
  boundedString,
  type Focus,
  guarded,
  linearDistinct,
  linearSpread,
  nativeSort,
} from "./functions.ts";
import type { Limits } from "./limits.ts";
import type { Scale } from "./weigh.ts";

/*
 * One expression of a mapping: parsed once, checked for the functions it may not call, and given
 * the functions and the hook that bound each step of its evaluations.
 */

/**
 * Functions a mapping may not call: their result is not a function of the input, or they run
 * text as code. contracts/mapping/README.md lists them.
 */
export const UNAVAILABLE_FUNCTIONS: readonly string[] = [
  "eval",
  "now",
  "millis",
  "random",
  "shuffle",
];

/** The other functions of JSONata: each asks, when it is called, whether the document may go on. */
export const FUNCTIONS: readonly string[] =
  "abs append assert average base64decode base64encode boolean ceil clone contains count decodeUrl decodeUrlComponent distinct each encodeUrl encodeUrlComponent error exists filter floor formatBase formatInteger formatNumber fromMillis join keys length lookup lowercase map match max merge min not number pad parseInteger power reduce replace reverse round sift single sort split spread sqrt string substring substringAfter substringBefore sum toMillis trim type uppercase zip".split(
    " ",
  );

export type Expression = ReturnType<typeof jsonata>;

/** What a mapping cannot name: a variable has no space, so no expression reads or binds this one. */
export const RUN = " run";

/** One document being mapped, as the hook of its evaluations finds it, bound to {@link RUN}. */
export interface Run {
  /** When its time is over, as `Date.now()` gives it. */
  readonly deadline: number;
  readonly scale: Scale;
  /** The document has failed: what JSONata still evaluates of it must stop. */
  over: boolean;
}

/** The run an evaluation belongs to, looked up once for each evaluation: every step asks for it. */
const runOf = ({ base }: Focus["environment"]): Run => {
  const evaluation = base as typeof base & { run?: Run };
  evaluation.run ??= base.lookup(RUN) as Run;
  return evaluation.run;
};
const scaleOf = (focus: Focus): Scale => runOf(focus.environment).scale;

/** Stops a document whose time is over, or that has failed elsewhere. */
function checkTime(run: Run, limits: Limits): void {
  if (run.over) throw new Error("The document has already failed.");
  if (Date.now() > run.deadline) throw overLimit("timeoutMs", limits);
}

/** What the compiler reads in the syntax tree of an expression. */
interface Analysis {
  /** The variables it reads where nothing in it has bound them: those come from outside. */
  readonly free: ReadonlySet<string>;
  /**
   * The steps whose value is weighed: those that can put a value inside another one (a list or an
   * object constructor, a grouping, a function), and those whose value JSONata then reads whole.
   */
  readonly weighed: ReadonlySet<object>;
}

const isNode = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Operators that read both sides whole: `&` writes them as text, `=` and `!=` compare them. */
const READS_WHOLE: ReadonlySet<unknown> = new Set(["&", "=", "!="]);
const BUILDS: ReadonlySet<unknown> = new Set(["unary", "function", "apply"]);

/** The expressions of the items of a list literal, or of the values of an object literal. */
function literalParts(node: Record<string, unknown>): unknown[] {
  if (node["value"] === "[") return (node["expressions"] as unknown[]) ?? [];
  if (node["value"] !== "{") return [];
  return ((node["lhs"] as unknown[][]) ?? []).map((pair) => pair[1]);
}

/**
 * Reads the syntax tree of an expression once. Scopes are followed as JSONata has them: a binding
 * (`:=`) holds from where it is made to the end of its block `( ... )`, a parameter inside its
 * function, and `@$` and `#$` in the rest of their path. So a name bound in one branch and read in
 * another, or before it is bound, is free. What follows a node, a predicate `[...]` or a grouping
 * `{...}`, is outside the scope the node opens.
 */
function analyse(ast: unknown): Analysis {
  const free = new Set<string>();
  const weighed = new Set<object>();
  const inLiteral = new Set<unknown>();
  const nameOf = (variable: unknown): unknown => (variable as { value?: unknown } | null)?.value;

  const weigh = (node: Record<string, unknown>): void => {
    const { type } = node;
    if (BUILDS.has(type) || node["group"] !== undefined) weighed.add(node);
    // A literal inside another one goes straight into it, and is weighed with it.
    if (type === "unary") for (const part of literalParts(node)) inLiteral.add(part);
    if (type === "binary" && READS_WHOLE.has(node["value"])) {
      for (const side of [node["lhs"], node["rhs"]]) if (isNode(side)) weighed.add(side);
    }
    if (type === "template") {
      for (const part of (node["parts"] as unknown[]) ?? []) {
        if (isNode(part) && isNode(part["expression"])) weighed.add(part["expression"]);
      }
    }
  };

  // JSONata's tree may share an object between two places: each is read once.
  const seen = new Set<object>();
  const visitAll = (
    node: Record<string, unknown>,
    scope: Set<string>,
    except: readonly string[] = [],
  ): void => {
    for (const [key, child] of Object.entries(node)) {
      if (!except.includes(key)) visit(child, scope);
    }
  };
  const visit = (node: unknown, scope: Set<string>): void => {
    if (!isNode(node) || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item, scope);
      return;
    }
    weigh(node);
    const { type } = node;
    if (type === "variable") {
      const name = String(node["value"]);
      if (name !== "" && !scope.has(name)) free.add(name);
      visitAll(node, scope);
    } else if (type === "block") {
      const inner = new Set(scope);
      for (const expression of (node["expressions"] as unknown[]) ?? []) visit(expression, inner);
      visitAll(node, scope, ["expressions"]);
    } else if (type === "bind") {
      const name = nameOf(node["lhs"]);
      const rhs = node["rhs"];
      // A function bound to a name may call itself by that name.
      const self = isNode(rhs) && rhs["type"] === "lambda" && typeof name === "string";
      visit(rhs, self ? new Set([...scope, name as string]) : scope);
      if (typeof name === "string") scope.add(name);
      visitAll(node, scope, ["lhs", "rhs"]);
    } else if (type === "lambda") {
      const inner = new Set(scope);
      for (const parameter of (node["arguments"] as unknown[]) ?? []) {
        const name = nameOf(parameter);
        if (typeof name === "string") inner.add(name);
      }
      visit(node["body"], inner);
      visitAll(node, scope, ["arguments", "body", "signature"]);
    } else if (type === "path") {
      const inner = new Set(scope);
      for (const step of (node["steps"] as unknown[]) ?? []) {
        if (isNode(step)) {
          for (const key of ["focus", "index"]) {
            if (typeof step[key] === "string") inner.add(step[key] as string);
          }
        }
        visit(step, inner);
      }
      visitAll(node, inner, ["steps"]);
    } else {
      visitAll(node, scope);
    }
  };
  visit(ast, new Set());
  return {
    free,
    weighed: new Set([...weighed].filter((node) => !inLiteral.has(node) || !isLiteral(node))),
  };
}

/**
 * How deep the evaluations of an expression can nest: as deep as its syntax tree, unless it writes
 * a function, which may call itself (`function`, and the transform operator, whose parts are
 * evaluated at each call). `Infinity` then, or for a tree that holds itself.
 */
function nesting(ast: unknown): number {
  const known = new Map<object, number>();
  const visit = (node: unknown): number => {
    if (!isNode(node)) return 0;
    const before = known.get(node);
    if (before !== undefined) return before;
    const { type } = node;
    if (type === "lambda" || type === "transform") return Number.POSITIVE_INFINITY;
    known.set(node, Number.POSITIVE_INFINITY); // while it is being read: met again, it holds itself
    let deepest = 0;
    for (const child of Object.values(node)) deepest = Math.max(deepest, visit(child));
    // An array is not evaluated, its items are.
    const depth = Array.isArray(node) ? deepest : deepest + 1;
    known.set(node, depth);
    return depth;
  };
  return visit(ast);
}

const isLiteral = (node: object): boolean => (node as { type?: unknown }).type === "unary";

const unavailable = (name: string, field: string | null): MappingError =>
  new MappingError({
    code: "UNAVAILABLE_FUNCTION",
    message: `$${name}() is not available in a mapping`,
    field,
    position: null,
  });

/** The hooks of JSONata, before and after each step of an evaluation. */
const ENTRY = Symbol.for("jsonata.__evaluate_entry");
const EXIT = Symbol.for("jsonata.__evaluate_exit");

const assign = (expression: Expression, name: string | symbol, value: unknown): void =>
  expression.assign(name as string, value);

/** A function as JSONata holds it, with its signature parsed. */
interface Definition {
  readonly implementation: Parameters<typeof guarded>[1];
}

/** The functions of the runner, by name, as JSONata holds them. */
export type Definitions = readonly (readonly [string, unknown])[];

/**
 * How to look up the functions of an expression. JSONata gives a definition only to an evaluation,
 * whose first step runs before `evaluate` returns.
 */
function lookupIn(expression: Expression): (name: string) => Definition {
  let base: Focus["environment"]["base"] | undefined;
  assign(
    expression,
    ENTRY,
    (_node: unknown, _input: unknown, environment: Focus["environment"]) => {
      base = environment.base;
    },
  );
  void expression.evaluate(undefined);
  return (name) => {
    const definition = base?.lookup(name);
    if (definition === undefined) throw new Error(`JSONata has no function $${name}.`);
    return definition as Definition;
  };
}

const defined = new WeakMap<Limits, Definitions>();

/**
 * The functions that every expression has in the place of JSONata's own, defined once for the same
 * limits: `registerFunction` on each expression would parse their signatures again, and keep 13 KB
 * more for each.
 */
export function functionsFor(limits: Limits): Definitions {
  const known = defined.get(limits);
  if (known !== undefined) return known;
  const source = jsonata("1");
  const define = (name: string, implementation: unknown, signature?: string): void =>
    source.registerFunction(name, implementation as () => unknown, signature);
  // Shadows each of them in case a name reaches it another way than the compiler looks for.
  for (const name of UNAVAILABLE_FUNCTIONS) {
    define(name, () => {
      throw unavailable(name, null);
    });
  }
  define("pad", boundedPad(limits), "<s-ns?:s>");
  define("toMillis", toMillisUtc, "<s-s?:n>");
  define("join", boundedJoin(limits), "<a<s>s?:s>");
  define("string", boundedString(limits), "<x-b?:s>");
  define("replace", boundedReplace(limits), "<s-(sf)(sf)n?:s>");
  define("clone", boundedClone(scaleOf), "<(oa)-:o>");
  define("distinct", linearDistinct(scaleOf), "<x:x>");
  define("spread", linearSpread(limits, scaleOf), "<x-:a<o>>");
  define("sort", nativeSort(), "<af?:a>");
  const check = (focus: Focus): void => checkTime(runOf(focus.environment), limits);
  const ours = lookupIn(source);
  const builtin = lookupIn(jsonata("1"));
  const definitions: Definitions = [
    ...UNAVAILABLE_FUNCTIONS.map((name) => [name, ours(name)] as const),
    ...FUNCTIONS.map((name) => {
      const known = ours(name);
      const { length } = builtin(name).implementation;
      const implementation = guarded(name, known.implementation, length, limits, check);
      return [name, { ...known, implementation }] as const;
    }),
  ];
  defined.set(limits, definitions);
  return definitions;
}

const NONE: ReadonlySet<object> = new Set();

/** Parses an expression, refuses the functions it may not call, and bounds its evaluations. */
export function compileExpression(
  source: string,
  field: string,
  limits: Limits,
  functions: Definitions,
): Expression {
  let expression: Expression;
  let analysis: Analysis;
  try {
    // No `timeout`: JSONata would count it for each expression, where the limit is the document's.
    const guardrails = { stack: limits.maxDepth, sequence: limits.maxSequence };
    expression = jsonata(source, guardrails);
    const ast = expression.ast();
    analysis = analyse(ast);
    // JSONata counts the evaluations that have started and not ended, and it starts the groups of
    // `rows{key: value}` all at once: more than a few hundred groups would count as a recursion
    // (#724). For an expression that cannot nest deeper than the limit, that count is only of what
    // is under way at once, and has a limit of its own. JSONata reads its options at each
    // evaluation, so the expression is not parsed again.
    if (nesting(ast) <= limits.maxDepth) guardrails.stack = limits.maxAtOnce;
  } catch (thrown) {
    throw toMappingError(thrown, field, limits);
  }
  // Refused when written, not only when reached: a branch the fixtures do not take is checked too.
  for (const name of UNAVAILABLE_FUNCTIONS) {
    if (analysis.free.has(name)) throw unavailable(name, field);
  }
  for (const [name, definition] of functions) assign(expression, name, definition);
  const weighed = analysis.weighed.size === 0 ? NONE : analysis.weighed;
  // After every step, which is where an evaluation can be stopped. Doubling a string with & would
  // otherwise reach hundreds of megabytes in a few steps, and the first use of it would allocate
  // them at once.
  const afterStep = (
    node: object,
    _input: unknown,
    environment: Focus["environment"],
    result: unknown,
  ): void => {
    const run = runOf(environment);
    checkTime(run, limits);
    if (typeof result === "string") {
      if (result.length > limits.maxStringLength) throw overLimit("maxStringLength", limits);
    } else if (typeof result === "object" && result !== null && weighed.has(node)) {
      run.scale.check(result);
    }
  };
  assign(expression, EXIT, afterStep);
  return expression;
}
