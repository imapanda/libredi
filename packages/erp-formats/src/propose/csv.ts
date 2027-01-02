import { isBlank as isEmpty, trimSpaces } from "../values.ts";
import { type Choices, largest, MAX_COLUMNS, quoted, refuseLarge } from "./choices.ts";
import { fieldName, UniqueNames } from "./names.ts";
import { type RecordRole, recordCodes, recordRoles } from "./records.ts";
import type { SampleText } from "./text.ts";
import { type ColumnGuess, guessColumn, type NumberSigns, numberSigns } from "./values.ts";

/*
 * Drafts a CSV format: the separator that cuts the lines evenly, whether the first line names the
 * columns, the records a file mixes, and what the values of each column are.
 */

const SEPARATORS = [";", ",", "\t", "|"] as const;
const NAMES: Readonly<Record<string, string>> = {
  ";": "a semicolon",
  ",": "a comma",
  "\t": "a tab",
  "|": "a bar",
};

interface Cut {
  readonly separator: string;
  readonly quoting: "minimal" | "all" | "none";
  readonly rows: readonly string[][];
}

/** Cuts a text into rows, or gives undefined when its quotes do not go in pairs. */
function cut(text: string, separator: string, quotes: boolean): Cut | undefined {
  const rows: string[][] = [];
  let quotedCells = 0;
  let cells = 0;
  let row: string[] = [];
  let index = 0;
  while (index < text.length) {
    let value = "";
    if (quotes && text[index] === '"') {
      quotedCells++;
      for (;;) {
        const close = text.indexOf('"', index + 1);
        if (close < 0) return undefined;
        value += text.slice(index + 1, close);
        index = close + 1;
        if (text[index] !== '"') break;
        value += '"';
      }
      const after = text[index];
      if (after !== undefined && after !== separator && after !== "\r" && after !== "\n")
        return undefined;
    } else {
      const start = index;
      while (index < text.length && text[index] !== separator && text[index] !== "\n") {
        if (quotes && text[index] === '"') return undefined;
        index++;
      }
      value = text.slice(start, index);
      if (value.endsWith("\r")) value = value.slice(0, -1);
    }
    row.push(value);
    cells++;
    if (text[index] === separator) {
      index++;
      // A separator at the very end leaves an empty value after it.
      if (index < text.length) continue;
      row.push("");
    } else {
      if (text[index] === "\r") index++;
      index++;
    }
    rows.push(row);
    row = [];
  }
  return { separator, quoting: !quotes ? "none" : quotedCells === cells ? "all" : "minimal", rows };
}

const isBlank = (row: readonly string[]) => row.every(isEmpty);

/** How many rows have the most common number of values, and that number. */
function usual(rows: readonly (readonly string[])[]): { width: number; share: number } {
  const counts = new Map<number, number>();
  for (const row of rows) counts.set(row.length, (counts.get(row.length) ?? 0) + 1);
  const [width, count] = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0] ?? [0, 0];
  return { width, share: rows.length === 0 ? 0 : count / rows.length };
}

/** The codes in the first column that tell several kinds of records apart, if it holds some. */
const kindsOf = (rows: readonly (readonly string[])[]): string[] | undefined =>
  recordCodes(
    rows.map((row) => row[0] ?? ""),
    rows.map((row) => row.length),
  );

/** How well a separator cuts a sample: 0 when it does not. */
function score(found: Cut): number {
  const rows = found.rows.filter((row) => !isBlank(row));
  const { width, share } = usual(rows);
  if (width > 1) return share * Math.min(width, 20);
  // Records of several kinds have several widths: the codes say so.
  return kindsOf(rows)?.length ?? 0;
}

/** The best way to cut a sample into values, or undefined when no separator cuts it evenly. */
export function cutCsv(text: string): { best: Cut; others: string[] } | undefined {
  const found = SEPARATORS.flatMap((separator) => {
    const way = cut(text, separator, true) ?? cut(text, separator, false);
    return way === undefined ? [] : [{ way, points: score(way) }];
  })
    .filter(({ points }) => points > 0)
    .sort((a, b) => b.points - a.points);
  const [best, ...rest] = found;
  if (best === undefined) return undefined;
  return {
    best: best.way,
    others: rest.filter(({ points }) => points * 2 > best.points).map(({ way }) => way.separator),
  };
}

