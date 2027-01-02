import jsonata from "jsonata";
import type { Allowance } from "./allowance.ts";
import { toMillisUtc } from "./dates.ts";
import {
  limitReached,
  MappingError,
  type MappingErrorData,
  overLimit,
  withDetails,
} from "./errors.ts";
import { explain, type JsonataError } from "./explain.ts";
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
  weighedMerge,
} from "./functions.ts";
import { LIBRARY } from "./library.ts";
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

type Jsonata = ReturnType<typeof jsonata>;

/** An expression of a mapping, parsed. */
export interface Expression {
  /** What it gives, in the run of a document, or a {@link MappingError} that explains why not. */
  evaluate(
    context: unknown,
    bindings: Readonly<Record<string, unknown>>,
    run: Run,
  ): Promise<unknown>;
}

/** What a mapping cannot name: a variable has no space, so no expression reads or binds this one. */
const RUN = " run";

/** One document being mapped, as the hook of its evaluations finds it, bound to {@link RUN}. */
export interface Run {
  readonly time: Allowance;
  readonly scale: Scale;
  /** The document has failed: what JSONata still evaluates of it must stop. */
  over: boolean;
  /** The step that ended last: what fails next is what it was evaluated for. */
  last: object | undefined;
  /** Steps that may be open beside one another and not inside: those of the groups of a grouping. */
  beside: number;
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
  if (run.time.isOver()) throw overLimit("timeoutMs", limits);
}

/** What the compiler reads in the syntax tree of an expression. */
interface Analysis {
  /**
   * The variables it reads where nothing in it has bound them, with the position of the first
   * reading of each: those come from outside.
   */
  readonly free: ReadonlyMap<string, number | null>;
  /**
   * The steps whose value is weighed: those that can put a value inside another one (a list or an
   * object constructor, a grouping, a function), and those whose value JSONata then reads whole.
   */
  readonly weighed: ReadonlySet<object>;
  /**
   * The expressions of the keys of each grouping, with the levels of the value of a group: JSONata
   * evaluates the values of all the groups side by side (#724).
   */
  readonly groups: ReadonlyMap<object, number>;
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
  const free = new Map<string, number | null>();
  const weighed = new Set<object>();
  const inLiteral = new Set<unknown>();
  const groups = new Map<object, number>();
  const nameOf = (variable: unknown): unknown => (variable as { value?: unknown } | null)?.value;

  const weigh = (node: Record<string, unknown>): void => {
    const { type } = node;
    const grouping =
      node["group"] ?? (type === "unary" && node["value"] === "{" ? node : undefined);
    for (const [key, value] of (isNode(grouping) ? grouping["lhs"] : []) as unknown[][]) {
      if (isNode(key)) groups.set(key, levelsOf(value));
    }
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
      if (name !== "" && !scope.has(name) && !free.has(name)) {
        free.set(name, typeof node["position"] === "number" ? node["position"] : null);
      }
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
    groups,
    weighed: new Set([...weighed].filter((node) => !inLiteral.has(node) || !isLiteral(node))),
  };
}

/** How many nodes of the syntax tree are one inside the other: as many steps are open at most. */
function levelsOf(node: unknown): number {
  if (!isNode(node)) return 0;
  let most = 0;
  for (const child of Object.values(node)) most = Math.max(most, levelsOf(child));
  return most + 1;
}

const isLiteral = (node: object): boolean => (node as { type?: unknown }).type === "unary";

const unavailable = (name: string, details: Partial<MappingErrorData> = {}): MappingError =>
  new MappingError({
    field: null,
    position: null,
    ...details,
    code: "UNAVAILABLE_FUNCTION",
    message: `$${name}() is not available in a mapping: the same message must always give the same output. Take the value from the message or from a lookup table.`,
  });

/** The hooks of JSONata, before and after each step of an evaluation. */
const ENTRY = Symbol.for("jsonata.__evaluate_entry");
const EXIT = Symbol.for("jsonata.__evaluate_exit");

const assign = (expression: Jsonata, name: string | symbol, value: unknown): void =>
  expression.assign(name as string, value);

/** A function as JSONata holds it, with its signature parsed. */
interface Definition {
  readonly implementation: Parameters<typeof guarded>[1];
  /** What it takes and gives, such as `<s-ns?:s>`. */
  readonly signature?: { readonly definition?: string };
}

/** The functions of the runner, by name, as JSONata holds them. */
export type Definitions = ReadonlyMap<string, Definition>;

/**
 * How to look up the functions of an expression. JSONata gives a definition only to an evaluation,
 * whose first step runs before `evaluate` returns.
 */
function lookupIn(expression: Jsonata): (name: string) => Definition {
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
      throw unavailable(name);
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
  for (const [name, [implementation, signature]] of Object.entries(LIBRARY)) {
    define(name, implementation, signature);
  }
  define("merge", weighedMerge(scaleOf), "<a<o>:o>");
  const check = (focus: Focus): void => checkTime(runOf(focus.environment), limits);
  const ours = lookupIn(source);
  const builtin = lookupIn(jsonata("1"));
  const definitions: Definitions = new Map([
    ...UNAVAILABLE_FUNCTIONS.map((name) => [name, ours(name)] as const),
    ...FUNCTIONS.map((name) => {
      const known = ours(name);
      const { length } = builtin(name).implementation;
      const implementation = guarded(name, known.implementation, length, limits, check);
      return [name, { ...known, implementation }] as const;
    }),
    ...Object.keys(LIBRARY).map((name) => {
      const known = ours(name);
      const { length } = known.implementation;
      const implementation = guarded(name, known.implementation, length, limits, check);
      return [name, { ...known, implementation }] as const;
    }),
  ]);
  defined.set(limits, definitions);
  return definitions;
}

