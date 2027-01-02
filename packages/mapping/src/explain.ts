import type { LibraryError } from "./library.ts";
import { argumentsAt, sidesAt } from "./source.ts";
import { isFunction } from "./weigh.ts";

/*
 * What went wrong in an expression, for whoever wrote it: what was read, what it gave, and what to
 * change. JSONata says which rule of its own was broken ("Argument 1 of function "substring" does
 * not match function signature"), and quotes the value whole; a value is a partner's data, and a
 * message travels to the message store and the console (ADR 14): at most 32 characters of it.
 */

/** Why an expression failed: stable names, explained in docs/validation-errors.md. */
export const MAPPING_ERROR_REASONS = [
  "SYNTAX",
  "UNKNOWN_FUNCTION",
  "WRONG_ARGUMENT",
  "NOT_A_NUMBER",
  "NOT_COMPARABLE",
  "NOT_A_DATE",
  "WRONG_PICTURE",
  "NOT_ONE_RESULT",
  "WRONG_KEY",
  "NOT_DATA",
  "RAISED",
  "OTHER",
] as const;
export type MappingErrorReason = (typeof MAPPING_ERROR_REASONS)[number];

/** An error as JSONata throws it: an object with a code, and what its message is made of. */
export interface JsonataError {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly position?: unknown;
  readonly token?: unknown;
  readonly value?: unknown;
  readonly value2?: unknown;
  readonly index?: unknown;
  readonly type?: unknown;
  /** The picture of a date, which the runner's own `$toMillis` adds. */
  readonly picture?: unknown;
}

/** What is said of an error, and the parts of it that a program can use. */
export interface Explanation {
  readonly reason: MappingErrorReason;
  readonly message: string;
  /** The part of the expression that gave the value, as written, or null when it is not known. */
  readonly reads: string | null;
  /** The value it gave, at most 32 characters of it, or null. */
  readonly found: string | null;
}

/** Characters of a partner's value that a message quotes (ADR 14). */
const MOST_FOUND = 32;
/** Characters of the expression that a message quotes. */
const MOST_READS = 80;
/** Characters of a text that the mapping itself gives to `$error()`. */
const MOST_RAISED = 300;

const cut = (text: string, most: number): string =>
  text.length > most ? `${text.slice(0, most)}...` : text;

/** A value in a few words: a text or a number as it is, the size of a list, the names of an object. */
export function excerpt(value: unknown): string {
  if (value === undefined) return "nothing";
  if (isFunction(value)) return "a function";
  // One character for one, so that the limit holds whatever the text is.
  if (typeof value === "string") return `"${cut(value.replace(/\p{Cc}/gu, "?"), MOST_FOUND)}"`;
  if (Array.isArray(value)) return `a list of ${value.length} item${value.length === 1 ? "" : "s"}`;
  if (typeof value === "object" && value !== null) {
    const names: string[] = [];
    for (const name in value) {
      if (names.length === 4) break;
      names.push(name);
    }
    const shown = names.slice(0, 3).join(", ");
    return names.length === 0
      ? "an empty object"
      : `an object (${cut(shown, MOST_FOUND)}${names.length > 3 ? ", ..." : ""})`;
  }
  return String(value);
}

const KINDS: Readonly<Record<string, string>> = {
  s: "a text",
  n: "a number",
  b: "true or false",
  l: "null",
  o: "an object",
  a: "a list",
  f: "a function or a regular expression",
};
const MANY: Readonly<Record<string, string>> = {
  s: "texts",
  n: "numbers",
  o: "objects",
  a: "lists",
};

/** What a function takes at a place, from its signature, such as `<s-ns?:s>`. */
export function kindAt(signature: string, index: number): string | undefined {
  const parameters: string[] = [];
  let i = 1;
  while (i < signature.length && signature[i] !== ":" && signature[i] !== ">") {
    const c = signature[i] as string;
    if (c === "(") {
      const end = signature.indexOf(")", i);
      const kinds = [...signature.slice(i + 1, end)].map((kind) => KINDS[kind] ?? "a value");
      parameters.push(kinds.join(" or "));
      i = end + 1;
    } else if (c === "<") {
      // The kind of the items of a list; a function says nothing useful of its own parameters.
      const kind = signature[i + 1] as string;
      if (parameters.at(-1) === KINDS["a"] && MANY[kind]) {
        parameters[parameters.length - 1] = `a list of ${MANY[kind]}`;
      }
      let depth = 1;
      for (i += 1; depth > 0 && i < signature.length; i++) {
        depth += signature[i] === "<" ? 1 : signature[i] === ">" ? -1 : 0;
      }
    } else {
      if (!"-?+".includes(c)) parameters.push(KINDS[c] ?? "a value");
      i += 1;
    }
  }
  return parameters[index - 1];
}

