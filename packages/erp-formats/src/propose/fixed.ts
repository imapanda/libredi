import { isBlank } from "../values.ts";
import { type Choices, largest, quoted } from "./choices.ts";
import { addSigns, countOf } from "./csv.ts";
import { fieldName, UniqueNames } from "./names.ts";
import { recordCodes, recordRoles } from "./records.ts";
import type { SampleText } from "./text.ts";
import { type ColumnGuess, guessColumn, numberSigns } from "./values.ts";

/*
 * Drafts a fixed-width format. Nothing in the file says where a column ends: what the sample shows
 * is where a value starts after spaces in every line. Columns that touch each other cannot be told
 * apart, so every cut is a guess, and the import guide of the ERP has the last word.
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
    const columns = cuts.flatMap((cut, c): Record<string, unknown>[] => {
      const whole = (cuts[c + 1] ?? length) - cut;
      let width = whole;
      let cells = own.map((line) => line.slice(cut, cut + width));
      const values = cells.map((cell) => cell.trim());
      const title = `COLUMN_${c + 1}`;
      const columnAt = `${at}/columns/${place++}`;
      const counted = countOf(
        role,
        values.map((value) => value.replace(/^0+(?=[0-9])/, "")),
        sequence,
        roles,
        named,
      );
      if (counted !== undefined) {
        choices.add(
          counted.confidence,
          columnAt,
          `${title} of ${name} counts ${counted.count.join(", ")}`,
          counted.because,
          "a value like the others, if it is equal by chance",
        );
        return [{ name: title, count: counted.count, width, ...padding(cells, true) }];
      }
      const guess = zerosInFront(guessColumn(values, signs), values);
      const number = guess.options.type === "integer" || guess.options.type === "decimal";
      // Spaces after every number are not in its column: numbers end where they are aligned.
      const after = number ? spacesAfter(cells) : 0;
      if (after > 0) {
        place++;
        width -= after;
        cells = cells.map((cell) => cell.slice(0, width));
      }
      const sides = padding(cells, number);
      const side = sides.align ?? (number ? "right" : "left");
      choices.add(
        guess.confidence,
        columnAt,
        `${title} of ${name} is ${guess.choice}, on the ${side} of ${width} characters${sides.pad === undefined ? "" : ", with zeros in front"}`,
        guess.because,
        guess.otherwise,
      );
      const field = `column_${c + 1}`;
      return [
        {
          name: title,
          field: role.repeats ? field : `${name}.${field}`,
          ...guess.options,
          width,
          ...sides,
        },
        ...(after > 0 ? [{ name: `FILLER_${c + 1}`, value: "", width: after }] : []),
      ];
    });
    return {
      name,
      ...(role.repeats ? { source: role.code === "" ? "rows" : `${name}_list` } : {}),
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

/** How many spaces end every value of a column of numbers that has spaces in front of some. */
function spacesAfter(cells: readonly string[]): number {
  const filled = cells.filter((cell) => cell.trim() !== "");
  if (!filled.some((cell) => cell.startsWith(" "))) return 0;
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
