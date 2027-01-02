import type { Focus } from "./functions.ts";

/*
 * Two forms of JSONata that it evaluates at a cost no mapping should pay. They are replaced in the
 * syntax tree, once it is parsed, by a call of a function of the runner. What the function gives is
 * what JSONata gives: rewrite.test.ts compares the two on random documents.
 *
 * `lines[number = $n]` evaluates the predicate for each line, one after the other, in some 10 µs
 * each: a mapping that joins two lists by a number takes a time in proportion to the product of their
 * lengths, more than a second from 500 lines on. Where a predicate compares what an item has under a
 * name with a value that does not depend on the item, or looks for the value in it
 * (`packages[$n in contents.lineNumber]`), the function compares directly, and finds the items in an
 * index from the second time a list is read by the same name.
 *
 * `lines{code: amount}` evaluates the values of all the groups side by side, and counts them as steps
 * one inside the other: a few hundred groups were a recursion without end (#724). The function
 * evaluates one after the other. Two results differ, where JSONata loses or makes up data:
 * - on an empty list, JSONata puts into it an item to go through: when the list is that of the
 *   document, it has a line for the expressions that follow;
 * - after a path with a variable, `lines#$i{"a": x, "b": y}`, JSONata gives the first property only
 *   when there is one item.
 */

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a node has these properties only: with another, such as `@$line` or `[]`, it is left. */
const hasOnly = (node: Node, ...names: string[]): boolean =>
  Object.keys(node).every((key) => names.includes(key));

const isPlain = (node: unknown, type: string): node is Node =>
  isNode(node) && node["type"] === type && hasOnly(node, "type", "value", "position");

/** The names of a path such as `LIN.e1`, or undefined when it is anything else. */
function namesOf(node: unknown): string[] | undefined {
  if (!isNode(node) || node["type"] !== "path" || !hasOnly(node, "type", "steps")) return undefined;
  const steps = node["steps"] as unknown[];
  return steps.every((step) => isPlain(step, "name"))
    ? steps.map((step) => String((step as Node)["value"]))
    : undefined;
}

/** A value that is the same for every item: a literal, or `$line` and `$line.number`. */
function isFixed(node: unknown): boolean {
  if (["string", "number", "value"].some((type) => isPlain(node, type))) return true;
  const isVariable = (step: unknown) =>
    isPlain(step, "variable") && step["value"] !== "" && step["value"] !== "$";
  if (isVariable(node)) return true;
  if (!isNode(node) || node["type"] !== "path" || !hasOnly(node, "type", "steps")) return false;
  const [first, ...names] = node["steps"] as unknown[];
  return isVariable(first) && names.every((step) => isPlain(step, "name"));
}

/** What a predicate asks of an item: that it has a value under a path, alone or among others. */
interface Comparison {
  readonly names: readonly string[];
  readonly value: unknown;
  readonly among: boolean;
}

/** `path = value`, in this order or the other, or `value in path`, where the value is fixed. */
function comparisonOf(filter: unknown): Comparison | undefined {
  const predicate = isNode(filter) && filter["type"] === "filter" ? filter["expr"] : undefined;
  if (!isNode(predicate) || predicate["type"] !== "binary") return undefined;
  if (!hasOnly(predicate, "type", "value", "position", "lhs", "rhs")) return undefined;
  const { value: operator, lhs, rhs } = predicate;
  if (operator === "in") {
    const names = namesOf(rhs);
    return names !== undefined && isFixed(lhs) ? { names, value: lhs, among: true } : undefined;
  }
  if (operator !== "=") return undefined;
  for (const [path, value] of [
    [lhs, rhs],
    [rhs, lhs],
  ]) {
    const names = namesOf(path);
    if (names !== undefined && isFixed(value)) return { names, value, among: false };
  }
  return undefined;
}

/** An array as JSONata marks those it makes: a sequence of one item is that item. */
interface Sequence extends Array<unknown> {
  sequence?: boolean;
  keepSingleton?: boolean;
  /** Of tuples, which a path with variables gives. */
  tupleStream?: boolean;
  /** Made by `[...]` in an expression: an item of a path, not items. */
  cons?: boolean;
}
const isList = (value: unknown): value is Sequence => Array.isArray(value);

/** What a sequence is as a value: one item is that item, and none is nothing. */
const asValue = (value: unknown): unknown =>
  isList(value) && value.sequence === true && value.length < 2 ? value[0] : value;