/** Whether a value is of a kind, as {@link kindAt} says it. */
function isOfKind(value: unknown, kind: string): boolean {
  const type = Array.isArray(value) ? "a" : value === null ? "l" : typeof value;
  const own = isFunction(value) ? KINDS["f"] : KINDS[type.charAt(0)];
  return own !== undefined && kind.split(" or ").includes(own);
}

/** A function whose first argument is the current item when it is left out, such as `<s-nn?:s>`. */
const TAKES_THE_ITEM = /^<(?:\w|\(\w+\))(?:<[^>]*>)?-/;

/** How far two names are, in letters added, removed, changed or swapped: for "did you mean". */
function distance(a: string, b: string): number {
  let before: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
      next.push(
        Math.min(
          (row[j] as number) + 1,
          (next[j - 1] as number) + 1,
          (row[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
          swapped ? (before[j - 2] as number) + 1 : Number.POSITIVE_INFINITY,
        ),
      );
    }
    before = row;
    row = next;
  }
  return row[b.length] as number;
}

/** The name among `known` that is closest to one that does not exist, when one is close. */
export function closest(name: string, known: Iterable<string>): string | undefined {
  let best: string | undefined;
  let least = Math.max(1, Math.floor(name.length / 3)) + 1;
  for (const candidate of known) {
    const far = distance(name.toLowerCase(), candidate.toLowerCase());
    if (far < least) {
      best = candidate;
      least = far;
    }
  }
  return best;
}

