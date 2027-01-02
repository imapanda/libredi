/*
 * Where the parts of an expression are in its text: JSONata gives a position, the end of a token, and
 * an author wants to read what they wrote there. This reads the text, not the syntax tree, which
 * has no text. It never fails: on a text it misreads, it gives a longer or a shorter part.
 */

interface Token {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

const OPERATORS = [":=", "!=", ">=", "<=", "**", "..", "~>", "??", "?:"];
const SINGLE = ".[]{}(),@#;:?+-*/%|=<>^&!~";
const OPENS = "([{";
const CLOSES = ")]}";

/** The end of a quoted text that starts at `start`, its closing quote included. */
function endOfQuoted(source: string, start: number, quote: string): number {
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === "\\" && quote !== "`") i++;
    else if (source[i] === quote) return i + 1;
  }
  return source.length;
}

/** The tokens of an expression, comments left out, a template text as one token. */
export function tokensOf(source: string): Token[] {
  const tokens: Token[] = [];
  const add = (start: number, end: number): number => {
    tokens.push({ text: source.slice(start, end), start, end });
    return end;
  };
  let i = 0;
  while (i < source.length) {
    const c = source[i] as string;
    const before = tokens.at(-1)?.text;
    if (/\s/.test(c)) i++;
    else if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
    } else if (c === '"' || c === "'" || c === "`") i = add(i, endOfQuoted(source, i, c));
    else if (c === "«") i = add(i, endOfQuoted(source, i, "»"));
    // A slash after an operator, an opening bracket or nothing starts a regular expression.
    else if (c === "/" && (before === undefined || /^[^\w\s)\]}"'`»$]+$/.test(before))) {
      let end = endOfQuoted(source, i, "/");
      while (/[a-z]/i.test(source[end] ?? "")) end++;
      i = add(i, end);
    } else if (OPERATORS.includes(source.slice(i, i + 2))) i = add(i, i + 2);
    else if (SINGLE.includes(c)) i = add(i, i + 1);
    else {
      let end = i + 1;
      while (end < source.length && !/[\s"'`«]/.test(source[end] as string)) {
        if (SINGLE.includes(source[end] as string)) {
          // The point of a number is a part of it.
          const number = /^\d+$/.test(source.slice(i, end)) && /\d/.test(source[end + 1] ?? "");
          if (source[end] !== "." || !number) break;
        }
        end++;
      }
      i = add(i, end);
    }
  }
  return tokens;
}

/** The text between two tokens, as written. */
const between = (source: string, tokens: readonly Token[], from: number, to: number): string =>
  from > to ? "" : source.slice(tokens[from]?.start, tokens[to]?.end);

/** The arguments of a call, as written, from the position JSONata gives it: that after its `(`. */
export function argumentsAt(source: string, position: number): string[] {
  const tokens = tokensOf(source);
  const open = tokens.findIndex((token) => token.end === position && token.text === "(");
  if (open === -1) return [];
  const found: string[] = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open + 1; i < tokens.length; i++) {
    const { text } = tokens[i] as Token;
    if (OPENS.includes(text)) depth++;
    else if (CLOSES.includes(text) && depth > 0) depth--;
    else if (CLOSES.includes(text) || (text === "," && depth === 0)) {
      if (i > from || text === ",") found.push(between(source, tokens, from, i - 1));
      from = i + 1;
      if (text !== ",") break;
    }
  }
  return found;
}

/** What ends an operand of any operator, outside brackets. */
const ENDS = new Set([",", ";", ":", ":=", "?", "??", "?:", "and", "or", "|"]);
/** The operators by the strength of their hold on what is next to them, the strongest first. */
const STRENGTH: readonly ReadonlySet<string>[] = [
  new Set(["*", "/", "%"]),
  new Set(["+", "-", "&"]),
  new Set(["=", "!=", "<", ">", "<=", ">=", "in", "~>"]),
  new Set([".."]),
];

/** The two sides of an operator, as written, from the position JSONata gives it: its end. */
export function sidesAt(
  source: string,
  position: number,
): { readonly left: string; readonly right: string } | undefined {
  const tokens = tokensOf(source);
  const at = tokens.findIndex((token) => token.end === position);
  const level = STRENGTH.findIndex((operators) => operators.has(tokens[at]?.text ?? ""));
  if (level === -1) return undefined;
  const weaker = STRENGTH.slice(level + 1);
  const ends = (text: string, side: -1 | 1): boolean =>
    ENDS.has(text) ||
    weaker.some((operators) => operators.has(text)) ||
    // An operator of the same strength belongs to the left side: a - b - c is (a - b) - c.
    (side === 1 && (STRENGTH[level] as ReadonlySet<string>).has(text));
  const reach = (side: -1 | 1): number => {
    let depth = 0;
    let i = at + side;
    for (; i >= 0 && i < tokens.length; i += side) {
      const { text } = tokens[i] as Token;
      if ((side === 1 ? OPENS : CLOSES).includes(text)) depth++;
      else if ((side === 1 ? CLOSES : OPENS).includes(text)) {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && ends(text, side) && Math.abs(i - at) > 1) break;
    }
    return i - side;
  };
  return {
    left: between(source, tokens, reach(-1), at - 1),
    right: between(source, tokens, at + 1, reach(1)),
  };
}
