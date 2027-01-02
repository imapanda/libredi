import { isBlank } from "../values.ts";
import { type Choices, largest, quoted } from "./choices.ts";
import { addSigns, countOf, parentOf } from "./csv.ts";
import { fieldName, UniqueNames } from "./names.ts";
import { recordCodes, recordRoles } from "./records.ts";
import type { SampleText } from "./text.ts";
import { type ColumnGuess, guessColumn, numberSigns } from "./values.ts";

/*
 * Drafts a fixed-width format. Nothing in the file says where a column ends: what the sample shows
 * is where a value starts after spaces in every line. Columns that touch each other cannot be told
 * apart, so every cut is a guess, and the import guide of the ERP has the last word. A wrong cut
 * must fail on the next file, and not give a part of a value: see `shareSpaces`.
 */

/** A group of lines cut into the same columns. */
interface Layout {
  readonly length: number;
  readonly cuts: readonly number[];
}

/** Whether the lines of a text can be fixed-width records: as long as each other, by kind. */
export function looksFixed(lines: readonly string[]): boolean {
  const filled = lines.filter((line) => !isBlank(line));
  if (filled.length < 2) return false;
  const lengths = new Set(filled.map((line) => [...line].length));
  if (largest([...lengths]) < 10) return false;
  return (
    lengths.size <= Math.max(1, Math.min(10, filled.length / 2)) ||
    codesOf(filled) !== undefined ||
    // Lines whose spaces at the end are left out still have columns that spaces keep apart.
    filled.every((line) => / {2}/.test(line.trim()))
  );
}

/** The code at the start of each line, when one of one to three characters tells them apart. */
function codesOf(lines: readonly string[]): { codes: string[]; firsts: string[] } | undefined {
  const shapes = lines.map((line) => [...line].length);
  for (const width of [2, 1, 3]) {
    const firsts = lines.map((line) => line.slice(0, width));
    const codes = recordCodes(firsts, shapes);
    if (codes?.every((code) => /^[A-Z0-9]+$/.test(code))) return { codes, firsts };
  }
  return undefined;
}

/** Where a column starts: after spaces, in every line that has something there. */
function cutsOf(lines: readonly string[], from: number, length: number): number[] {
  const filled = Array.from({ length }, (_, index) =>
    lines.some((line) => (line[index] ?? " ") !== " "),
  );
  const cuts = [from];
  for (let index = from + 1; index < length; index++) {
    // A value starts where every line has a space before it, or nothing at all.
    if (filled[index] && !filled[index - 1]) cuts.push(index);
  }
  return cuts;
}