/** What a name gives for a value, as JSONata looks it up. */
function lookUp(value: unknown, name: string): unknown {
  if (isList(value)) {
    const found: Sequence = [];
    found.sequence = true;
    for (const item of value) {
      const one = lookUp(item, name);
      if (isList(one)) for (const part of one) found.push(part);
      else if (one !== undefined) found.push(one);
    }
    return found;
  }
  return typeof value === "object" && value !== null && Object.hasOwn(value, name)
    ? (value as Node)[name]
    : undefined;
}

/** What a path of names gives for an item that has lists on the way, as JSONata goes through it. */
function throughLists(item: unknown, names: readonly string[]): unknown {
  let items: Sequence = isList(item) ? item : [item];
  for (const [i, name] of names.entries()) {
    const found: unknown[] = [];
    for (const one of items) {
      const value = asValue(lookUp(one, name));
      if (value !== undefined) found.push(value);
    }
    const [only] = found;
    if (i === names.length - 1 && found.length === 1 && isList(only)) return only;
    items = [];
    items.sequence = true;
    for (const value of found) {
      if (isList(value) && !value.cons) for (const part of value) items.push(part);
      else items.push(value);
    }
    if (items.length === 0) return undefined;
  }
  return asValue(items);
}

/** What a path of names gives for an item: most often an object in an object. */
function valueAt(item: unknown, names: readonly string[]): unknown {
  let value = item;
  for (const name of names) {
    if (typeof value !== "object" || value === null) return undefined;
    if (isList(value)) return throughLists(item, names);
    value = Object.hasOwn(value, name) ? (value as Node)[name] : undefined;
  }
  return isList(value) && value.sequence === true ? throughLists(item, names) : value;
}

const isPrimitive = (value: unknown): boolean => typeof value !== "object" || value === null;

/** Whether JSONata finds two values equal, neither of them undefined. */
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (isList(a) && isList(b))
    return a.length === b.length && a.every((item, i) => equal(item, b[i]));
  const names = Object.getOwnPropertyNames(a).sort();
  const others = Object.getOwnPropertyNames(b).sort();
  return (
    names.length === others.length &&
    names.every((name, i) => name === others[i]) &&
    names.every((name) => equal((a as Node)[name], (b as Node)[name]))
  );
}

/** Several items with the same value, in their order. */
class Several {
  readonly items: unknown[];
  constructor(...items: unknown[]) {
    this.items = items;
  }
}

/** The items of a list by what they have under a path: one item, or several. */
type Index = Map<unknown, unknown>;

function indexOf(list: readonly unknown[], { names, among }: Comparison): Index {
  const index: Index = new Map();
  const add = (value: unknown, item: unknown): void => {
    if (value === undefined || !isPrimitive(value)) return;
    const before = index.get(value);
    if (before instanceof Several) before.items.push(item);
    else index.set(value, index.has(value) ? new Several(before, item) : item);
  };
  for (const item of list) {
    const value = valueAt(item, names);
    if (among && isList(value)) for (const one of new Set(value)) add(one, item);
    else add(value, item);
  }
  return index;
}

/** Whether an item has the value under the path, as JSONata compares them. */
function has(item: unknown, { names, among }: Comparison, wanted: unknown): boolean {
  const value = valueAt(item, names);
  // `in` finds the value itself, where `=` finds one that is made the same.
  if (among) return isList(value) ? value.includes(wanted) : value === wanted;
  return value !== undefined && equal(value, wanted);
}

/** A list of fewer items is compared item by item. */
const SHORT = 16;

/**
 * The indexes of the lists of a document being mapped, by the path they are read by: null when a
 * list was read once. A list does not change while a document is mapped.
 */
export type Indexes = WeakMap<object, Map<string, Index | null>>;

/** The items that have `wanted` under a path. `check` bounds the time, and a value to compare. */
function selector(comparison: Comparison, inPath: boolean, check: Check) {
  const path = JSON.stringify([comparison.among, comparison.names]);
  return function (this: Focus, input: unknown, wanted: unknown): unknown {
    const indexes = check(this, wanted);
    const found = this.createSequence() as Sequence;
    // A step of a path puts its items among those of the others: it takes them as a sequence.
    if (inPath) found.keepSingleton = true;
    if (wanted === undefined) return found;
    const list = isList(input) ? input : [input];
    if (list.length >= SHORT && isPrimitive(wanted)) {
      const known: Map<string, Index | null> = indexes.get(list) ?? new Map();
      indexes.set(list, known);
      const index = known.get(path);
      if (index !== undefined) {
        const ready = index ?? indexOf(list, comparison);
        if (index === null) known.set(path, ready);
        const items = ready.get(wanted);
        if (items instanceof Several) for (const item of items.items) found.push(item);
        else if (items !== undefined) found.push(items);
        return found;
      }
      known.set(path, null);
    }
    const isSmall = isPrimitive(wanted);
    for (const item of list) {
      // A value is read whole by each comparison: as many steps, for the time limit.
      if (!isSmall) check(this, wanted);
      if (has(item, comparison, wanted)) found.push(item);
    }
    return found;
  };
}