interface ColumnDraft {
  name: string;
  field?: string;
  value?: string;
  count?: string[];
  groupBy?: true;
  [option: string]: unknown;
}

/** Drafts the CSV format of a sample, from the way it is cut. */
export function proposeCsv(
  file: string,
  sample: SampleText,
  { best, others }: NonNullable<ReturnType<typeof cutCsv>>,
  choices: Choices,
): Record<string, unknown> {
  const { separator, quoting } = best;
  refuseLarge(largest(best.rows.map((row) => row.length)), MAX_COLUMNS, "values on a line");
  const filled = best.rows.filter((row) => !isBlank(row));
  const { width, share } = usual(filled);
  const even = share === 1 || kindsOf(filled) !== undefined;
  choices.add(
    even && others.length === 0 ? "sure" : "likely",
    "/separator",
    `${NAMES[separator]} between values`,
    even
      ? others.length === 0
        ? "no other separator cuts the lines evenly"
        : "it cuts the lines into the most values, evenly"
      : `it cuts most lines into ${width} values, and ${Math.round((1 - share) * filled.length)} of ${filled.length} into another number`,
    others.length === 0 ? undefined : others.map((other) => NAMES[other]).join(" or "),
  );
  if (quoting === "none") {
    choices.add(
      "likely",
      "/quoting",
      "quotes are ordinary characters",
      'the sample has " inside values, and not in pairs around them',
      "a file with a quote that is missing by mistake",
    );
  }
  if (quoting === "all") {
    choices.add("likely", "/quoting", "every value is in quotes", "every value of the sample is");
  }
  const options: Record<string, unknown> = {};
  let rows = best.rows.map((row) => [...row]);

  const blank = rows.filter(isBlank).length;
  if (blank > 0) {
    options["blankLines"] = "skip";
    rows = rows.filter((row) => !isBlank(row));
    choices.add(
      "sure",
      "/blankLines",
      "lines that hold nothing are passed over",
      `the sample has ${blank}`,
    );
  }
  if (rows.length > 0 && rows.every((row) => row.length > 1 && row[row.length - 1] === "")) {
    options["trailingSeparator"] = true;
    for (const row of rows) row.pop();
    choices.add(
      rows.length > 1 ? "likely" : "guess",
      "/trailingSeparator",
      "every line ends with the separator",
      "every line of the sample does",
      "a last column that is empty in the whole sample",
    );
  }
  const padded = rows.flat().filter((cell) => cell !== trimSpaces(cell) && !isEmpty(cell));
  if (padded.length > 0) {
    options["trimValues"] = true;
    rows = rows.map((row) => row.map(trimSpaces));
    choices.add(
      "likely",
      "/trimValues",
      "spaces around a value are padding",
      `${padded.length} values have some, such as ${quoted(padded[0] as string)}`,
      "leave it out if a space at the start or the end of a text matters",
    );
  }

  const signs = numberSigns(rows.flat());
  addSigns(signs, options, choices);

  const firsts = rows.map((row) => row[0] ?? "");
  const codes = kindsOf(rows);
  const files =
    codes === undefined
      ? [oneKind(file, rows, signs, options, choices)]
      : [severalKinds(file, rows, firsts, codes, signs, choices)];
  return {
    formatVersion: 1,
    format: "csv",
    encoding: sample.encoding,
    ...(sample.bom ? { bom: true } : {}),
    lineEnding: sample.lineEnding,
    separator,
    ...(quoting === "minimal" ? {} : { quoting }),
    ...options,
    files,
  };
}

