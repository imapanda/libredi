/*
 * A proposal is a format description drafted from a sample file, for its author to correct. It is
 * only worth something if it says what it does not know: every choice is listed with its reason,
 * how sure it is, and what else it could be.
 */

/**
 * `sure`: of the forms that are tried here, the sample fits one. `likely`: the sample speaks for it,
 * and another file could say otherwise. `guess`: the sample does not say, the author must.
 */
export type Confidence = "sure" | "likely" | "guess";

export interface Choice {
  /** Where the choice is in the description, as a JSON Pointer: /separator, /files/0/records/1. */
  readonly at: string;
  /** What was chosen, in words. */
  readonly choice: string;
  /** What the sample shows that led to it. */
  readonly because: string;
  readonly confidence: Confidence;
  /** What else it may be, for the author to put instead. */
  readonly otherwise?: string;
}

/** A sample that no description can be drafted from, and why. */
export class ProposalError extends Error {}

/**
 * The most lines, and the most values on a line or different names in a tree, of a sample. A few
 * documents are enough to draft from, and some of the checks compare every column with the others.
 */
export const MAX_LINES = 50_000;
export const MAX_COLUMNS = 1_000;

/** Refuses a sample that is not one: it would take minutes, and say no more. */
export function refuseLarge(count: number, most: number, what: string): void {
  if (count <= most) return;
  throw new ProposalError(
    `The sample has more than ${most} ${what}: take a file of a few documents.`,
  );
}

/** Collects the choices of a proposal. */
export class Choices {
  readonly list: Choice[] = [];

  add(
    confidence: Confidence,
    at: string,
    choice: string,
    because: string,
    otherwise?: string,
  ): void {
    this.list.push({
      at,
      choice,
      because,
      confidence,
      ...(otherwise === undefined ? {} : { otherwise }),
    });
  }
}

/** The largest of some numbers, however many: a call takes about 100,000 arguments at most. */
export const largest = (numbers: readonly number[]): number =>
  numbers.reduce((most, number) => Math.max(most, number), 0);

/** A value as a reason quotes it: short, and with its control characters visible. */
export const quoted = (text: string): string =>
  JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}...` : text);