/** Drafts the fixed-width format of a sample. */
export function proposeFixedWidth(
  file: string,
  sample: SampleText,
  all: readonly string[],
  choices: Choices,
): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  const lines = all.filter((line) => !isBlank(line));
  if (lines.length < all.length) {
    options["blankLines"] = "skip";
    choices.add(
      "sure",
      "/blankLines",
      "lines that hold nothing are passed over",
      `the sample has ${all.length - lines.length}`,
    );
  }
  const found = codesOf(lines);
  const sequence = found?.firsts ?? lines.map(() => "");
  const codes = found?.codes ?? [""];
  if (found !== undefined) {
    choices.add(
      "likely",
      "/files/0/records",
      `the first ${found.codes[0]?.length} characters tell ${codes.length} kinds of records apart: ${codes.map(quoted).join(", ")}`,
      "lines with the same code have the same length",
    );
  }
  const roles =
    found === undefined
      ? [{ code: "", repeats: true }]
      : recordRoles(sequence, codes, choices, (index) => `/files/0/records/${index}`);
  const names = new UniqueNames();
  const named = roles.map(({ code }) =>
    names.take(code === "" ? "row" : fieldName(code, "record").replace(/^(?=[0-9])/, "record_")),
  );

  const layouts = roles.map((role): Layout & { own: string[] } => {
    const own = lines.filter((_, index) => sequence[index] === role.code);
    const lengths = own.map((line) => line.length);
    const length = largest(lengths);
    const shortest = lengths.reduce((least, each) => Math.min(least, each), length);
    if (shortest < length) {
      options["shortRecords"] = "accept";
      choices.add(
        "likely",
        "/shortRecords",
        "lines may stop before their last columns",
        `the lines ${role.code === "" ? "" : `of ${quoted(role.code)} `}have from ${shortest} to ${length} characters, as when spaces at the end are left out`,
        "records of several kinds",
      );
    }
    return { own, length, cuts: cutsOf(own, role.code.length, length) };
  });
  const texts = layouts.flatMap(({ own, cuts, length }) =>
    own.flatMap((line) =>
      cuts.map((cut, index) => line.slice(cut, cuts[index + 1] ?? length).trim()),
    ),
  );
  const signs = numberSigns(texts);
  addSigns(signs, options, choices);

  const records = roles.map((role, r) => {
    const { own, cuts, length } = layouts[r] as (typeof layouts)[number];
    const name = named[r] as string;
    const at = `/files/0/records/${r}`;
    choices.add(
      "guess",
      at,
      `${name} has ${cuts.length} ${cuts.length === 1 ? "column" : "columns"} from character ${(cuts[0] ?? 0) + 1}, cut before characters ${
        cuts
          .slice(1)
          .map((cut) => cut + 1)
          .join(", ") || "none"
      }`,
      "every line has spaces before these places; columns that touch each other are not told apart",
      "the widths that the guide of the ERP gives",
    );
    const code =
      role.code === "" ? [] : [{ name: "RECORD", value: role.code, width: role.code.length }];
    /** Where the next column goes in the description: fillers take places too. */
    let place = code.length;
    const pieces = cuts.map((cut, c): Piece => {
      const end = cuts[c + 1] ?? length;
      const values = own.map((line) => line.slice(cut, end).trim());
      const counted = countOf(
        role,
        values.map((value) => value.replace(/^0+(?=[0-9])/, "")),
        sequence,
        roles,
        named,
      );
      const guess = zerosInFront(guessColumn(values, signs), values);
      const { type } = guess.options;
      const number = counted !== undefined || type === "integer" || type === "decimal";
      return {
        title: `COLUMN_${c + 1}`,
        field: `column_${c + 1}`,
        start: cut,
        end,
        before: 0,
        right: false,
        grows: false,
        values,
        guess,
        number,
        ...(counted && { counted }),
      };
    });
    const columns = shareSpaces(pieces, own).flatMap((piece): Record<string, unknown>[] => {
      const { title, field, start, before, grows, counted, guess, number, right } = piece;
      const made: Record<string, unknown>[] = [];
      if (before > 0) {
        choices.add(
          "guess",
          `${at}/columns/${place++}`,
          `the ${before} ${before === 1 ? "character" : "characters"} before ${title} of ${name} hold nothing`,
          "no line has anything there, and what is on either side may be longer in another file, which is then refused",
          `a part of ${title}, or of the column before it`,
        );
        made.push({ name: title.replace("COLUMN", "GAP"), value: "", width: before });
      }
      const columnAt = `${at}/columns/${place++}`;
      let width = piece.end - start;
      let cells = own.map((line) => line.slice(start, piece.end));
      const from = grows ? ", from the end of the longest value before it" : "";
      if (counted !== undefined) {
        choices.add(
          counted.confidence,
          columnAt,
          `${title} of ${name} counts ${counted.count.join(", ")}${from}`,
          counted.because,
          "a value like the others, if it is equal by chance",
        );
        return [...made, { name: title, count: counted.count, width, ...padding(cells, true) }];
      }
      // Spaces after every number are not in its column: numbers end where they are aligned.
      const after = right ? spacesAfter(cells) : 0;
      if (after > 0) {
        place++;
        width -= after;
        cells = cells.map((cell) => cell.slice(0, width));
      }
      const sides = right && !number ? { align: "right" as const } : padding(cells, number);
      const side = sides.align ?? (number ? "right" : "left");
      choices.add(
        grows && guess.confidence === "sure" ? "likely" : guess.confidence,
        columnAt,
        `${title} of ${name} is ${guess.choice}, on the ${side} of ${width} characters${sides.pad === undefined ? "" : ", with zeros in front"}${from}`,
        guess.because,
        grows
          ? [guess.otherwise, "another width, which the guide of the ERP gives"]
              .filter(Boolean)
              .join("; ")
          : guess.otherwise,
      );
      return [
        ...made,
        {
          name: title,
          field: role.repeats ? field : `${name}.${field}`,
          ...guess.options,
          width,
          ...sides,
        },
        ...(after > 0
          ? [{ name: title.replace("COLUMN", "FILLER"), value: "", width: after }]
          : []),
      ];
    });
    return {
      name,
      ...(role.repeats ? { source: role.code === "" ? "rows" : `${name}_list` } : {}),
      ...parentOf(role, roles, named),
      ...("placement" in role && role.placement !== undefined ? { placement: role.placement } : {}),
      columns: [...code, ...columns],
    };
  });
  return {
    formatVersion: 1,
    format: "fixed-width",
    encoding: sample.encoding,
    ...(sample.bom ? { bom: true } : {}),
    lineEnding: sample.lineEnding,
    ...options,
    files: [{ name: file, records }],
  };
}