/** The decimal mark and the thousands separator of a file, when its values show them. */
export function addSigns(
  signs: ReturnType<typeof numberSigns>,
  options: Record<string, unknown>,
  choices: Choices,
): void {
  const because = `a value shows it: ${quoted(signs.shownBy ?? "")}`;
  if (signs.decimalMark !== undefined) {
    options["decimalMark"] = signs.decimalMark;
    const choice = `decimals after ${quoted(signs.decimalMark)}`;
    if (signs.otherMark === undefined && !signs.doubtful) {
      choices.add("sure", "/decimalMark", choice, because);
    } else if (signs.otherMark === undefined) {
      choices.add(
        "likely",
        "/decimalMark",
        choice,
        `${because}, which may be a version`,
        `decimalMark: ${quoted(signs.decimalMark === "." ? "," : ".")}, if it is one`,
      );
    } else {
      choices.add(
        "likely",
        "/decimalMark",
        choice,
        `most values that show one have it, such as ${quoted(signs.shownBy ?? "")}`,
        `the one of ${quoted(signs.otherMark)}, which each column written so has for itself`,
      );
    }
  } else if (signs.thousandsSeparator === ".") {
    // The default is a point, which these numbers have between their thousands.
    options["decimalMark"] = ",";
    choices.add(
      "likely",
      "/decimalMark",
      'decimals after ","',
      "a point is between thousands, and the sample has no decimals",
    );
  }
  if (signs.thousandsSeparator !== undefined && signs.thousandsSeparator !== signs.decimalMark) {
    options["thousandsSeparator"] = signs.thousandsSeparator;
    choices.add(
      "sure",
      "/thousandsSeparator",
      `thousands separated by ${quoted(signs.thousandsSeparator)}`,
      because,
    );
  }
}

/** How many lines at the start hold one value, when the others hold several: titles of a report. */
function titleLines(rows: readonly (readonly string[])[]): number {
  const alone = (row: readonly string[]) => row.filter((cell) => cell !== "").length === 1;
  const first = rows.findIndex((row) => !alone(row));
  return first > 0 && first <= 5 && rows.length > first + 1 ? first : 0;
}

/** A file whose lines are all of one kind, with a line of names or without one. */
function oneKind(
  file: string,
  all: readonly string[][],
  signs: NumberSigns,
  options: Record<string, unknown>,
  choices: Choices,
): Record<string, unknown> {
  const width = largest(all.map((row) => row.length));
  const titles = titleLines(all);
  if (titles > 0) {
    choices.add(
      "guess",
      "/files/0",
      `${titles === 1 ? "the first line is a title" : `the first ${titles} lines are titles`}, and not described here`,
      `${quoted(all[0]?.find((cell) => cell !== "") ?? "")} is alone on its line, and a format has no place for it: the sample is not read until it is taken out of the export`,
      "a record of its own, if the ERP needs the line",
    );
  }
  const [first = [], ...rest] = all.slice(titles);
  const named = looksLikeNames(first, rest);
  const rows = named === undefined ? [first, ...rest] : rest;
  const short = rows.filter((row) => row.length < width).length;
  if (short > 0) {
    options["shortRecords"] = "accept";
    choices.add(
      "guess",
      "/shortRecords",
      `lines may stop before their ${width} columns`,
      `${short} of ${rows.length} do`,
      "lines cut by mistake, or another separator",
    );
  }
  if (named !== undefined) {
    choices.add(
      named.confidence,
      "/files/0/header",
      "the first line names the columns",
      named.because,
      named.confidence === "guess"
        ? "a line of values like the others: the names and the fields drafted here are then values of your file, to replace before you share it"
        : "a line of values like the others",
    );
  } else {
    choices.add(
      "likely",
      "/files/0/header",
      "no line of names",
      "the first line looks like the others",
      "header: true, if it holds names",
    );
  }
  const names = new UniqueNames();
  const headers = new UniqueNames();
  const columns = Array.from({ length: width }, (_, index): ColumnDraft => {
    const written = named === undefined ? "" : (first[index] ?? "");
    const name = headers.take(written === "" ? `COLUMN_${index + 1}` : written);
    if (named !== undefined && name !== written) {
      choices.add(
        "guess",
        "/files/0/header",
        `column ${index + 1} is called ${name}`,
        written === ""
          ? "the line of names has none for it, and a column needs one: the sample is not read until it has"
          : `the line of names has ${quoted(written)} twice, and a column needs a name of its own: the sample is not read until it has`,
        "columnsByName: true without that column, if nobody needs it",
      );
    }
    const guess = guessColumn(
      rows.map((row) => row[index] ?? ""),
      signs,
    );
    describe(guess, `/files/0/records/0/columns/${index}`, name, choices);
    return { name, field: names.take(fieldName(written, `column_${index + 1}`)), ...guess.options };
  });
  const kinds = codeColumn(rows);
  if (kinds !== undefined) {
    choices.add(
      "guess",
      "/files/0/records",
      "every line is of the same kind",
      "they have the same number of values",
      `a kind for each value of ${columns[kinds.column]?.name} (${kinds.codes.map(quoted).join(", ")}), if it is a code that says what the line is`,
    );
  }
  const key = groupingColumn(rows, columns);
  if (key === undefined) {
    choices.add(
      "guess",
      "/files/0/records/0",
      "the whole file is one document",
      "no column has values that repeat on lines that follow each other",
      "groupBy: true on the column whose change starts another document, such as an order number",
    );
  } else {
    (columns[key] as ColumnDraft).groupBy = true;
    choices.add(
      "guess",
      `/files/0/records/0/columns/${key}/groupBy`,
      `lines with the same ${columns[key]?.name} are one document`,
      "its values repeat on lines that follow each other",
      "another column, or none if the whole file is one document",
    );
  }
  return {
    name: file,
    ...(named === undefined ? {} : { header: true }),
    records: [{ name: "row", source: "rows", columns }],
  };
}

