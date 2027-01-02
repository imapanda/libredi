import { type Choices, quoted } from "./choices.ts";

/*
 * Which kinds of records a file mixes, from the code that starts each one, and what each is: the
 * one that starts a document, the ones that repeat in it, and those of the file itself.
 */

export interface RecordRole {
  readonly code: string;
  readonly placement?: "file-start" | "document-end" | "file-end";
  /** Whether it repeats in a document, and so gives a list. */
  readonly repeats: boolean;
  /** The code of the record that it belongs to, when that is another one than the document. */
  readonly parent?: string;
}

/** More codes than this, and the first column is a value like any other. */
const MAX_CODES = 20;

/**
 * The codes that tell the records of a file apart, in the order they come, or undefined when the
 * first column is not a code. `shapes` tells how many values or characters each record has.
 */
export function recordCodes(
  firsts: readonly string[],
  shapes: readonly number[],
): string[] | undefined {
  const codes = [...new Set(firsts)];
  if (codes.length < 2 || codes.length > MAX_CODES || codes.length * 2 > firsts.length + 2)
    return undefined;
  if (codes.some((code) => code === "" || code.length > 10 || /\s/.test(code))) return undefined;
  // Each code has one shape, and the codes do not all have the same: a column of values does not
  // change the number of columns of its line.
  const shapeOf = new Map<string, Set<number>>();
  firsts.forEach((code, index) => {
    const known = shapeOf.get(code) ?? new Set();
    known.add(shapes[index] as number);
    shapeOf.set(code, known);
  });
  const own = [...shapeOf.values()];
  if (own.some((known) => known.size > 1)) return undefined;
  return new Set(own.map((known) => [...known][0])).size > 1 ? codes : undefined;
}

/** The codes that come just before a run of records of a kind. */
const before = (sequence: readonly string[], code: string): string[] => [
  ...new Set(sequence.filter((other, index) => other !== code && sequence[index + 1] === code)),
];

/**
 * The record that each kind belongs to: a line to the pallet before it, when another pallet comes
 * after the line in the same document. A kind that only comes after all of another may belong to
 * the document as well as to the last of them: the sample does not say.
 */
function parentsOf(
  sequence: readonly string[],
  inside: readonly string[],
  opening: string,
): Map<string, string> {
  const parents = new Map<string, string>();
  const chain = (code: string): string[] => {
    const parent = parents.get(code);
    return parent === undefined ? [code] : [code, ...chain(parent)];
  };
  const comesAgain = (parent: string, code: string): boolean => {
    let seen = false;
    return sequence.some((other) => {
      if (other === opening) seen = false;
      else if (other === code) seen = true;
      return seen && other === parent;
    });
  };
  for (const [index, code] of inside.entries()) {
    // A kind that first comes after this one may belong to it, and is no parent of it.
    const earlier = before(sequence, code).filter((other) => !inside.includes(other, index));
    const [first = [], ...others] = earlier.map(chain);
    const parent = first.find(
      (candidate) =>
        inside.includes(candidate) &&
        candidate !== code &&
        others.every((other) => other.includes(candidate)) &&
        comesAgain(candidate, code),
    );
    if (parent !== undefined) parents.set(code, parent);
  }
  return parents;
}

/**
 * The kind that comes before every run of `code` and never after one, and whether the sample shows
 * that the records of `code` do not belong to it: they never come after another one than the last.
 */
function lastBefore(
  sequence: readonly string[],
  inside: readonly string[],
  code: string,
  opening: string,
): { kind: string; shown: boolean } | undefined {
  const [kind, ...others] = before(sequence, code);
  if (kind === undefined || others.length > 0) return undefined;
  // One that first comes later belongs to this one, as its parent shows.
  if (!inside.includes(kind) || inside.indexOf(kind) > inside.indexOf(code)) return undefined;
  let count = 0;
  const shown = sequence.some((other) => {
    if (other === opening) count = 0;
    else if (other === kind) count++;
    return other === code && count > 1;
  });
  return { kind, shown };
}

