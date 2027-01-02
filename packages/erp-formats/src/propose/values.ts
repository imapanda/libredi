import { compileDatePattern, readDate } from "../dates.ts";
import { type NumberStyle, readDecimal, type ThousandsSeparator } from "../values.ts";
import { type Confidence, quoted } from "./choices.ts";

/*
 * What the values of a column are: dates, numbers or texts. Every value of the sample counts, and
 * one that does not fit decides against. A text is what a column is when nothing says otherwise: it
 * is copied as it is, so nothing is lost if the author finds later that it was a number.
 */

/** How the numbers of a file are written, as far as its values show. */
export interface NumberSigns {
  decimalMark?: "." | ",";
  thousandsSeparator?: ThousandsSeparator;
  /** A value that shows them. */
  shownBy?: string;
  /**
   * What is between groups of three digits, in numbers that show nothing else. 552 100 554 may be
   * a code: it says something of its column, and nothing of the others.
   */
  grouping?: ThousandsSeparator;
  /** A value with the other decimal mark: 1.500 may then be one and a half or fifteen hundred. */
  otherMark?: string;
  /** Whether the values that show the decimal mark may all be versions or positions, such as 1.0. */
  doubtful?: boolean;
}

/** What a column was taken for: the options of its description, and why. */
export interface ColumnGuess {
  readonly options: {
    type?: "decimal" | "integer" | "date" | "boolean";
    datePattern?: string;
    twoDigitYearsFrom?: number;
    emptyAs?: string;
    sign?: "trailing";
    decimalMark?: "." | ",";
    thousandsSeparator?: ThousandsSeparator;
  };
  readonly choice: string;
  readonly because: string;
  readonly confidence: Confidence;
  readonly otherwise?: string;
}

/** Date patterns to try, the ones that leave the least doubt first. */
const DATES: readonly string[] = [
  "yyyy-MM-dd",
  "yyyy/MM/dd",
  "yyyy.MM.dd",
  "yyyyMMdd",
  "dd/MM/yyyy",
  "MM/dd/yyyy",
  "dd.MM.yyyy",
  "MM.dd.yyyy",
  "dd-MM-yyyy",
  "MM-dd-yyyy",
  "d/M/yyyy",
  "M/d/yyyy",
  "d.M.yyyy",
  "d-M-yyyy",
  "ddMMyyyy",
  "MMddyyyy",
  "dd/MM/yy",
  "MM/dd/yy",
  "dd.MM.yy",
  "dd-MM-yy",
  "yy/MM/dd",
  "yy-MM-dd",
];
const TIMES: readonly string[] = [
  "",
  " HH:mm",
  " HH:mm:ss",
  "'T'HH:mm:ss",
  " H:mm",
  "HHmm",
  "HHmmss",
];
/** Years that a date of a commercial document has: others mean that the digits are a number. */
const YEARS = { from: 1990, to: 2069 };
/** First of the hundred years that two digits are taken for. */
const TWO_DIGITS_FROM = 1970;
/** Texts that some tools write for no value. */
const NOTHING = ["NULL", "null", "N/A", "n/a", "NaN", "-", "#N/A"];

interface Candidate {
  text: string;
  twoDigits: boolean;
  compiled: ReturnType<typeof compileDatePattern>;
}

const CANDIDATES: readonly Candidate[] = DATES.flatMap((date) =>
  TIMES.flatMap((time) => {
    // Digits alone for the time only after digits alone for the date: 15/10/20300830 is no date.
    if (/^H/.test(time) && /[^a-zA-Z]/.test(date)) return [];
    const text = `${date}${time}`;
    const twoDigits = !date.includes("yyyy");
    return [
      {
        text,
        twoDigits,
        compiled: compileDatePattern(text, twoDigits ? TWO_DIGITS_FROM : undefined),
      },
    ];
  }),
);

/** The patterns that read every value as a date of a plausible year. */
function datePatterns(values: readonly string[]): Candidate[] {
  return CANDIDATES.filter(({ compiled }) =>
    values.every((value) => {
      const date = readDate(value, compiled);
      const year = Number(date?.slice(0, 4));
      return date !== undefined && year >= YEARS.from && year <= YEARS.to;
    }),
  );
}