const describe = (guess: ColumnGuess, at: string, name: string, choices: Choices): void =>
  choices.add(guess.confidence, at, `${name} is ${guess.choice}`, guess.because, guess.otherwise);

/** A column near the start that may hold the code of the record: a few short ones that come back. */
function codeColumn(
  rows: readonly (readonly string[])[],
): { column: number; codes: string[] } | undefined {
  for (const column of [0, 1, 2]) {
    const values = rows.map((row) => row[column] ?? "");
    const codes = [...new Set(values)];
    if (codes.length < 2 || codes.length > 6 || codes.length === values.length) continue;
    if (codes.every((code) => /^[A-Z][A-Z0-9]{0,2}$/.test(code))) return { column, codes };
  }
  return undefined;
}

/** Whether the first line names the columns: texts, unlike what is under them. */
function looksLikeNames(
  first: readonly string[],
  rest: readonly string[][],
): { confidence: "likely" | "guess"; because: string } | undefined {
  const names = first.filter((cell) => cell !== "");
  if (names.length === 0 || names.length * 2 < first.length) return undefined;
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (names.some((cell) => /^[+-]?[0-9][0-9 .,/:-]*$/.test(cell) || cell.length > 60))
    return undefined;
  if (rest.length === 0 && twice === undefined)
    return {
      confidence: "guess",
      because: "its values are all different texts, and there is no other line",
    };
  // A name is not a value of its column.
  const repeated = first.some(
    (cell, index) => cell !== "" && rest.some((row) => row[index] === cell),
  );
  if (repeated) return undefined;
  const values = rest.flat().some((cell) => /^[+-]?[0-9]/.test(cell));
  if (twice !== undefined) {
    // Names may come twice, and so may the values of a line: digits under them tell, in a code such
    // as A1 too, when no name has one.
    const digits = (cells: readonly string[]) => cells.some((cell) => /[0-9]/.test(cell));
    if (digits(first) || !digits(rest.flat())) return undefined;
    return {
      confidence: "guess",
      because: `it holds no digit, where the other lines do, although it has ${quoted(twice)} twice`,
    };
  }
  return values
    ? {
        confidence: "likely",
        because: "it holds texts only, where the other lines hold numbers or dates",
      }
    : {
        confidence: "guess",
        because: "its values are all different, and none comes again in its column",
      };
}

/** The first column whose values come in runs, one of them at least of several lines. */
function groupingColumn(
  rows: readonly string[][],
  columns: readonly ColumnDraft[],
): number | undefined {
  const index = columns.findIndex((_, place) => {
    const values = rows.map((row) => row[place] ?? "");
    if (values.includes("")) return false;
    const runs = values.filter((value, i) => i === 0 || value !== values[i - 1]);
    return runs.length < values.length && runs.length > 1 && new Set(runs).size === runs.length;
  });
  return index < 0 ? undefined : index;
}

