import { member } from "./diff.ts";
import { compileMapping, type Mapping } from "./evaluate.ts";
import { excerpt } from "./explain.ts";
import { isWeighing } from "./weigh.ts";

/** A place of the input that the mapping did not read, for one document. */
export interface Unread {
  /** Where, with `[]` for any item of a list: `SG25[].QTY[].e1.c2`. */
  readonly path: string;
  /** How many values are there and were not read. */
  readonly count: number;
  /** The first of them, as `SG25[0].QTY[1].e1.c2`, and what it holds, 32 characters at most. */
  readonly first: string;
  readonly value: string;
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/**
 * What a mapping leaves of a document: the values that no expression looked at while it was mapped,
 * in the order of the document. A mapping that drops a price, a free quantity or a cancellation
 * gives an output without an error: this is where it shows. A value tested in a predicate was
 * read; one that stands next to a code the predicate does not select was not.
 *
 * The document is mapped with the evaluator of the preview, with the limits of `compileMapping`.
 */
export async function unreadBy(mapping: Mapping, input: unknown): Promise<Unread[]> {
  const read = new Set<string>();
  const proxies = new WeakMap<object, object>();

  /** The same value, which notes each leaf that is read under its path. */
  const noting = (value: object, path: string): object => {
    const known = proxies.get(value);
    if (known !== undefined) return known;
    const proxy = new Proxy(value, {
      get(target, key, receiver) {
        const child: unknown = Reflect.get(target, key, receiver);
        if (typeof key !== "string" || !Object.hasOwn(target, key) || key === "length")
          return child;
        const at = Array.isArray(target) ? `${path}[${key}]` : member(path, key);
        if (isObject(child)) return noting(child, at);
        if (!isWeighing()) read.add(at);
        return child;
      },
    });
    proxies.set(value, proxy);
    return proxy;
  };
  // A copy: a path names one place, even where the caller's input holds the same object twice.
  const document: unknown = JSON.parse(JSON.stringify(input ?? null));
  await compileMapping(mapping).run(isObject(document) ? noting(document, "") : document);

  const unread = new Map<string, { count: number; first: string; value: string }>();
  const visit = (value: unknown, path: string, pattern: string): void => {
    if (Array.isArray(value)) {
      for (const [i, item] of value.entries()) visit(item, `${path}[${i}]`, `${pattern}[]`);
    } else if (isObject(value)) {
      for (const [name, child] of Object.entries(value)) {
        visit(child, member(path, name), member(pattern, name));
      }
    } else if (!read.has(path)) {
      const known = unread.get(pattern);
      if (known === undefined) {
        unread.set(pattern, { count: 1, first: path, value: excerpt(value) });
      } else known.count += 1;
    }
  };
  visit(document, "", "");
  return [...unread].map(([path, found]) => ({ path, ...found }));
}