/** An expression of a grouping, as JSONata holds a function without a parameter: `$` is `input`. */
interface Procedure {
  input: unknown;
  apply(self: undefined, parameters: readonly unknown[]): Promise<unknown>;
}

/** An item of a path with `@$line`, `#$i` or `%`: the item under `@`, the variables by their name. */
type Tuple = Readonly<Record<string, unknown>>;

/** One more item of a group, as `$append` adds it. */
class Group {
  /** Which of the pairs of the grouping gave its key. */
  readonly pair: number;
  /** The item, or the list of them once there are several. */
  data: unknown;
  #own = false;

  constructor(pair: number, item: unknown) {
    this.pair = pair;
    this.data = item;
  }

  add(item: unknown): void {
    if (item === undefined) return;
    if (this.data === undefined) this.data = item;
    else if (this.#own) {
      for (const one of isList(item) ? item : [item]) (this.data as unknown[]).push(one);
    } else {
      // Its own list, which can then grow: the first item may be a list of the document.
      this.data = [this.data, item].flat(1);
      this.#own = true;
    }
  }
}

/** An error as JSONata throws it. */
const failure = (code: string, value: unknown, position: unknown) => ({
  code,
  value,
  position,
  stack: new Error().stack,
});

/**
 * `{key: value, ...}` after what is grouped: `pairs` are its expressions, each key before its value,
 * and `names` the variables that a path with `@$line` gives them, undefined for any other path.
 */
function grouping(names: readonly string[] | undefined, position: unknown) {
  return async (input: unknown, pairs: readonly Procedure[]): Promise<unknown> => {
    const evaluate = (at: number, item: unknown): Promise<unknown> => {
      const procedure = pairs[at] as Procedure;
      const tuple = (item ?? {}) as Tuple;
      procedure.input = names === undefined ? item : tuple["@"];
      return procedure.apply(
        undefined,
        (names ?? []).map((name) => tuple[name]),
      );
    };
    const groups: Record<string, Group> = Object.create(null);
    const items = isList(input) ? input : [input];
    // A literal without a list, such as `{"a": 1}` on nothing, is still that literal. Not after a
    // path with variables, unless it ended before them.
    const list = items.length === 0 && !(input as Sequence).tupleStream ? [undefined] : items;
    for (const item of list) {
      for (let pair = 0; pair < pairs.length; pair += 2) {
        const key = await evaluate(pair, item);
        if (key === undefined) continue;
        if (typeof key !== "string") throw failure("T1003", key, position);
        if (key === "_jsonata_lambda" || key === "_jsonata_function") {
          throw failure("D1013", key, position);
        }
        const group = groups[key];
        if (group === undefined) groups[key] = new Group(pair, item);
        else if (group.pair !== pair) throw failure("D1009", key, position);
        else group.add(item);
      }
    }
    const result: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(groups)) {
      const { pair, data } = groups[key] as Group;
      const value = await evaluate(pair + 1, names === undefined ? data : together(data, names));
      if (value !== undefined) result[key] = value;
    }
    return result;
  };
}

/**
 * A path that started with a variable, `$products[code = $c].name`: JSONata evaluates such a path once,
 * and any other one for each item of a context that is a list. Its first step is a call now, so it is
 * evaluated here, without a context, which it does not read.
 */
const once = async ([path]: readonly [Procedure]): Promise<unknown> => {
  path.input = undefined;
  return path.apply(undefined, []);
};

/** The tuples of a group as one: each variable holds the values of all of them. */
function together(data: unknown, names: readonly string[]): unknown {
  if (!isList(data)) return data;
  const tuples = data as readonly Tuple[];
  const all: Record<string, unknown> = {};
  for (const name of ["@", ...names]) {
    const values = new Group(0, tuples[0]?.[name]);
    for (const tuple of tuples.slice(1)) values.add(tuple[name]);
    all[name] = values.data;
  }
  return all;
}

/**
 * What a call asks before it works: whether the time is over, and whether the value is not too large
 * to compare. It gives the indexes of the run.
 */
export type Check = (focus: Focus, wanted: unknown) => Indexes;

