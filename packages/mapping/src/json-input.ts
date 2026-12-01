import { MappingError } from "./errors.ts";

/**
 * The most values of an input that are looked at. A tree that shares its branches is small in
 * memory and as large as it is deep when it is written out; this stops one that is a bomb.
 */
const MOST_VALUES = 10_000_000;

interface Visit {
  readonly value: unknown;
  readonly parent: Visit | undefined;
  readonly key: string | number;
}

/** Where a value is in the input, such as `lines[2].unit`; written only for an error. */
function where(visit: Visit): string {
  const keys: (string | number)[] = [];
  for (let at: Visit | undefined = visit; at?.parent !== undefined; at = at.parent)
    keys.push(at.key);
  return keys.reduceRight<string>(
    (path, key) =>
      typeof key === "number" ? `${path}[${key}]` : path === "" ? key : `${path}.${key}`,
    "",
  );
}

const invalid = (message: string): MappingError =>
  new MappingError({ code: "INVALID_INPUT", message, field: null, position: null });

/**
 * Checks that the input is what JSON can hold: objects with plain keys, arrays, strings, finite
 * numbers, booleans and null. The browser preview reads a document from text, so it can never see
 * a `Date`, a `Map`, a `BigInt`, a function or a circular object; a worker that was given one by
 * structured clone would see what the preview never would. A property that is `undefined` is
 * not there, as in JSON. Throws `INVALID_INPUT`, saying which value and where.
 */
export function assertJson(input: unknown, mostValues = MOST_VALUES): void {
  const stack: { visit: Visit; leave?: object }[] = [
    { visit: { value: input, parent: undefined, key: "" } },
  ];
  const ancestors = new Set<object>();
  let values = 0;
  for (let step = stack.pop(); step !== undefined; step = stack.pop()) {
    if (step.leave !== undefined) {
      ancestors.delete(step.leave);
      continue;
    }
    const { visit } = step;
    const { value } = visit;
    if (++values > mostValues) {
      throw invalid(
        `The input has more than ${mostValues} values, counting a shared one each time.`,
      );
    }
    switch (typeof value) {
      case "string":
      case "boolean":
      case "undefined":
        continue;
      case "number":
        if (!Number.isFinite(value))
          throw invalid(
            `The input has ${value} at ${where(visit) || "the root"}, which is not JSON.`,
          );
        continue;
      case "object":
        break;
      default:
        throw invalid(
          `The input has ${typeof value === "bigint" ? "a BigInt" : `a ${typeof value}`} at ${where(visit) || "the root"}, which is not JSON.`,
        );
    }
    if (value === null) continue;
    if (ancestors.has(value))
      throw invalid(`The input is circular at ${where(visit) || "the root"}.`);
    ancestors.add(value);
    stack.push({ visit, leave: value });
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--)
        stack.push({ visit: { value: value[i], parent: visit, key: i } });
      continue;
    }
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) {
      const name = (prototype as { constructor?: { name?: unknown } }).constructor?.name;
      throw invalid(
        `The input has ${typeof name === "string" ? `a ${name}` : "an object that is not plain"} at ${where(visit) || "the root"}, which is not JSON.`,
      );
    }
    const keys = Object.keys(value);
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i] as string;
      stack.push({ visit: { value: (value as Record<string, unknown>)[key], parent: visit, key } });
    }
  }
}
