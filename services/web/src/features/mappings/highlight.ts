/*
 * Cuts a JSONata expression into tokens for colouring. It never refuses anything: an expression
 * being typed is often not valid yet, and what is not recognized is plain text. Joined back, the
 * tokens are the expression, character for character.
 */

export type TokenKind =
  | "comment"
  | "string"
  | "number"
  | "variable"
  | "function"
  | "keyword"
  | "name"
  | "operator"
  | "text";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
}

const KEYWORDS = new Set(["and", "or", "in", "true", "false", "null", "function"]);
const OPERATORS = "+-*/%&=<>!~?:;,.()[]{}^#@|";

/** The tokens of an expression, in order. */
export function highlight(source: string): Token[] {
  const tokens: Token[] = [];
  const push = (kind: TokenKind, text: string) => {
    const last = tokens[tokens.length - 1];
    if (last && last.kind === kind && (kind === "text" || kind === "operator")) {
      tokens[tokens.length - 1] = { kind, text: last.text + text };
    } else {
      tokens.push({ kind, text });
    }
  };
  let i = 0;
  while (i < source.length) {
    const char = source[i] as string;
    const rest = source.slice(i);
    if (rest.startsWith("/*")) {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? source.length : end + 2;
      push("comment", source.slice(i, stop));
      i = stop;
    } else if (char === '"' || char === "'" || char === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== char)
        j += source[j] === "\\" && char !== "`" ? 2 : 1;
      const stop = Math.min(j + 1, source.length);
      push(char === "`" ? "name" : "string", source.slice(i, stop));
      i = stop;
    } else if (/[0-9]/.test(char)) {
      const match = /^[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(rest) as RegExpExecArray;
      push("number", match[0]);
      i += match[0].length;
    } else if (char === "$") {
      const match = /^\$\$?[A-Za-z0-9_]*/.exec(rest) as RegExpExecArray;
      const after = source.slice(i + match[0].length).trimStart();
      push(after.startsWith("(") && match[0].length > 1 ? "function" : "variable", match[0]);
      i += match[0].length;
    } else if (/[A-Za-z_À-￿]/.test(char)) {
      const match = /^[A-Za-z0-9_À-￿]+/.exec(rest) as RegExpExecArray;
      push(KEYWORDS.has(match[0]) ? "keyword" : "name", match[0]);
      i += match[0].length;
    } else if (OPERATORS.includes(char)) {
      push("operator", char);
      i += 1;
    } else {
      push("text", char);
      i += 1;
    }
  }
  return tokens;
}
