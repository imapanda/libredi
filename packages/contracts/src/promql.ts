/*
 * What a PromQL expression reads, as far as the checks of infra/observability need it: the metrics, and
 * the labels and values asked of each. Not a parser: promtool checks the syntax
 * (scripts/check-observability.sh). What it could not read, it refuses, rather than see nothing in it.
 */

/** The words of PromQL between expressions. A name before a parenthesis is a function, or one of them. */
const WORDS = new Set(["and", "or", "unless", "offset", "bool", "atan2", "Inf", "NaN"]);

/** A metric an expression reads, the labels it selects or groups it by, and the values it asks. */
export interface Read {
  readonly metric: string;
  readonly labels: readonly string[];
  readonly matchers: readonly Matcher[];
}

export interface Matcher {
  readonly label: string;
  readonly operator: string;
  readonly value: string;
}

const STRING = /"(?:[^"\\]|\\.)*"/g;
const GROUPING = /\b(by|without|on|ignoring|group_left|group_right)\s*\(([^)]*)\)/g;
const spaces = (part: string) => " ".repeat(part.length);
const names = (list: string) =>
  list
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");

/** The expression with its strings blanked, each at its place: they may hold any character. */
function withoutStrings(expression: string): string {
  const text = expression.replace(STRING, (part) => `"${" ".repeat(part.length - 2)}"`);
  const why = /['`]/.test(text)
    ? 'quote with "'
    : /(?:^|[^\w:\s])\s*\{/.test(text)
      ? "name the metric before its braces"
      : /\)\s*(?:by|without)\s*\(/.test(text)
        ? "group before the parenthesis: sum by (x) (...)"
        : undefined;
  if (why !== undefined) throw new Error(`promql.ts does not read this, ${why}: ${expression}`);
  return text;
}

/** The end of the group that opens at `start`, its closing parenthesis included. */
function closing(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i + 1;
  }
  return text.length;
}

/** The metrics of an expression, each with the labels that its matchers and groupings name. */
export function readsOf(expression: string): Read[] {
  const text = withoutStrings(expression);
  const reads: { metric: string; at: number; labels: Set<string>; matchers: Matcher[] }[] = [];
  // A grouping is no metric, and neither is a range or a matcher.
  const bare = text.replace(/\{[^}]*\}|\[[^\]]*\]/g, spaces).replace(GROUPING, spaces);
  for (const match of bare.matchAll(/(?<![\w.$:])[a-zA-Z_:][\w:]*/g)) {
    const after = match.index + match[0].length;
    if (WORDS.has(match[0]) || /^\s*\(/.test(bare.slice(after))) continue;
    const labels = new Set<string>();
    const matchers: Matcher[] = [];
    const inside = /^\s*\{([^}]*)\}/.exec(text.slice(after));
    for (const found of inside?.[0].matchAll(
      /([a-zA-Z_][a-zA-Z0-9_]*)\s*(=~|!~|!=|=)\s*("[^"]*")/g,
    ) ?? []) {
      const [whole, label = "", operator = "", value = ""] = found;
      labels.add(label);
      // The text has the length of the expression: the value is at the same place.
      const end = after + found.index + whole.length;
      matchers.push({
        label,
        operator,
        value: JSON.parse(expression.slice(end - value.length, end)) as string,
      });
    }
    reads.push({ metric: match[0], at: match.index, labels, matchers });
  }
  // `sum by (l) (...)`: every metric inside must have the label.
  for (const match of text.matchAll(/\bby\s*\(([^)]*)\)\s*\(/g)) {
    const start = match.index + match[0].length - 1;
    const end = closing(text, start);
    for (const read of reads) {
      if (read.at < start || read.at >= end) continue;
      for (const label of names(match[1] as string)) read.labels.add(label);
    }
  }
  return reads.map(({ metric, labels, matchers }) => ({ metric, labels: [...labels], matchers }));
}

/** The labels that join two sides (`on (l)`), or go from one to the other (`group_left (l)`). */
export function joinsOf(expression: string): { word: string; label: string }[] {
  return [...withoutStrings(expression).matchAll(GROUPING)].flatMap(([, word = "", list = ""]) =>
    word === "by" || word === "without" ? [] : names(list).map((label) => ({ word, label })),
  );
}

/**
 * The labels of what an expression gives: those its first aggregation, which is the outermost, groups
 * by, `le` apart, which histogram_quantile takes; undefined without one, when the series keep theirs.
 */
export function resultLabels(expression: string): string[] | undefined {
  const first = /\b(?:sum|max|min|avg|count)\s*(?:by\s*\(([^)]*)\))?\s*\(/.exec(
    withoutStrings(expression),
  );
  if (first === null) return undefined;
  return names(first[1] ?? "").filter((label) => label !== "le");
}