const NONE: ReadonlySet<object> = new Set();

/** A call or an operator in the syntax tree of an expression. */
interface Call {
  readonly name: string;
  readonly position: number;
}

/** The innermost call or operator around the node that is looked for, or that is at a position. */
function callAround(ast: unknown, sought: object | number): Call | undefined {
  const seen = new Set<object>();
  const find = (node: unknown, around: Call | undefined): Call | undefined | false => {
    if (node === sought) return around;
    if (!isNode(node) || seen.has(node)) return false;
    seen.add(node);
    let call = around;
    if (typeof node["position"] === "number") {
      const { type, position } = node as { type?: unknown; position: number };
      const procedure = node["procedure"] as { value?: unknown } | undefined;
      if (type === "function") call = { name: String(procedure?.value ?? ""), position };
      if (type === "binary") call = { name: String(node["value"]), position };
      if (call !== around && position === sought) return call;
    }
    for (const child of Object.values(node)) {
      const found = find(child, call);
      if (found !== false) return found;
    }
    return false;
  };
  const found = find(ast, undefined);
  return found === false ? undefined : found;
}

/** Explains what JSONata threw while it parsed or evaluated an expression, and where. */
function explained(
  thrown: unknown,
  source: string,
  limits: Limits,
  functions: Definitions,
  ast?: unknown,
  last?: object,
): MappingError {
  const known = thrown instanceof MappingError ? thrown : limitReached(thrown, limits);
  const error = (typeof thrown === "object" && thrown !== null ? thrown : {}) as JsonataError;
  const given = typeof error.position === "number" ? error.position : null;
  if (known !== undefined) {
    // The time runs out anywhere: where it did says nothing.
    const position = known.limit === "timeoutMs" ? null : given;
    return withDetails(known, { expression: source, position });
  }
  if (typeof error.code !== "string") {
    const message = (thrown instanceof Error ? thrown.message : String(thrown)).slice(0, 300);
    const code = "EXPRESSION_FAILED";
    return new MappingError({ code, message, field: null, position: given, expression: source });
  }
  // JSONata gives the position of the outermost call, `$map` for a `$number` in the function it
  // applies, with the name of the innermost one. When they are not one call, the one that failed is
  // that for which the step that ended last was evaluated. Not always: the members of an object are
  // evaluated side by side, and the last step may be of another one.
  const named = (call: Call | undefined): boolean => call?.name === error.token;
  const inner =
    given === null ||
    last === undefined ||
    error.token === undefined ||
    named(callAround(ast, given))
      ? undefined
      : callAround(ast, last);
  const position = inner !== undefined && named(inner) ? inner.position : given;
  const { reason, message, reads, found } = explain({
    error,
    source,
    position,
    signatureOf: (name) => functions.get(name)?.signature?.definition,
    functions: [...FUNCTIONS, ...Object.keys(LIBRARY)],
  });
  return new MappingError({
    code: reason === "SYNTAX" ? "INVALID_EXPRESSION" : "EXPRESSION_FAILED",
    message,
    field: null,
    position,
    reason,
    expression: source,
    ...(reads === null ? {} : { reads }),
    ...(found === null ? {} : { found }),
  });
}

/** Parses an expression, refuses the functions it may not call, and bounds its evaluations. */
export function compileExpression(
  source: string,
  limits: Limits,
  functions: Definitions,
): Expression {
  let expression: Jsonata;
  let analysis: Analysis;
  try {
    // No `timeout`: JSONata would count it for each expression, where the limit is the document's.
    // No `stack`: it would count the groups of a grouping, side by side, as one inside the other.
    expression = jsonata(source, { sequence: limits.maxSequence });
    analysis = analyse(expression.ast());
  } catch (thrown) {
    throw explained(thrown, source, limits, functions);
  }
  // Refused when written, not only when reached: a branch the fixtures do not take is checked too.
  for (const name of UNAVAILABLE_FUNCTIONS) {
    const position = analysis.free.get(name);
    if (position !== undefined) throw unavailable(name, { position, expression: source });
  }
  for (const [name, definition] of functions) assign(expression, name, definition);
  const weighed = analysis.weighed.size === 0 ? NONE : analysis.weighed;
  const groups = analysis.groups.size === 0 ? undefined : analysis.groups;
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
    // A key was found: its group is evaluated beside the others.
    if (groups !== undefined) run.beside += groups.get(node) ?? 0;
    if (environment.base.depth > limits.maxDepth + run.beside) throw overLimit("maxDepth", limits);
    if (typeof result === "string") {
      if (result.length > limits.maxStringLength) throw overLimit("maxStringLength", limits);
    } else if (typeof result === "object" && result !== null && weighed.has(node)) {
      run.scale.check(result);
    }
    run.last = node;
  };
  assign(expression, EXIT, afterStep);
  return {
    async evaluate(context, bindings, run) {
      run.last = undefined;
      run.beside = 0;
      try {
        if (run.time.isOver()) throw overLimit("timeoutMs", limits);
        return (await expression.evaluate(context, { ...bindings, [RUN]: run })) ?? undefined;
      } catch (thrown) {
        // JSONata evaluates the members of an object side by side: when one fails, the others
        // would go on by themselves, in the time of the next document.
        run.over = true;
        throw explained(thrown, source, limits, functions, expression.ast(), run.last);
      }
    },
  };
}