const DIGITS = /^[0-9]+$/;
const SIGNED = /^[+-]?[0-9][0-9.,'   ’]*$|^[0-9][0-9.,'   ’]*[+-]$|^[+-]?[.,][0-9]+$/;

/** A number cut at its marks: what is between them, and which marks. */
function marksOf(value: string): { marks: string[]; groups: string[] } {
  const body = value.replace(/^[+-]/, "").replace(/[+-]$/, "");
  return { marks: body.match(/[^0-9]/g) ?? [], groups: body.split(/[^0-9]/) };
}

/** One figure, a point and one or two others: a price, and as often a version. */
const VERSION = /^[0-9]\.[0-9]{1,2}$/;

/** What the values that show one decimal mark show with it. */
interface Shown {
  readonly mark: "." | ",";
  /** How much they say: one that shows its thousands too says all, and a version little. */
  weight: number;
  by: string;
  thousands?: ThousandsSeparator;
  /** Whether all of them may be versions. */
  versions: boolean;
}

/**
 * The decimal mark and the thousands separator that the numbers of a file show. 1.234,50 shows
 * both, 12,5 its decimal mark, 1.234.567 its thousands separator; 1,500 shows nothing. When they
 * show two decimal marks, the one that most of them show is the one of the file.
 */
export function numberSigns(values: Iterable<string>): NumberSigns {
  const shown = new Map<string, Shown>();
  let grouped: { separator: ThousandsSeparator; by: string } | undefined;
  for (const value of values) {
    if (!SIGNED.test(value)) continue;
    const { marks, groups } = marksOf(value);
    const last = marks[marks.length - 1];
    if (last === undefined) continue;
    const others = new Set(marks.slice(0, -1));
    const lastGroup = groups[groups.length - 1] ?? "";
    const isMark = last === "." || last === ",";
    /** Groups of three digits after the first: 15.10.2030 has marks, and is no number. */
    const threes = (from: readonly string[]) => from.slice(1).every((group) => group.length === 3);
    if (
      isMark &&
      !others.has(last) &&
      threes(groups.slice(0, -1)) &&
      (others.size === 1 ||
        lastGroup.length !== 3 ||
        groups[0] === "0" ||
        (groups[0] ?? "").length > 3)
    ) {
      const thousands = [...others][0] as ThousandsSeparator | undefined;
      const known: Shown = shown.get(last) ?? {
        mark: last,
        weight: 0,
        by: value,
        versions: true,
      };
      if (!VERSION.test(value)) known.versions = false;
      known.weight += thousands === undefined ? (VERSION.test(value) ? 0.5 : 1) : 1_000_000;
      if (thousands !== undefined && known.thousands === undefined) {
        known.thousands = thousands;
        known.by = value;
      }
      shown.set(last, known);
    } else if (
      marks.every((mark) => mark === last) &&
      (marks.length > 1 || !isMark) &&
      threes(groups)
    ) {
      grouped ??= { separator: last as ThousandsSeparator, by: value };
    }
  }
  const [main, other] = [...shown.values()].sort((a, b) => b.weight - a.weight);
  // A point or a comma between thousands says what the decimal mark is not, for the whole file.
  const fromGroups =
    grouped !== undefined &&
    main?.thousands === undefined &&
    grouped.separator !== main?.mark &&
    (grouped.separator === "." || grouped.separator === ",");
  const thousands = main?.thousands ?? (fromGroups ? grouped?.separator : undefined);
  const by = main?.by ?? (fromGroups ? grouped?.by : undefined);
  return {
    ...(main === undefined ? {} : { decimalMark: main.mark }),
    ...(thousands === undefined ? {} : { thousandsSeparator: thousands }),
    ...(by === undefined ? {} : { shownBy: by }),
    ...(grouped === undefined ? {} : { grouping: grouped.separator }),
    ...(other === undefined ? {} : { otherMark: other.by }),
    ...(main?.versions ? { doubtful: true } : {}),
  };
}

type Agree = (one: string, several: string) => string;