/** A file that mixes records of several kinds, told apart by the code in their first column. */
function severalKinds(
  file: string,
  rows: readonly string[][],
  firsts: readonly string[],
  codes: readonly string[],
  signs: NumberSigns,
  choices: Choices,
): Record<string, unknown> {
  choices.add(
    "likely",
    "/files/0/records",
    `the first column tells ${codes.length} kinds of records apart: ${codes.map(quoted).join(", ")}`,
    "each code has its own number of columns",
  );
  const roles = recordRoles(firsts, codes, choices, (index) => `/files/0/records/${index}`);
  const names = new UniqueNames();
  const named = roles.map((role) =>
    names.take(fieldName(role.code, "record")).replace(/^(?=[0-9])/, "record_"),
  );
  return {
    name: file,
    records: roles.map((role, r) => {
      const own = rows.filter((_, index) => firsts[index] === role.code);
      const name = named[r] as string;
      const width = own[0]?.length ?? 1;
      const columns = Array.from({ length: width }, (_, index): ColumnDraft => {
        if (index === 0) return { name: "RECORD", value: role.code };
        const at = `/files/0/records/${r}/columns/${index}`;
        const values = own.map((row) => row[index] ?? "");
        const title = `COLUMN_${index + 1}`;
        const counted = countOf(role, values, firsts, roles, named);
        if (counted !== undefined) {
          choices.add(
            counted.confidence,
            at,
            `${title} of ${name} counts ${counted.count.join(", ")}`,
            counted.because,
            "a value like the others, if it is equal by chance",
          );
          return { name: title, count: counted.count };
        }
        const guess = guessColumn(values, signs);
        describe(guess, at, `${title} of ${name}`, choices);
        const field = `column_${index + 1}`;
        return { name: title, field: role.repeats ? field : `${name}.${field}`, ...guess.options };
      });
      return {
        name,
        ...(role.repeats ? { source: `${name}_list` } : {}),
        ...parentOf(role, roles, named),
        ...(role.placement === undefined ? {} : { placement: role.placement }),
        columns,
      };
    }),
  };
}

/** The name of the record type that a kind belongs to, for its description. */
export function parentOf(
  role: RecordRole,
  roles: readonly RecordRole[],
  named: readonly string[],
): { parent?: string } {
  const parent = named[roles.findIndex(({ code }) => code === role.parent)];
  return role.parent === undefined || parent === undefined ? {} : { parent };
}

/** What a column of a record at the end counts, when its value is a number of records. */
export function countOf(
  role: RecordRole,
  values: readonly string[],
  sequence: readonly string[],
  roles: readonly RecordRole[],
  names: readonly string[],
): { count: string[]; confidence: "likely" | "guess"; because: string } | undefined {
  if (role.placement !== "document-end" && role.placement !== "file-end") return undefined;
  if (!values.every((value) => /^[0-9]+$/.test(value))) return undefined;
  // The records each one speaks of: those since the last of its kind, or the whole file.
  const scopes: string[][] = [];
  let scope: string[] = [];
  for (const code of sequence) {
    scope.push(code);
    if (code !== role.code) continue;
    scopes.push(scope);
    scope = [];
  }
  const opening = roles.find((other) => !other.repeats && other.placement === undefined)?.code;
  const kinds = roles.flatMap((other, index) =>
    other.repeats || (role.placement === "file-end" && other.code === opening) ? [[index]] : [],
  );
  const all = roles.flatMap((other, index) =>
    role.placement === "file-end" ||
    (other.placement !== "file-start" && other.placement !== "file-end")
      ? [index]
      : [],
  );
  for (const indexes of [...kinds, all]) {
    const counted = indexes.map((index) => roles[index]?.code);
    const right = scopes.every(
      (records, index) =>
        records.filter((code) => counted.includes(code)).length === Number(values[index]),
    );
    if (!right) continue;
    const strong = values.some((value) => Number(value) > 2);
    return {
      count: indexes.map((index) => names[index] as string),
      confidence: strong ? "likely" : "guess",
      because: `${quoted(values[0] as string)} is their number`,
    };
  }
  return undefined;
}