/** What each kind of record is. Codes are in the order they come in the file. */
export function recordRoles(
  sequence: readonly string[],
  codes: readonly string[],
  choices: Choices,
  at: (index: number) => string,
): RecordRole[] {
  const count = (code: string) => sequence.filter((other) => other === code).length;
  const neverInARow = (code: string) =>
    sequence.every((other, index) => other !== code || sequence[index + 1] !== code);
  const first = codes[0] as string;
  const last = sequence[sequence.length - 1] as string;
  // A record once at the start, before one that comes several times and never twice in a row.
  const second = codes[1] as string;
  const fileStart =
    codes.length > 2 && count(first) === 1 && count(second) > 1 && neverInARow(second)
      ? first
      : undefined;
  const opening = fileStart === undefined ? first : second;
  const documents = count(opening);
  const fileEnd = last !== opening && count(last) === 1 && documents > 1 ? last : undefined;
  const ends = (code: string) =>
    code !== opening &&
    code !== fileEnd &&
    count(code) === documents &&
    sequence.every((other, index) => {
      const next = sequence[index + 1];
      return other !== code || next === undefined || next === opening || next === fileEnd;
    });
  const inside = codes.filter((code) => code !== fileStart && code !== opening && code !== fileEnd);
  const documentEnd = inside.length > 1 ? inside.find(ends) : undefined;
  const repeating = inside.filter((code) => code !== documentEnd);
  const parents = parentsOf(sequence, repeating, opening);

  const ordered = [
    ...(fileStart === undefined ? [] : [fileStart]),
    opening,
    ...repeating,
    ...(documentEnd === undefined ? [] : [documentEnd]),
    ...(fileEnd === undefined ? [] : [fileEnd]),
  ];
  return ordered.map((code, index): RecordRole => {
    const name = quoted(code);
    if (code === fileStart) {
      choices.add(
        "likely",
        at(index),
        `${name} starts the file`,
        `it comes once, before the first ${quoted(opening)}`,
        "a record of the first document",
      );
      return { code, placement: "file-start", repeats: false };
    }
    if (code === fileEnd) {
      choices.add(
        "likely",
        at(index),
        `${name} ends the file`,
        `it comes once, after ${documents} documents`,
        "a record of the last document",
      );
      return { code, placement: "file-end", repeats: false };
    }
    if (code === opening) {
      choices.add(
        documents > 1 ? "likely" : "guess",
        at(index),
        `${name} starts each document`,
        documents > 1
          ? `it comes ${documents} times, never twice in a row`
          : "it is the first record, and comes once",
        documents > 1
          ? undefined
          : "a record of the whole file, if the sample holds one document out of several",
      );
      return { code, repeats: false };
    }
    if (code === documentEnd) {
      choices.add(
        documents > 1 ? "likely" : "guess",
        at(index),
        `${name} ends each document`,
        documents > 1 ? "it is the last record of each" : "it is the last record, and comes once",
        documents > 1
          ? "a record that repeats, if it may come several times"
          : "placement: file-end, if it is about the whole file",
      );
      return { code, placement: "document-end", repeats: false };
    }
    const parent = parents.get(code);
    if (parent !== undefined) {
      choices.add(
        "likely",
        `${at(index)}/parent`,
        `each ${name} belongs to the ${quoted(parent)} before it`,
        `another ${quoted(parent)} comes after it in the same document`,
        "a list of the document: leave the parent out",
      );
      return { code, repeats: true, parent };
    }
    const last = lastBefore(sequence, repeating, code, opening);
    if (last !== undefined) {
      const kind = quoted(last.kind);
      choices.add(
        last.shown ? "likely" : "guess",
        at(index),
        `${name} repeats in a document`,
        last.shown
          ? `it comes after the last ${kind} of a document, and never between two`
          : `it comes after a ${kind}, and no document of the sample has two: it may belong to it`,
        `parent: the record type of ${kind}, if each ${name} belongs to the ${kind} before it`,
      );
      return { code, repeats: true };
    }
    choices.add(
      count(code) > documents ? "sure" : "likely",
      at(index),
      `${name} repeats in a document`,
      count(code) > documents
        ? `it comes ${count(code)} times for ${documents} ${documents === 1 ? "document" : "documents"}`
        : "it comes after the one that starts a document; a list holds one item as well as several",
    );
    return { code, repeats: true };
  });
}