/** Why a text is not a number, and what to write instead. */
function numberHint(value: unknown, reads: string): string {
  if (Array.isArray(value)) {
    return `Pick one of them, such as ${reads}[0], or convert each, as in ${reads}.$number($).`;
  }
  if (typeof value !== "string") return "Give it a number.";
  if (value.trim() === "") {
    return `Leave the field out when there is no value: ${reads} != "" ? $number(${reads}).`;
  }
  // Each advice gives a number when it is followed. `\s` has the no-break spaces of a spreadsheet.
  const text = value.trim();
  if (/^-?\d+,\d+$/.test(value)) {
    return `Turn the decimal comma into a point: $number($replace(${reads}, ",", ".")).`;
  }
  const thousands = "Take out what separates the thousands";
  if (/^-?\d[\d\s.']*,\d+$/.test(text)) {
    return `${thousands}, then turn the decimal comma into a point: $number($replace($replace(${reads}, /[\\s.']/, ""), ",", ".")).`;
  }
  if (/^-?\d[\d\s,']*(\.\d+)?$/.test(text)) {
    return `${thousands}: $number($replace(${reads}, /[\\s,']/, "")).`;
  }
  if (/^-?\d[\d\s.']*$/.test(text)) {
    return `${thousands}: $number($replace(${reads}, /[\\s.']/, "")).`;
  }
  return "Read another element, or guard the field for the messages that have no number there.";
}

/** What to write instead of an argument of another kind than a function takes. */
function argumentHint(
  code: string,
  kind: string,
  value: unknown,
  reads: string,
  call: { readonly name: string; readonly others: readonly string[] | undefined },
): string {
  if (code === "T0412") {
    return kind === "a list of numbers"
      ? ` The values of a message are texts: convert each, ${reads}.$number($).`
      : " One of its items is of another kind.";
  }
  if (Array.isArray(value)) {
    const each =
      call.others === undefined
        ? ""
        : `, or go through them, ${reads}.$${call.name}(${["$", ...call.others].join(", ")})`;
    return ` Pick one of them, such as ${reads}[0]${each}.`;
  }
  if (typeof value === "number" && kind.startsWith("a text")) {
    return ` Turn it into a text: $string(${reads}).`;
  }
  if (typeof value === "string" && kind === "a number") {
    return ` Turn it into a number: $number(${reads}).`;
  }
  return typeof value === "object" && value !== null ? " Read one of its elements." : "";
}

/** What the explanation is made from. */
export interface Failure {
  readonly error: JsonataError;
  /** The expression, as written. */
  readonly source: string;
  /** Where it failed, in characters, or null. */
  readonly position: number | null;
  /** The signature of a function of JSONata, by name. */
  readonly signatureOf: (name: string) => string | undefined;
  readonly functions: Iterable<string>;
}

const quoted = (text: string): string => cut(text.replace(/\s+/g, " "), MOST_READS);

function syntax(failure: Failure, code: string): string {
  const { error, source, position } = failure;
  // The position is the end of the token at fault, or of the text when nothing is left of it.
  const length = typeof error.token === "string" && code !== "S0207" ? error.token.length : 0;
  const end = position === null ? 0 : position - length;
  const before = source.slice(Math.max(0, end - 24), end).trim();
  const after = before === "" ? "" : `, after ${JSON.stringify(quoted(before))}`;
  const token = typeof error.token === "string" ? JSON.stringify(quoted(error.token)) : "it";
  switch (code) {
    case "S0101":
      return "A text is never closed: add the quote it starts with at its end.";
    case "S0105":
      return "A name in backticks is never closed: add a backtick at its end.";
    case "S0106":
      return "A comment is never closed: add */ at its end.";
    case "S0203":
      return `The expression ends where ${JSON.stringify(error.value)} is expected: a bracket is not closed.`;
    case "S0207":
      return `The expression ends where a value is expected${after}.`;
    case "S0201":
    case "S0204":
    case "S0205":
      return `${token} cannot stand there${after}: a value or an operator is missing before it.`;
    case "S0202":
      return `${JSON.stringify(error.value)} is expected where the expression has ${token}${after}.`;
    case "S0211":
      return `${token} needs a value on its left${after}.`;
    case "S0302":
      return "A regular expression is never closed: add / at its end.";
    default:
      return cut(String(error.message ?? "The expression is not valid JSONata."), MOST_RAISED);
  }
}

/** A text or a number written in the expression: it is what it is, it reads nothing. */
const LITERAL = /^(?:"[^"]*"|'[^']*'|-?\d+(?:\.\d+)?)$/;

/** Explains an error of JSONata. */
export function explain(failure: Failure): Explanation {
  const { error, source, position } = failure;
  const code = typeof error.code === "string" ? error.code : "";
  const index = typeof error.index === "number" ? error.index : 1;
  const token = typeof error.token === "string" ? error.token : "";
  const name = `$${token}()`;
  const say = (
    reason: MappingErrorReason,
    message: string,
    reads: string | null = null,
    found: string | null = null,
  ): Explanation => ({ reason, message, reads, found });

  if (code.startsWith("S")) return say("SYNTAX", syntax(failure, code));

  const given = position === null ? [] : argumentsAt(source, position);
  // `list ~> $join(",")`: what is on the left is the first argument.
  const applied = position !== null && /~>\s*\$\w+\s*\($/.test(source.slice(0, position));
  const leftOf = (): string | undefined =>
    sidesAt(source, source.lastIndexOf("~>", position ?? 0) + 2)?.left;
  const argument = (at: number): string | null => {
    const text = applied ? (at === 1 ? leftOf() : given[at - 2]) : given[at - 1];
    return text === undefined || text === "" ? null : quoted(text);
  };
  const side = (which: "left" | "right"): string | null => {
    const text = position === null ? undefined : sidesAt(source, position)?.[which];
    return text === undefined || text === "" ? null : quoted(text);
  };
  const found = excerpt(error.value);
  // A function given to another one, as in $map(list, $number): what failed is an item of the list.
  const through =
    token !== "" &&
    position !== null &&
    /^\w+$/.test(token) &&
    !source
      .slice(0, position - 1)
      .trimEnd()
      .endsWith(token);
  const gives = (reads: string | null): string =>
    reads === null || LITERAL.test(reads)
      ? `it is ${found}`
      : `${through ? "an item of " : ""}${reads} gives ${found}`;

  if (code === "LIBREDI") {
    // A function of Libredi says what it could not do: only the place is missing.
    const { reason, says, hint, value, index: at } = error as unknown as LibraryError;
    const reads = argument(at);
    const what = value === undefined ? "" : `: ${gives(reads)}`;
    const shown = value === undefined ? null : found;
    return say(reason, `${name} ${says}${what}. ${hint}`, reads, shown);
  }

  switch (code) {
    case "D3030": {
      const reads = argument(1);
      const hint = numberHint(error.value, reads ?? "the value");
      return say(
        "NOT_A_NUMBER",
        `$number() cannot read a number: ${gives(reads)}. ${hint}`,
        reads,
        found,
      );
    }
    case "T2001":
    case "T2002":
    case "T2003":
    case "T2004":
    case "D1002": {
      const left = code === "T2001" || code === "T2003";
      const range = code === "T2003" || code === "T2004";
      const reads = code === "D1002" ? null : side(left ? "left" : "right");
      const operator = range ? ".." : code === "D1002" ? "-" : token;
      const where = code === "D1002" ? "" : ` on its ${left ? "left" : "right"}`;
      const isNumber = typeof error.value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(error.value);
      const hint = isNumber
        ? `It is a text, as every value of a message: convert it, $number(${reads ?? "the value"}).`
        : numberHint(error.value, reads ?? "the value");
      const kind = range ? "a whole number" : "a number";
      return say(
        "NOT_A_NUMBER",
        `"${operator}" needs ${kind}${where}: ${gives(reads)}. ${hint}`,
        reads,
        found,
      );
    }
    case "T0410":
    case "T0411":
    case "T0412": {
      const reads = argument(index);
      const signature = failure.signatureOf(token);
      const kind = (signature && kindAt(signature, index)) ?? "another kind of value";
      const place = applied ? " (the left of ~> is the first)" : "";
      const wanted = `${name} needs ${kind} as its argument ${index}${place}`;
      // The first argument is of another kind: JSONata took it for the second, and so on, and blames
      // one that is right, or the current item.
      const blameFirst = (): Explanation => {
        const first = kindAt(signature ?? "", 1);
        const from = argument(1);
        const into = first === "a number" ? "number" : first === "a text" ? "string" : undefined;
        const turn =
          from === null || into === undefined ? "" : ` Turn it into ${first}: $${into}(${from}).`;
        const message = `${name} needs ${first} as its argument 1${place}, and ${from ?? "it"} is of another kind.${turn}`;
        return say("WRONG_ARGUMENT", message, from);
      };
      if (code === "T0411") {
        // JSONata then tried the current item in the place of the first argument, and lost which
        // one is wrong.
        if (given.length === 0) {
          const message = `${wanted}, and there is none: the current item, ${found}, is not one.`;
          return say("WRONG_ARGUMENT", message);
        }
        if (given.length === 1 && !applied) {
          return say("WRONG_ARGUMENT", `${wanted}, and ${reads} is of another kind.`, reads);
        }
        // What was given is of the kinds that follow: not of the first, unless they are the same.
        const [first, second] = [1, 2].map((at) => kindAt(signature ?? "", at) ?? "");
        if (!second?.split(" or ").includes(first ?? "")) return blameFirst();
        const kinds = [1, 2, 3, 4].map((at) => signature && kindAt(signature, at)).filter(Boolean);
        const message = `One of the arguments of ${name} is of another kind than it takes: ${kinds.join(", ")}${place}.`;
        return say("WRONG_ARGUMENT", message);
      }
      if (index > 1 && isOfKind(error.value, kind) && TAKES_THE_ITEM.test(signature ?? "")) {
        return blameFirst();
      }
      if (error.value === undefined) {
        const extra = signature !== undefined && kindAt(signature, index) === undefined;
        return say(
          "WRONG_ARGUMENT",
          extra ? `${name} has too many arguments.` : `${wanted}, and there is none.`,
        );
      }
      if (signature !== undefined && kindAt(signature, index) === undefined) {
        return say(
          "WRONG_ARGUMENT",
          `${name} takes ${index - 1} argument${index === 2 ? "" : "s"} at most.`,
          reads,
          found,
        );
      }
      const hint =
        reads === null
          ? ""
          : argumentHint(code, kind, error.value, reads, {
              name: token,
              // The call on each item, with its other arguments as they are.
              others: index === 1 && !applied ? given.slice(1) : undefined,
            });
      return say("WRONG_ARGUMENT", `${wanted}: ${gives(reads)}.${hint}`, reads, found);
    }
    case "T1005":
      return say(
        "UNKNOWN_FUNCTION",
        `${token}() is a function without its dollar: write $${token}().`,
      );
    case "T1006":
    case "T1007":
    case "T1008": {
      const before = position === null ? "" : source.slice(0, position - 1).trimEnd();
      if (token === "" || !before.endsWith(`$${token}`)) {
        const what = /[\w.$]+$/.exec(before)?.[0] ?? "What stands before the parentheses";
        const message = `${quoted(what)} is a value, not a function: it cannot be followed by (...).`;
        return say("UNKNOWN_FUNCTION", message);
      }
      const near = closest(token, failure.functions);
      const hint = near === undefined ? "" : ` Did you mean $${near}()?`;
      return say("UNKNOWN_FUNCTION", `There is no function ${name}.${hint}`);
    }
    case "T2009":
    case "T2010": {
      const [left, right] = [side("left"), side("right")];
      const both =
        code === "T2009" ? `${gives(left)}, and ${excerpt(error.value2)} is on the right` : found;
      const text = typeof error.value === "string" ? left : right;
      const hint =
        code === "T2009"
          ? ` Convert the text: $number(${text ?? "the text"}).`
          : " Read one value on each side.";
      return say(
        "NOT_COMPARABLE",
        `"${token}" compares two numbers or two texts: ${both}.${hint}`,
        left,
        found,
      );
    }
    case "T2007":
    case "T2008":
      return say(
        "NOT_COMPARABLE",
        `^(...) orders by numbers or by texts, the same for every item, and one gives ${found}. Convert it, with $number() or $string().`,
        null,
        found,
      );
    case "D3110": {
      const reads = argument(1);
      const picture =
        typeof error.picture === "string" ? JSON.stringify(quoted(error.picture)) : null;
      const message =
        picture === null
          ? `$toMillis() cannot read a date: ${gives(reads)}. Without a picture it reads 2030-10-15 or 2030-10-15T08:30:00Z: read 20301015 with $fromEdiDate(date, "102"), or give its picture, "[Y0001][M01][D01]".`
          : `$toMillis() cannot read a date that exists: ${gives(reads)}, with the picture ${picture}. Check the date, then the order of the day and the month in the picture.`;
      return say("NOT_A_DATE", message, reads, found);
    }
    case "D3138":
    case "D3139":
      return say(
        "NOT_ONE_RESULT",
        `$single() needs exactly one result, and ${argument(1) ?? "the list"} gives ${code === "D3139" ? "none" : "several"}. Narrow the condition, or take the first with [0].`,
        argument(1),
      );
    case "D3010":
      return say(
        "WRONG_ARGUMENT",
        "$replace() cannot look for an empty text: give it the text to replace.",
      );
    case "T1003":
      return say(
        "WRONG_KEY",
        `The name of a property must be a text, and it is ${found}. Put a name in quotes, as in {"name": value}.`,
        null,
        found,
      );
    case "D1009":
      return say(
        "WRONG_KEY",
        `Two properties of the object have the same name, ${found}. Give each its own, or group the items before.`,
        null,
        found,
      );
    case "D3137":
    case "D3141": {
      const raised = cut(String(error.message ?? ""), MOST_RAISED);
      return say("RAISED", raised);
    }
  }
  // Another error of JSONata: its own words, with little of the values they quote.
  let text = String(error.message ?? "");
  for (const value of [error.value, error.value2]) {
    const whole = value === undefined ? undefined : JSON.stringify(value);
    if (whole !== undefined) text = text.split(whole).join(excerpt(value));
  }
  text = cut(text.replace(/\s+/g, " "), MOST_RAISED);
  return /^D3(0[89]|13|14)/.test(code) && code !== "D3140"
    ? say("WRONG_PICTURE", `The picture given to ${name} is wrong. ${text}`)
    : say("OTHER", text, null, error.value === undefined ? null : found);
}