/** What the values of a column are, given how the numbers of the file are written. */
export function guessColumn(all: readonly string[], signs: NumberSigns): ColumnGuess {
  const values = all.filter((value) => value !== "");
  const count = values.length;
  /** How the sample agrees with what a column is taken for: "the 3 values are dates". */
  const agree = (one: string, several: string) =>
    count === 1 ? `the only value is ${one}` : `the ${count} values are ${several}`;
  if (count === 0) {
    return {
      options: {},
      choice: "a text",
      because: "it is empty in the whole sample",
      confidence: "guess",
      otherwise: "type: decimal, integer or date, once a value shows it",
    };
  }
  return (
    withoutNothing(values, signs) ??
    asDate(values, agree) ??
    asNumber(values, signs, agree) ?? {
      options: {},
      choice: "a text",
      ...whyText(values),
    }
  );
}

/** Why a column is a text: a word settles it, and digits with marks may be a date after all. */
function whyText(
  values: readonly string[],
): Pick<ColumnGuess, "because" | "confidence" | "otherwise"> {
  const word = values.find((value) => /\p{L}{2}|^\p{L}/u.test(value));
  if (word !== undefined) {
    return { because: `${quoted(word)} is neither a number nor a date`, confidence: "sure" };
  }
  return {
    because: `${quoted(values.find((value) => !DIGITS.test(value)) ?? (values[0] as string))} is not a number, nor a date between ${YEARS.from} and ${YEARS.to}, in a form that is tried here`,
    confidence: "likely",
    otherwise: "type: date or decimal, with the options that describe how it is written",
  };
}

/** A column of dates or numbers but for one text that stands for no value, such as 00000000. */
function withoutNothing(values: readonly string[], signs: NumberSigns): ColumnGuess | undefined {
  const zeros = values.filter((value) => /^0[0 ./:-]*$/.test(value) && value.length >= 6);
  const nothing = zeros.length > 0 ? zeros : values.filter((value) => NOTHING.includes(value));
  const text = nothing[0];
  if (text === undefined || nothing.some((value) => value !== text)) return undefined;
  const rest = values.filter((value) => value !== text);
  if (rest.length === 0) {
    return {
      options: { emptyAs: text },
      choice: `a text, ${quoted(text)} being no value`,
      because: `it holds ${quoted(text)} and nothing else in the whole sample`,
      confidence: "guess",
      otherwise: "type: date or decimal, once a value shows it",
    };
  }
  const guess = guessColumn(rest, signs);
  if (guess.options.type === undefined) return undefined;
  if (zeros.length > 0 && guess.options.type !== "date") return undefined;
  return {
    ...guess,
    options: { ...guess.options, emptyAs: text },
    choice: `${guess.choice}, ${quoted(text)} being no value`,
    because: `${guess.because}, and ${quoted(text)} is not one`,
  };
}

function asDate(values: readonly string[], agree: Agree): ColumnGuess | undefined {
  const patterns = datePatterns(values);
  const [first, ...others] = patterns;
  if (first === undefined) return undefined;
  // d/M reads what dd/MM reads: another pattern counts when it gives another date.
  const different = others.filter(({ compiled }) =>
    values.some((value) => readDate(value, compiled) !== readDate(value, first.compiled)),
  );
  const digitsOnly = values.every((value) => DIGITS.test(value));
  // The month first is written with slashes or dashes, and hardly ever with points.
  const unusual = different.every(({ text }) => text.startsWith("MM.dd"));
  return {
    options: {
      type: "date",
      datePattern: first.text,
      ...(first.twoDigits ? { twoDigitYearsFrom: TWO_DIGITS_FROM } : {}),
    },
    choice: `a date written ${first.text}${first.twoDigits ? `, its years from ${TWO_DIGITS_FROM}` : ""}`,
    because: `${agree("a date", "dates")}, such as ${quoted(values[0] as string)}`,
    confidence:
      !unusual || first.twoDigits
        ? "guess"
        : digitsOnly || different.length > 0
          ? "likely"
          : "sure",
    ...otherDates(different, first.twoDigits, digitsOnly),
  };
}

