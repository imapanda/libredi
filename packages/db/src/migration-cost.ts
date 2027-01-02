/*
 * How long a migration holds a large table, as its author measured it. A statement that reads or
 * writes a whole table takes a time that grows with its rows: the reason that allows it
 * (lint/rules.ts) says `<seconds> s on <rows> rows of <table>`, which a reviewer can judge, and
 * which gives an estimate for another number of rows.
 */

export interface Cost {
  readonly seconds: number;
  readonly rows: number;
  readonly table: string;
}

/** The form of a measured cost, as messages show it. */
export const COST_FORM = "<seconds> s on <rows> rows of <table>";

/** The costs a reason gives: one per table, none when it has none in that form. */
export function measuredCosts(reason: string): Cost[] {
  const form =
    /(?<![\d.,])(\d+(?:\.\d+)?) s on ([1-9][\d,]*) rows of ([a-z][a-z0-9_]*\.[a-z0-9_]+)/g;
  return [...reason.matchAll(form)].map(([, seconds, rows, table]) => ({
    seconds: Number(seconds),
    rows: Number((rows ?? "").replaceAll(",", "")),
    table: table ?? "",
  }));
}