/** A column as the cuts give it, and what its values are. */
interface Piece {
  readonly title: string;
  readonly field: string;
  readonly start: number;
  readonly end: number;
  /** Characters in front of it that belong to no column. */
  readonly before: number;
  /** Whether it starts where the longest value before it ends, for a wider number to fit. */
  readonly grows: boolean;
  readonly values: readonly string[];
  readonly guess: ColumnGuess;
  readonly number: boolean;
  /** Whether its values are on the right of it, numbers or not. */
  readonly right: boolean;
  readonly counted?: NonNullable<ReturnType<typeof countOf>>;
}

/**
 * Gives the spaces between two columns to the one that may need them. Cut where the widest number
 * of the sample starts, the next file would leave the first digits of a wider one in the text
 * before it, and nothing would say so. A number takes the spaces: a longer text before it then
 * ends in the number, which is refused. Digits that may be a code take nothing, as any text in
 * them would pass: the spaces are a column of their own, which holds nothing.
 */
function shareSpaces(pieces: readonly Piece[], lines: readonly string[]): Piece[] {
  const shared: Piece[] = [];
  for (const given of pieces) {
    const cells = lines.map((line) => line.slice(given.start, given.end));
    const filled = cells.filter((cell) => cell.trim() !== "");
    const zeros = given.number && padding(cells, true).pad !== undefined;
    const values = filled.map((cell) => cell.trim());
    // A date, or a long code, is as long in every file, and as well on the left as on the right.
    const settled =
      given.guess.options.type === "date" ||
      values.every((value) => value.length >= 8 && value.length === values[0]?.length);
    const onTheRight =
      filled.some((cell) => cell.startsWith(" ")) && filled.every((cell) => !cell.endsWith(" "));
    const digits = values.length > 0 && values.every((value) => /^[0-9]+$/.test(value));
    // All of them start in one place and end in several: whatever they are, they are on the left.
    const onTheLeft =
      filled.every((cell) => !cell.startsWith(" ")) &&
      new Set(values.map((value) => value.length)).size > 1;
    const right = !onTheLeft && (given.number || (!settled && (onTheRight || digits)));
    const piece = { ...given, right };
    const previous = shared.at(-1);
    if (previous === undefined || !right) {
      shared.push(piece);
      continue;
    }
    // Where the longest value before ends: at its start when it has none.
    const end = lines.reduce(
      (most, line) => Math.max(most, line.slice(0, previous.end).trimEnd().length),
      previous.start,
    );
    if (end === previous.start) shared.pop();
    else shared[shared.length - 1] = { ...previous, end };
    const grows = given.number && !zeros;
    shared.push(grows ? { ...piece, start: end, grows } : { ...piece, before: piece.start - end });
  }
  return shared;
}

/** Digits with zeros in front, which a fixed-width file often writes for a number. */
function zerosInFront(guess: ColumnGuess, values: readonly string[]): ColumnGuess {
  const filled = values.filter((value) => value !== "");
  if (guess.options.type !== undefined || !filled.every((value) => /^[0-9]+$/.test(value)))
    return guess;
  if (!filled.some((value) => value.length > 1 && value.startsWith("0"))) return guess;
  return {
    ...guess,
    confidence: "guess",
    otherwise:
      'type: decimal with pad: "0", if the zeros are padding; with scale and impliedDecimals: true too, if its last digits are decimals',
  };
}

/** How many spaces end every value of a column. */
function spacesAfter(cells: readonly string[]): number {
  const filled = cells.filter((cell) => cell.trim() !== "");
  if (filled.length === 0) return 0;
  return filled.reduce(
    (least, cell) => Math.min(least, cell.length - cell.trimEnd().length),
    Number.MAX_SAFE_INTEGER,
  );
}

/** The side of the values in a column, and the character that fills the other one. */
function padding(
  cells: readonly string[],
  number: boolean,
): { align?: "left" | "right"; pad?: "0" } {
  const filled = cells.filter((cell) => cell.trim() !== "");
  if (
    number &&
    filled.length > 0 &&
    filled.every((cell) => /^-?0/.test(cell) && !cell.endsWith(" "))
  ) {
    return { pad: "0" };
  }
  const right =
    filled.some((cell) => cell.startsWith(" ")) && filled.every((cell) => !cell.endsWith(" "));
  if (number === right) return {};
  return { align: right ? "right" : "left" };
}