/** What a column of dates may be instead. */
function otherDates(
  different: readonly Candidate[],
  twoDigits: boolean,
  digitsOnly: boolean,
): { otherwise?: string } {
  const others = [
    ...(different.length > 0
      ? [
          `${[...new Set(different.map(({ text }) => text))].slice(0, 3).join(" or ")}, which the sample fits too`,
        ]
      : []),
    ...(twoDigits ? ["another twoDigitYearsFrom"] : []),
    ...(digitsOnly ? ["a number or a code made of digits"] : []),
  ];
  return others.length === 0 ? {} : { otherwise: others.join("; ") };
}

function asNumber(
  values: readonly string[],
  signs: NumberSigns,
  agree: Agree,
): ColumnGuess | undefined {
  if (values.every((value) => DIGITS.test(value))) return wholeNumbers(values, agree);
  if (!values.every((value) => SIGNED.test(value))) return undefined;
  const trailing = values.some((value) => /[+-]$/.test(value));
  if (trailing && values.some((value) => /^[+-]/.test(value))) return undefined;
  const own = numberSigns(values);
  const mark = own.decimalMark ?? signs.decimalMark;
  const ownThousands = own.thousandsSeparator ?? own.grouping;
  const thousands =
    ownThousands ?? (signs.thousandsSeparator === mark ? undefined : signs.thousandsSeparator);
  const marks = new Set(values.flatMap((value) => marksOf(value).marks));
  const shownMark = quoted(values.find((value) => !DIGITS.test(value)) as string);
  if (own.decimalMark !== undefined && own.decimalMark === signs.thousandsSeparator) {
    // No option says "none here": a column cannot leave out the separator of its format.
    return {
      options: {},
      choice: "a text",
      because: `${shownMark} has its decimals after the character that is between thousands elsewhere in the file`,
      confidence: "guess",
      otherwise: "type: decimal, once the export writes all its numbers one way",
    };
  }
  const options = {
    type: "decimal" as const,
    ...(trailing ? { sign: "trailing" as const } : {}),
    // What the format does not already say of all its columns.
    ...(own.decimalMark === undefined || own.decimalMark === (signs.decimalMark ?? ".")
      ? {}
      : { decimalMark: own.decimalMark }),
    ...(ownThousands === undefined || ownThousands === signs.thousandsSeparator
      ? {}
      : { thousandsSeparator: ownThousands }),
  };
  const sign = trailing ? ("trailing" as const) : ("leading" as const);
  /** Whether every value is a number in a style: 01.23.45.67 has marks, and is none. */
  const allIn = (style: NumberStyle) =>
    values.every((value) => readDecimal(value, { ...style, sign }) !== undefined);
  const known = [...marks].every((used) => used === mark || used === thousands);
  if (marks.size === 0) {
    return {
      options,
      choice: "a decimal number",
      because: `${agree("a number", "numbers")}, with a sign (${quoted(values.find((v) => !DIGITS.test(v)) as string)})`,
      confidence: "likely",
      otherwise: "type: integer, if it never has decimals",
    };
  }
  const [only] = marks;
  const shows = own.decimalMark !== undefined || ownThousands !== undefined;
  const unsure = signs.otherMark !== undefined || signs.doubtful === true;
  if (unsure && !shows && (only === "." || only === ",")) {
    return eitherWay(values, signs, only, options, allIn);
  }
  const other = values.find((value) => /^[+-]?0[0-9]/.test(value) || value.startsWith("+"));
  const perhapsText = textInstead(values, own, other);
  if (known) {
    const decimalMark = mark ?? (thousands === "." ? "," : ".");
    const style = thousands === undefined ? {} : { thousandsSeparator: thousands };
    if (!allIn({ decimalMark, ...style })) return undefined;
    return {
      options,
      choice: "a decimal number",
      because: `${agree("a number", "numbers")}, such as ${quoted(values.find((v) => !DIGITS.test(v)) as string)}`,
      confidence: perhapsText !== undefined || !shows ? "likely" : "sure",
      ...(perhapsText === undefined ? {} : { otherwise: perhapsText }),
    };
  }
  if (marks.size !== 1 || (only !== "." && only !== ",")) return undefined;
  if (!allIn({ decimalMark: only })) return undefined;
  // 1,500 and nothing in the file that says whether it is one and a half or fifteen hundred.
  return {
    options: { ...options, ...(only === (signs.decimalMark ?? ".") ? {} : { decimalMark: only }) },
    choice: `a decimal number, ${quoted(only)} being its decimal mark`,
    because: `every value has ${quoted(only)} before exactly three digits (${quoted(values.find((v) => v.includes(only)) as string)}), and no other value of the file says what it is`,
    confidence: "guess",
    otherwise: `thousandsSeparator: ${quoted(only)}, if ${quoted(values.find((v) => v.includes(only)) as string)} is a whole number`,
  };
}