/** Replaces the two forms in a syntax tree, and gives how many of each, for the tests. */
export function rewrite(ast: unknown, check: Check): { selections: number; groupings: number } {
  const replaced = { selections: 0, groupings: 0 };
  const seen = new Set<object>();

  /** Makes of a node, in its place, a call of a function. */
  const call = (node: Node, implementation: unknown, parameters: unknown[], rest: Node): void => {
    const { position } = node;
    for (const key of Object.keys(node)) delete node[key];
    const procedure = { type: "value", value: implementation, position };
    Object.assign(node, { type: "function", value: "(", position, procedure }, rest);
    node["arguments"] = parameters;
  };

  /** Expressions as functions, in a list: JSONata wraps one that is a parameter by itself. */
  const procedures = (bodies: unknown[], parameters: unknown[], position: unknown): Node => ({
    type: "unary",
    value: "[",
    expressions: bodies.map((body) => ({ type: "lambda", arguments: parameters, body, position })),
    position,
  });

  const select = (step: Node, filters: "stages" | "predicate"): void => {
    const [first, ...others] = step[filters] as unknown[];
    const comparison = comparisonOf(first);
    // After it, only a place in the list: `[0]`.
    const isPlace = (filter: unknown) => isNode(filter) && isPlain(filter["expr"], "number");
    if (comparison === undefined || !others.every(isPlace)) return;
    const { type, value, position, group } = step;
    const implementation = selector(comparison, filters === "stages", check);
    call(
      step,
      { _jsonata_function: true, implementation },
      [{ type, value, position }, comparison.value],
      {
        ...(others.length === 0 ? {} : { [filters]: others }),
        ...(group === undefined ? {} : { group }),
      },
    );
    replaced.selections += 1;
  };

  const gather = (node: Node): void => {
    const { group, ...grouped } = node;
    const { lhs, position } = group as { lhs: unknown[][]; position: unknown };
    const steps = node["type"] === "path" ? (node["steps"] as Node[]) : [];
    const carries = steps.some((step) => step["tuple"] !== undefined);
    // What a path that is itself part of another one carries for it is not followed.
    if (node["tuple"] !== undefined || node["seekingParent"] !== undefined) return;
    const names = steps.flatMap(({ focus, index, ancestor }) => [
      ...[focus, index].filter((name) => typeof name === "string"),
      ...(isNode(ancestor) ? [String(ancestor["label"])] : []),
    ]);
    // One item stays a list of one, and a path with variables gives them with its items.
    const inner = { ...grouped, keepArray: true, ...(carries ? { tuple: true } : {}) };
    const parameters = names.map((value) => ({ type: "variable", value, position }));
    const pairs = procedures(lhs.flat(), carries ? parameters : [], position);
    // Not as JSONata holds its own functions: an error in a group then keeps its position.
    const { consarray } = node;
    call(
      node,
      grouping(carries ? names : undefined, position),
      [inner, pairs],
      consarray === undefined ? {} : { consarray },
    );
    replaced.groupings += 1;
  };

  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const own = node as Node;
    const steps = own["type"] === "path" ? (own["steps"] as Node[]) : [];
    const [first] = steps;
    // With `@$line`, `#$i` or `%`, a path carries more than its items.
    const carries =
      own["tuple"] !== undefined ||
      own["seekingParent"] !== undefined ||
      steps.some((step) =>
        ["focus", "index", "ancestor", "tuple"].some((key) => step[key] !== undefined),
      );
    const isVariable = first?.["type"] === "variable";
    if (isVariable && carries) {
      // Left as it is, but for what is inside it.
      seen.add(first);
      for (const child of Object.values(first)) visit(child);
    }
    for (const child of Object.values(node)) visit(child);
    for (const step of carries ? [] : steps) {
      if (step["type"] !== "name" || !Array.isArray(step["stages"])) continue;
      if (hasOnly(step, "type", "value", "position", "stages")) select(step, "stages");
    }
    if (own["type"] === "variable" && Array.isArray(own["predicate"])) {
      if (hasOnly(own, "type", "value", "position", "predicate", "group")) select(own, "predicate");
    }
    if (isVariable && first["type"] !== "variable") {
      const { group, ...path } = own;
      // One item stays a list of one, for the grouping that follows.
      const body = group === undefined ? path : { ...path, keepArray: true };
      const { position } = first;
      call(own, once, [procedures([body], [], position)], group === undefined ? {} : { group });
    }
    if (isNode(own["group"]) && Array.isArray(own["group"]["lhs"])) gather(own);
  };
  visit(ast);
  return replaced;
}
