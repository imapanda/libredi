import type { z } from "zod";

/*
 * What every request may hold, whatever its route (#580): text that PostgreSQL keeps as it is, and
 * JSON that no part of the api overflows its stack on. Checked with the schema of the route
 * (zod.ts), so that a route added later is covered too: what the database would refuse is the
 * caller's to fix (400, with where it is), never a failure of the api.
 */

/**
 * Deepest objects and arrays in the JSON of a request, as in a mapping document (its checker holds
 * the same limit, `checkNesting`). A tree of an EDIFACT message, whose groups nest a handful deep,
 * needs a sixth of it; walking, copying and writing JSON recurse.
 */
export const MAX_JSON_DEPTH = 200;

const FREE_TEXT = new WeakSet<z.ZodType>();

/**
 * Marks a field of a body whose text is taken as it is sent: the api writes it nowhere, or as
 * bytes, and its route says what it may hold. Its depth is bounded all the same.
 */
export function freeText<T extends z.ZodType>(schema: T): T {
  FREE_TEXT.add(schema);
  return schema;
}

/** The fields of a body marked with {@link freeText}. */
export function freeTextFields(schema: z.ZodType): ReadonlySet<string> {
  const shape = (schema as Partial<z.ZodObject>).shape ?? {};
  return new Set(
    Object.entries(shape).flatMap(([name, field]) =>
      FREE_TEXT.has(field as z.ZodType) ? [name] : [],
    ),
  );
}

export interface InputProblem {
  readonly path: PropertyKey[];
  readonly message: string;
}

/** An object or an array to look into, and how it was reached. */
interface Frame {
  readonly value: object;
  readonly parent: Frame | undefined;
  readonly key: string | number;
  readonly depth: number;
  readonly free: boolean;
}

/** What is wrong with a text, or undefined: U+0000, or half of a surrogate pair. */
function textProblem(text: string): string | undefined {
  if (text.includes("\u0000")) return "The text holds the character U+0000, which is not kept.";
  if (!text.isWellFormed()) return "The text is not well-formed Unicode: half of a surrogate pair.";
  return undefined;
}

/** The keys from the root to `key` of `frame`; the root has none. */
function pathOf(frame: Frame | undefined, key?: string | number): PropertyKey[] {
  const path: PropertyKey[] = key === undefined ? [] : [key];
  for (let at = frame; at?.parent !== undefined; at = at.parent) path.unshift(at.key);
  return path;
}

/**
 * The first thing in a part of a request that no route takes, or undefined. Iterative: the value
 * is as deep as the caller made it.
 */
export function inputProblem(
  value: unknown,
  free: ReadonlySet<string> = new Set(),
): InputProblem | undefined {
  if (typeof value === "string") {
    const message = textProblem(value);
    return message === undefined ? undefined : { path: [], message };
  }
  if (value === null || typeof value !== "object" || value instanceof Uint8Array) return undefined;
  const open: Frame[] = [{ value, parent: undefined, key: "", depth: 1, free: false }];
  // A YAML body may hold the same list a hundred times over (its aliases): it is read once.
  const seen = new WeakSet<object>([value]);
  for (let frame = open.pop(); frame !== undefined; frame = open.pop()) {
    const list = Array.isArray(frame.value) ? (frame.value as unknown[]) : undefined;
    const names = list === undefined ? Object.keys(frame.value) : undefined;
    const size = list?.length ?? (names as string[]).length;
    for (let index = 0; index < size; index++) {
      const key = names === undefined ? index : (names[index] as string);
      const item = (frame.value as Record<string | number, unknown>)[key];
      const isFree = frame.free || (frame.parent === undefined && free.has(String(key)));
      if (names !== undefined && !isFree) {
        const name = String(key);
        const message = textProblem(name);
        // The name as it can be written: the path goes into the answer.
        if (message !== undefined) return { path: pathOf(frame, printable(name)), message };
      }
      if (typeof item === "string") {
        const message = isFree ? undefined : textProblem(item);
        if (message !== undefined) return { path: pathOf(frame, key), message };
      } else if (item !== null && typeof item === "object") {
        if (frame.depth >= MAX_JSON_DEPTH) {
          return {
            // Where the limit is passed, without the whole way there.
            path: pathOf(frame, key).slice(0, 8),
            message: `The JSON nests deeper than ${MAX_JSON_DEPTH} levels.`,
          };
        }
        if (seen.has(item)) continue;
        seen.add(item);
        open.push({ value: item, parent: frame, key, depth: frame.depth + 1, free: isFree });
      }
    }
  }
  return undefined;
}

const printable = (name: string) => name.toWellFormed().replaceAll("\u0000", "�");