/** Why a column of numbers may be one of texts, for its author to say. */
function textInstead(
  values: readonly string[],
  own: NumberSigns,
  changed: string | undefined,
): string | undefined {
  if (changed !== undefined) {
    return `a text, to keep ${quoted(changed)} as it is: a number loses the zeros and the plus sign in front`;
  }
  if (own.decimalMark === undefined && own.grouping !== undefined) {
    return "a text, if it is a code such as a registration number: a number loses what is between its groups";
  }
  if (values.every((value) => VERSION.test(value))) {
    return "a text, if it is a version or a code, and not an amount";
  }
  return undefined;
}

/** 1.500 in a file that has two decimal marks: one and a half, or fifteen hundred. */
function eitherWay(
  values: readonly string[],
  signs: NumberSigns,
  only: "." | ",",
  options: ColumnGuess["options"],
  allIn: (style: NumberStyle) => boolean,
): ColumnGuess | undefined {
  const value = quoted(values.find((each) => each.includes(only)) as string);
  const shown = quoted(signs.shownBy ?? "");
  const why =
    signs.otherMark === undefined
      ? `only values that may be versions show the decimal mark of the file (${shown})`
      : `the file has two decimal marks (${shown} and ${quoted(signs.otherMark)})`;
  const because = `${value} has ${quoted(only)} before exactly three digits, and ${why}`;
  const mark = signs.decimalMark ?? ".";
  if (only === mark) {
    if (!allIn({ decimalMark: only })) return undefined;
    return {
      options,
      choice: `a decimal number, ${quoted(only)} being its decimal mark`,
      because,
      confidence: "guess",
      otherwise: `thousandsSeparator: ${quoted(only)}, with the other decimalMark, if ${value} is a whole number`,
    };
  }
  if (!allIn({ decimalMark: mark, thousandsSeparator: only })) return undefined;
  return {
    options: {
      ...options,
      ...(only === signs.thousandsSeparator ? {} : { thousandsSeparator: only }),
    },
    choice: `a number, ${quoted(only)} being between its thousands`,
    because,
    confidence: "guess",
    otherwise: `decimalMark: ${quoted(only)}, and no thousandsSeparator, if ${value} has three decimals`,
  };
}

/** Digits alone: a counter, a code or a quantity that happens to be whole. */
function wholeNumbers(values: readonly string[], agree: Agree): ColumnGuess {
  const shown = quoted(values[0] as string);
  const zeros = values.find((value) => value.length > 1 && value.startsWith("0"));
  if (zeros !== undefined) {
    return {
      options: {},
      choice: "a text",
      because: `${quoted(zeros)} starts with a zero, which a number would lose`,
      confidence: "likely",
      otherwise: "type: integer or decimal, if the zeros are padding",
    };
  }
  if (values.every((value) => value.length >= 8)) {
    return {
      options: {},
      choice: "a text",
      because: `${agree("a long code", "long codes")}, such as an item number (${shown})`,
      confidence: "likely",
    };
  }
  const numbers = values.map(Number);
  const counts = numbers.every(
    (n, i) => n === 1 || (i > 0 && n === (numbers[i - 1] as number) + 1),
  );
  if (counts && values.length > 1 && numbers.includes(2)) {
    return {
      options: { type: "integer" },
      choice: "a whole number",
      because: "it counts 1, 2, 3 and so on",
      confidence: "likely",
    };
  }
  return {
    options: {},
    choice: "a text",
    because: `${agree("digits", "digits")} (${shown}), and the sample does not say whether they are a code or a number`,
    confidence: "guess",
    otherwise: "type: decimal for a quantity or an amount, integer for a whole number",
  };
}
