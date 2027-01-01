import jsonata from "jsonata";
import { MappingError, toMappingError } from "./errors.ts";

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

/** The limits of one document. Every one applies inside a worker and in the browser alike. */
export interface Limits {
  /** Most time for one document, in milliseconds. */
  readonly timeoutMs: number;
  /** Deepest nesting of JSONata evaluations, which recursion makes grow. */
  readonly maxDepth: number;
  /** Longest sequence an expression may build, the range operator `[1..n]` included. */
  readonly maxSequence: number;
  /** Most characters `$pad()` may add: it builds its padding in one allocation. */
  readonly maxPadLength: number;
  /** Longest string an expression, or a step of it, may give. */
  readonly maxStringLength: number;
  /**
   * Largest output, in characters of JSON, counted before the output is serialized: a part
   * shared in memory counts each time it appears, as it would be written.
   */
  readonly maxOutputSize: number;
}

export const DEFAULT_LIMITS: Limits = {
  timeoutMs: 1000,
  maxDepth: 500,
  maxSequence: 1_000_000,
  maxPadLength: 100_000,
  maxStringLength: 1_000_000,
  maxOutputSize: 10_000_000,
};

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

type Expression = ReturnType<typeof jsonata>;

interface CompiledNode {
  readonly name: string;
  readonly expression?: Expression;
  readonly forEach?: Expression;
  readonly fields?: readonly CompiledNode[];
}

/** A mapping whose expressions are parsed once, to run on any number of documents. */
export interface CompiledMapping {
  /** The output for one input document, as JSON data. Throws a {@link MappingError}. */
  run(input: unknown): Promise<Record<string, unknown>>;
}

/**
 * The variables an expression reads where nothing in it has bound them yet: those come from
 * outside. Scopes are followed as JSONata has them: a binding (`:=`) holds from where it is made to
 * the end of its block `( ... )`, a parameter inside its function, and `@$` and `#$` in the rest of
 * their path. So a name bound in one branch and read in another, or before it is bound, is free.
 */
function freeVariables(ast: unknown): Set<string> {
  const free = new Set<string>();
  const nameOf = (variable: unknown): unknown => (variable as { value?: unknown } | null)?.value;
  const isNode = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null;

  // JSONata's tree may share an object between two places: each is read once.
  const seen = new Set<object>();
  const visit = (node: unknown, scope: Set<string>): void => {
    if (typeof node === "object" && node !== null) {
      if (seen.has(node)) return;
      seen.add(node);
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, scope);
      return;
    }
    if (!isNode(node)) return;
    const { type } = node;
    if (type === "variable") {
      const name = String(node["value"]);
      if (name !== "" && !scope.has(name)) free.add(name);
      return;
    }
    if (type === "block") {
      const inner = new Set(scope);
      for (const expression of (node["expressions"] as unknown[]) ?? []) visit(expression, inner);
      return;
    }
    if (type === "bind") {
      const name = nameOf(node["lhs"]);
      const rhs = node["rhs"];
      // A function bound to a name may call itself by that name.
      const self = isNode(rhs) && rhs["type"] === "lambda" && typeof name === "string";
      visit(rhs, self ? new Set([...scope, name as string]) : scope);
      if (typeof name === "string") scope.add(name);
      return;
    }
    if (type === "lambda") {
      const inner = new Set(scope);
      for (const parameter of (node["arguments"] as unknown[]) ?? []) {
        const name = nameOf(parameter);
        if (typeof name === "string") inner.add(name);
      }
      visit(node["body"], inner);
      return;
    }
    if (type === "path") {
      const inner = new Set(scope);
      for (const step of (node["steps"] as unknown[]) ?? []) {
        if (isNode(step)) {
          for (const key of ["focus", "index"]) {
            if (typeof step[key] === "string") inner.add(step[key] as string);
          }
        }
        visit(step, inner);
      }
      for (const [key, child] of Object.entries(node)) if (key !== "steps") visit(child, inner);
      return;
    }
    for (const child of Object.values(node)) visit(child, scope);
  };
  visit(ast, new Set());
  return free;
}

/**
 * Evaluations that an expression which cannot recurse may have under way at once: JSONata starts
 * the groups of `rows{key: value}` together. Tens of thousands of groups, not any number.
 */
const MAX_AT_ONCE = 100_000;

