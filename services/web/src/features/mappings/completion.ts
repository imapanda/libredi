import jsonata from "jsonata";
import type { FieldRow } from "./document.ts";

/*
 * Completion of the input paths in an expression: the names that the input of the first fixture
 * has where the expression is, segments, groups, elements (e1, e2…) and components (c1, c2…) of an
 * EDIFACT message as much as the keys of any other document. The names come from the data, not
 * from a schema: what the fixture holds is what the field will see.
 */

/** The names found at each place of a document; arrays are seen through, as JSONata does. */
export interface PathTree {
  readonly children: ReadonlyMap<string, PathTree>;
}

/** Most nodes read from a document, so that a very large fixture does not freeze the page. */
const MAX_NODES = 20_000;

/** The tree of the names of some values, merged: a name is there if one of them has it. */
export function pathTree(values: readonly unknown[]): PathTree {
  let budget = MAX_NODES;
  const build = (items: readonly unknown[]): PathTree => {
    const byName = new Map<string, unknown[]>();
    const visit = (value: unknown) => {
      if (budget-- <= 0) return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
      } else if (typeof value === "object" && value !== null) {
        for (const [name, child] of Object.entries(value)) {
          let list = byName.get(name);
          if (list === undefined) {
            list = [];
            byName.set(name, list);
          }
          list.push(child);
        }
      }
    };
    for (const item of items) visit(item);
    const children = new Map<string, PathTree>();
    for (const [name, list] of [...byName].sort(([a], [b]) => compareNames(a, b))) {
      children.set(name, build(list));
    }
    return { children };
  };
  return build(values);
}

/** Natural order, so that e2 comes before e10 and SG4 before SG10. */
function compareNames(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true });
}

/** The `forEach` expressions around a field, from the outermost: what its context is made of. */
export function forEachChain(rows: readonly FieldRow[], path: readonly string[]): string[] {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const chain: string[] = [];
  for (let length = 1; length < path.length; length++) {
    const forEach = byKey.get(path.slice(0, length).join("."))?.forEach;
    if (forEach !== undefined) chain.push(forEach);
  }
  return chain;
}

/**
 * The values a field is computed on: the input, then the items of each `forEach` around it, from
 * the outermost. An expression that fails gives no value, and so no completion.
 */
export async function contextValues(
  input: unknown,
  forEachChain: readonly string[],
): Promise<unknown[]> {
  let values: unknown[] = [input];
  for (const expression of forEachChain) {
    const next: unknown[] = [];
    for (const value of values) {
      try {
        const result: unknown = await jsonata(expression).evaluate(value);
        if (Array.isArray(result)) next.push(...result);
        else if (result !== undefined) next.push(result);
      } catch {
        // An expression being typed: nothing to complete from.
      }
    }
    values = next;
  }
  return values;
}

/** What the completion offers at the caret: names, and the part of the text they replace. */
export interface Suggestion {
  readonly from: number;
  readonly to: number;
  readonly options: readonly string[];
}

/** Most names offered at once. */
export const MAX_OPTIONS = 50;

const NAME = /[A-Za-z0-9_]/;

/** How a name is written in JSONata: as it is, or between backquotes. */
export function written(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name.replaceAll("`", "")}\``;
}

/**
 * The names to offer at `caret` in `text`: the next step of the path that ends there, read
 * backwards over names, dots and predicates (`DTM[e1.c1 = "137"].e1.`). A path that starts with
 * `$root` is read from the input; one that starts with another variable is not completed; any
 * other from the values the field is computed on. Without a dot or a started name before the
 * caret, nothing is offered unless `explicit` (the person asked for it).
 */
export function suggest(
  text: string,
  caret: number,
  here: PathTree,
  root: PathTree,
  explicit = false,
): Suggestion | undefined {
  let start = caret;
  while (start > 0 && NAME.test(text[start - 1] as string)) start--;
  const partial = text.slice(start, caret);
  if (/^[0-9]/.test(partial)) return undefined;
  const path = pathBefore(text, start);
  if (path === undefined) return undefined;
  if (path.steps.length === 0 && path.base === "here" && partial === "" && !explicit) {
    return undefined;
  }
  const node = resolve(text, path, here, root);
  if (node === undefined) return undefined;
  const lower = partial.toLowerCase();
  const options = [...node.children.keys()]
    .filter((name) => name.toLowerCase().startsWith(lower) && name !== partial)
    .slice(0, MAX_OPTIONS);
  return options.length === 0 ? undefined : { from: start, to: caret, options };
}

/** A path read backwards from a place: its names, and what it starts from. */
interface Path {
  readonly steps: readonly string[];
  /** `root`: after `$root`; `here`: the values of the field; a number: inside a predicate opened there. */
  readonly base: "root" | "here" | number;
}

/** The names of the path that ends at `end`, read backwards; undefined where none can be. */
function pathBefore(text: string, end: number): Path | undefined {
  const steps: string[] = [];
  let at = end;
  while (at > 0 && text[at - 1] === ".") {
    at--;
    // Predicates and array positions after the name: [..], possibly nested.
    while (at > 0 && text[at - 1] === "]") {
      let depth = 0;
      let i = at - 1;
      for (; i >= 0; i--) {
        if (text[i] === "]") depth++;
        else if (text[i] === "[" && --depth === 0) break;
      }
      if (i < 0) return undefined;
      at = i;
    }
    if (text[at - 1] === "`") {
      const open = text.lastIndexOf("`", at - 2);
      if (open < 0) return undefined;
      steps.unshift(text.slice(open + 1, at - 1));
      at = open;
      continue;
    }
    let nameStart = at;
    while (nameStart > 0 && NAME.test(text[nameStart - 1] as string)) nameStart--;
    if (nameStart === at) return undefined;
    const name = text.slice(nameStart, at);
    at = nameStart;
    if (text[at - 1] === "$") return name === "root" ? { steps, base: "root" } : undefined;
    steps.unshift(name);
  }
  if (text[at - 1] === "$") return undefined;
  // Right after an opening bracket, a name is one of the values filtered by the predicate.
  const before = text.slice(0, at).trimEnd();
  if (before.endsWith("[")) return { steps, base: before.length - 1 };
  return { steps, base: "here" };
}

function resolve(text: string, path: Path, here: PathTree, root: PathTree): PathTree | undefined {
  let node: PathTree | undefined;
  if (path.base === "root") node = root;
  else if (path.base === "here") node = here;
  else {
    // The predicate filters the values of the path before its bracket.
    let start = path.base;
    while (start > 0 && NAME.test(text[start - 1] as string)) start--;
    const name = text.slice(start, path.base);
    const outer = pathBefore(text, start);
    if (outer === undefined || name === "") return undefined;
    node = resolve(text, { steps: [...outer.steps, name], base: outer.base }, here, root);
  }
  for (const step of path.steps) node = node?.children.get(step);
  return node;
}