/**
 * How deep the evaluations of an expression can nest: as deep as its syntax tree, unless it writes
 * a function, which may call itself (`function`, and the transform operator, whose parts are
 * evaluated at each call). `Infinity` then, or for a tree that holds itself.
 */
function nesting(ast: unknown): number {
  const known = new Map<object, number>();
  const visit = (node: unknown): number => {
    if (typeof node !== "object" || node === null) return 0;
    const before = known.get(node);
    if (before !== undefined) return before;
    const { type } = node as { type?: unknown };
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

/**
 * `$join()` as JSONata writes it, but refusing a result longer than the limit before building it:
 * joining the same long string many times would allocate it in one step.
 */
function boundedJoin(maxStringLength: number) {
  return (strings: string[] | undefined, separator = ""): string | undefined => {
    if (strings === undefined) return undefined;
    let length = Math.max(0, strings.length - 1) * separator.length;
    for (const text of strings) length += text.length;
    if (length > maxStringLength) throw tooLong(maxStringLength);
    return strings.join(separator);
  };
}

const tooLong = (maxStringLength: number): MappingError =>
  new MappingError({
    code: "TOO_LONG",
    message: `A string may have at most ${maxStringLength} characters.`,
    field: null,
    position: null,
  });

/**
 * What JSONata's `$toMillis` accepts without a picture: an ISO 8601 date, time optional, here with
 * its parts captured to check them against the calendar.
 */
const ISO_8601 =
  /^(\d{4})(?:-([01]\d))?(?:-([0-3]\d))?(?:T([0-2]\d):([0-5]\d):([0-5]\d))?(?:\.(\d+))?(?:([+-])([0-2]\d):?([0-5]\d)|Z)?$/;

/** The error JSONata gives for a timestamp it cannot read, so that the message is its own. */
const unreadable = (timestamp: unknown) => ({
  code: "D3110",
  // A partner's value goes into the message: 100 characters of it at most.
  value:
    typeof timestamp === "string" && timestamp.length > 100
      ? `${timestamp.slice(0, 100)}...`
      : typeof timestamp === "string"
        ? timestamp
        : typeof timestamp,
  stack: new Error().stack,
});

const isLeapYear = (year: number): boolean =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const daysIn = (year: number, month: number): number =>
  month === 2 ? (isLeapYear(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;

/**
 * An ISO 8601 timestamp as milliseconds, computed from its parts rather than by `Date.parse`: a
 * date that does not exist (`2030-02-31`, `2030-13-01`) is refused, where Node.js would move it to
 * another day and Firefox would give `NaN`. Without an offset, it is read as UTC.
 */
function isoToMillis(timestamp: string): number {
  const parts = ISO_8601.exec(timestamp);
  if (parts === null) throw unreadable(timestamp);
  const [, y, mo, d, h, mi, s, fraction, sign, oh, om] = parts;
  const year = Number(y);
  const month = mo === undefined ? 1 : Number(mo);
  const day = d === undefined ? 1 : Number(d);
  const [hours, minutes, seconds] = [h, mi, s].map((part) => Number(part ?? 0)) as [
    number,
    number,
    number,
  ];
  const valid =
    (d === undefined || mo !== undefined) &&
    // A fraction or an offset belongs to a time, as in the date-time format of JavaScript.
    (h !== undefined ||
      (fraction === undefined && sign === undefined && !timestamp.endsWith("Z"))) &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysIn(year, month) &&
    // 24:00:00 is the end of the day, as ECMAScript reads it too.
    (hours < 24 ||
      (hours === 24 && minutes === 0 && seconds === 0 && !/[1-9]/.test(fraction ?? ""))) &&
    (oh === undefined || Number(oh) < 24);
  if (!valid) throw unreadable(timestamp);
  const date = new Date(0);
  // setUTCFullYear, not Date.UTC, which reads the years 0 to 99 as 1900 to 1999.
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hours, minutes, seconds, Number((fraction ?? "").padEnd(3, "0").slice(0, 3)));
  const offset = sign === undefined ? 0 : (sign === "-" ? -1 : 1) * (Number(oh) * 60 + Number(om));
  return date.getTime() - offset * 60_000;
}

/** JSONata's own `$toMillis`, for a timestamp read with a picture, which does not use the clock. */
const builtinToMillis = jsonata("$toMillis($timestamp, $picture)");
/** JSONata's own `$fromMillis`, to write a time back with the picture it was read with. */
const builtinFromMillis = jsonata("$fromMillis($millis, $picture, $timezone)");

/** A marker of the time zone in a picture: `[Z]`, `[z]`, `[Z01:01t]`... */
const ZONE_MARKER = /\[\s*[Zz]/;
/** What can be an offset in a timestamp: `+01:00`, `-0500`, `+1`. */
const OFFSETS = /[+-]\d{1,2}(?::?\d{2})?/g;
/** How many of the last of them are tried as the offset of a timestamp. */
const MAX_OFFSETS = 4;

/** Text as JSONata's parser reads it: whatever the case, and numbers without leading zeros. */
const comparable = (text: string): string =>
  text.toLowerCase().replace(/\d+/g, (digits) => digits.replace(/^0+(?=\d)/, ""));

/**
 * Whether a time read with a picture, written back with that picture, gives the timestamp again.
 * JSONata builds the time from the parts it read and lets them overflow (`20300231` read with
 * `[Y0001][M01][D01]` gives 3 March), so a part out of its range writes back as another one. With
 * a time zone in the picture, the time is written back in each offset the timestamp may hold: the
 * offset printed has to be the one read.
 */
async function writesBack(millis: number, timestamp: string, picture: string): Promise<boolean> {
  // The last offsets only, once each: a timestamp has one, at its end or near it, and a long
  // text full of signs and digits must not cost a writing per sign.
  const offsets = (timestamp.match(OFFSETS) ?? []).slice(-MAX_OFFSETS).map((offset) => {
    const digits = offset.slice(1).replace(":", "");
    const [hours, minutes] =
      digits.length <= 2 ? [digits, "00"] : [digits.slice(0, -2), digits.slice(-2)];
    return `${offset[0]}${hours.padStart(2, "0")}${minutes}`;
  });
  const zones = ZONE_MARKER.test(picture) ? [...new Set(["+0000", ...offsets])] : [undefined];
  const expected = comparable(timestamp);
  for (const timezone of zones) {
    const written = await builtinFromMillis.evaluate({}, { millis, picture, timezone });
    if (typeof written === "string" && comparable(written) === expected) return true;
  }
  return false;
}

/**
 * `$toMillis` that reads a timestamp without an offset as UTC (JSONata hands it to `Date.parse`,
 * which reads it in the time zone of the machine, so the same mapping would give another result on
 * another server or in the browser), and that refuses a date or a time that does not exist, with
 * a picture or without one, rather than moving it to another day.
 */
async function toMillisUtc(timestamp: unknown, picture?: unknown): Promise<number | undefined> {
  if (timestamp === undefined) return undefined;
  if (picture === undefined) {
    if (typeof timestamp !== "string") throw unreadable(timestamp);
    return isoToMillis(timestamp);
  }
  const millis = (await builtinToMillis.evaluate({}, { timestamp, picture })) as number | undefined;
  // Undefined when the timestamp does not match the picture, as JSONata gives it.
  if (millis === undefined) return undefined;
  if (
    !Number.isFinite(millis) ||
    typeof timestamp !== "string" ||
    typeof picture !== "string" ||
    !(await writesBack(millis, timestamp, picture))
  ) {
    throw unreadable(timestamp);
  }
  return millis;
}

/**
 * `$pad()` as JSONata writes it, counting in code points, but refusing a padding longer than the
 * limit: `$pad("", 500000000)` would allocate it in one step, which the memory limit of a worker
 * cannot stop (V8 then aborts the whole process).
 */
function boundedPad(maxPadLength: number) {
  return (text: string | undefined, width: number, char?: string): string | undefined => {
    if (text === undefined) return undefined;
    const fill = char === undefined || char.length === 0 ? [" "] : [...char];
    const target = Math.trunc(width);
    const padLength = Math.abs(target) - [...text].length;
    if (padLength <= 0) return text;
    if (padLength > maxPadLength) {
      throw new MappingError({
        code: "TOO_LONG",
        message: `$pad() may add at most ${maxPadLength} characters, not ${padLength}.`,
        field: null,
        position: null,
      });
    }
    const padding = Array.from({ length: padLength }, (_, i) => fill[i % fill.length]).join("");
    return target > 0 ? text + padding : padding + text;
  };
}

function compileExpression(source: string, field: string, limits: Limits): Expression {
  let expression: Expression;
  let used: Set<string>;
  try {
    const guardrails = { timeout: limits.timeoutMs, sequence: limits.maxSequence };
    expression = jsonata(source, { ...guardrails, stack: limits.maxDepth });
    const ast = expression.ast();
    used = freeVariables(ast);
    // JSONata counts the evaluations that have started and not ended, and it starts the groups of
    // `rows{key: value}` all at once: more than a few hundred groups would count as a recursion
    // (#724). For an expression that cannot nest deeper than the limit, that count is only of what
    // is under way at once, and gets a limit of its own.
    if (nesting(ast) <= limits.maxDepth) {
      expression = jsonata(source, {
        ...guardrails,
        stack: Math.max(limits.maxDepth, MAX_AT_ONCE),
      });
    }
  } catch (thrown) {
    throw toMappingError(thrown, field);
  }
  // Refused when written, not only when reached: a branch the fixtures do not take is checked too.
  for (const name of UNAVAILABLE_FUNCTIONS) {
    if (used.has(name)) {
      throw new MappingError({
        code: "UNAVAILABLE_FUNCTION",
        message: `$${name}() is not available in a mapping`,
        field,
        position: null,
      });
    }
    // Shadows the built-in in case a name reaches it another way.
    expression.registerFunction(name, () => {
      throw new MappingError({
        code: "UNAVAILABLE_FUNCTION",
        message: `$${name}() is not available in a mapping`,
        field: null,
        position: null,
      });
    });
  }
  expression.registerFunction("pad", boundedPad(limits.maxPadLength), "<s-ns?:s>");
  expression.registerFunction("toMillis", toMillisUtc, "<s-s?:n>");
  expression.registerFunction("join", boundedJoin(limits.maxStringLength), "<a<s>s?:s>");
  // Every step: doubling a string with & would otherwise reach hundreds of megabytes in a few
  // steps, and the first use of it would allocate them at once. Reading the length is free.
  const checkLength = (_node: unknown, _input: unknown, _env: unknown, result: unknown): void => {
    if (typeof result === "string" && result.length > limits.maxStringLength) {
      throw tooLong(limits.maxStringLength);
    }
  };
  (expression.assign as unknown as (name: symbol, value: unknown) => void)(
    Symbol.for("jsonata.__evaluate_exit"),
    checkLength,
  );
  return expression;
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
 * instead of a TypeError. The schema of contracts/mapping says more: validate against it first.
 */
function checkShape(mapping: unknown): void {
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
  const visit = (fields: unknown, path: string): void => {
    if (!isRecord(fields) || Object.keys(fields).length === 0) {
      throw fail(path || null, "fields is an object of at least one field.");
    }
    for (const [name, node] of Object.entries(fields)) {
      const field = path === "" ? name : `${path}.${name}`;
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
      if (children !== undefined) visit(children, field);
    }
  };
  visit(mapping["fields"], "");
}

function compileFields(
  fields: Readonly<Record<string, FieldNode>>,
  path: string,
  limits: Limits,
): CompiledNode[] {
  return Object.entries(fields).map(([name, node]) => {
    const field = path === "" ? name : `${path}.${name}`;
    if (node.expression !== undefined) {
      return { name, expression: compileExpression(node.expression, field, limits) };
    }
    const compiled = compileFields(node.fields ?? {}, field, limits);
    return node.forEach === undefined
      ? { name, fields: compiled }
      : { name, forEach: compileExpression(node.forEach, field, limits), fields: compiled };
  });
}

/** What is left of the output budget of one document, in characters of JSON. */
interface Budget {
  left: number;
}

const isFunction = (value: unknown): boolean =>
  typeof value === "function" ||
  (typeof value === "object" &&
    value !== null &&
    ("_jsonata_function" in value || "_jsonata_lambda" in value));

/**
 * Counts what a value adds to the output, as JSON, before anything is serialized: an output whose
 * parts are shared in memory can be small there and huge as JSON, and serializing it in one
 * allocation would abort the process. Refuses a function, and a number that is not finite, which
 * JSON cannot hold: `NaN` would come out as `null`, where a field that gives nothing is left out.
 */
function measure(value: unknown, field: string, budget: Budget, limit: number): void {
  const fail = (code: "TOO_LONG" | "EXPRESSION_FAILED", message: string) =>
    new MappingError({ code, message, field, position: null });
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const item = stack.pop();
    if (isFunction(item)) {
      throw fail(
        "EXPRESSION_FAILED",
        "The expression gives a function, and a function cannot be part of the output: call it.",
      );
    }
    if (typeof item === "number" && !Number.isFinite(item)) {
      throw fail(
        "EXPRESSION_FAILED",
        "The expression gives a number that is not one (NaN or infinity), which JSON cannot hold.",
      );
    }
    if (typeof item === "string") budget.left -= item.length + 2;
    else if (item === null || typeof item !== "object") budget.left -= 8;
    else if (Array.isArray(item)) {
      budget.left -= 2 + item.length;
      for (let i = item.length - 1; i >= 0; i--) stack.push(item[i]);
    } else {
      const keys = Object.keys(item);
      budget.left -= 2;
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i] as string;
        budget.left -= key.length + 4;
        stack.push((item as Record<string, unknown>)[key]);
      }
    }
    if (budget.left < 0) {
      throw fail("TOO_LONG", `The output may have at most ${limit} characters as JSON.`);
    }
  }
}

/**
 * Parses the expressions of a mapping and checks that they call no unavailable function. Pure:
 * no Node.js API, so that the browser preview runs exactly what the translator runs. It applies
 * the evaluation rules of contracts/mapping/README.md, as the reference evaluator of
 * `@libredi/contracts` states them. The limits are checked by JSONata between two steps of an
 * evaluation: a single slow step, such as a regular expression that backtracks, is stopped only
 * by the worker pool of `@libredi/mapping/pool`.
 */
export function compileMapping(mapping: Mapping, limits: Limits = DEFAULT_LIMITS): CompiledMapping {
  checkShape(mapping);
  const root = compileFields(mapping.fields, "", limits);
  const lookups = frozenCopy(mapping.lookups ?? {});

  return {
    async run(input) {
      const deadline = Date.now() + limits.timeoutMs;
      const budget: Budget = { left: limits.maxOutputSize };

      const evaluate = async (
        expression: Expression,
        field: string,
        context: unknown,
        index: number,
      ): Promise<unknown> => {
        if (Date.now() > deadline) {
          throw new MappingError({
            code: "TIMEOUT",
            message: `The document took longer than ${limits.timeoutMs} ms.`,
            field,
            position: null,
          });
        }
        try {
          return (await expression.evaluate(context, { root: input, lookups, index })) ?? undefined;
        } catch (thrown) {
          throw toMappingError(thrown, field);
        }
      };

      const build = async (
        nodes: readonly CompiledNode[],
        path: string,
        context: unknown,
        index: number,
      ): Promise<Record<string, unknown> | undefined> => {
        const entries: [string, unknown][] = [];
        for (const node of nodes) {
          const value = await evaluateNode(
            node,
            path === "" ? node.name : `${path}.${node.name}`,
            context,
            index,
          );
          if (value !== undefined) entries.push([node.name, value]);
        }
        // fromEntries defines the properties: a field named __proto__ is a field like another.
        return entries.length > 0 ? Object.fromEntries(entries) : undefined;
      };

      const evaluateNode = async (
        node: CompiledNode,
        field: string,
        context: unknown,
        index: number,
      ): Promise<unknown> => {
        if (node.expression !== undefined) {
          const value = await evaluate(node.expression, field, context, index);
          measure(value, field, budget, limits.maxOutputSize);
          return value;
        }
        const fields = node.fields ?? [];
        if (node.forEach === undefined) return build(fields, field, context, index);
        const selected = await evaluate(node.forEach, field, context, index);
        const items = selected == null ? [] : Array.isArray(selected) ? selected : [selected];
        // One item after the other, so that the error reported is always that of the first item.
        const objects: Record<string, unknown>[] = [];
        for (const [position, item] of items.entries()) {
          const built = await build(fields, `${field}[${position}]`, item, position);
          if (built !== undefined) objects.push(built);
        }
        return objects.length > 0 ? objects : undefined;
      };

      const output = (await build(root, "", input, 0)) ?? {};
      // As JSON: no undefined, no function, no reference into the input.
      return JSON.parse(JSON.stringify(output)) as Record<string, unknown>;
    },
  };
}
