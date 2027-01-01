/*
 * What a PromQL expression reads, as far as the checks of infra/observability need it: the metrics, and
 * the labels asked of each. Not a parser: promtool checks the syntax (scripts/check-observability.sh).
 */

/** The words of PromQL that the expressions of this repository use: any other name is a metric. */
const WORDS = new Set(
  `abs absent and avg bool bottomk by clamp_max clamp_min count count_over_time day_of_week group
  group_left group_right histogram_quantile hour ignoring increase label_replace max max_over_time min
  min_over_time offset on or predict_linear quantile rate resets scalar sort_desc sum time topk unless
  vector without`.split(/\s+/),
);

/** A metric an expression reads, and the labels it selects or groups it by. */
export interface Read {
  readonly metric: string;
  readonly labels: readonly string[];
}

const STRING = /"(?:[^"\\]|\\.)*"/g;
const names = (list: string) =>
  list
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");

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
  // Strings hold no metric, and may hold any character: emptied, in matchers too.
  const text = expression.replace(STRING, '""');
  const reads: { metric: string; at: number; labels: Set<string> }[] = [];
  // A grouping is no metric, and neither is a range or a matcher: blanked, each at its place.
  const bare = text
    .replace(/\{[^}]*\}|\[[^\]]*\]/g, (part) => " ".repeat(part.length))
    .replace(/\b(?:by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)/g, (part) =>
      " ".repeat(part.length),
    );
  for (const match of bare.matchAll(/(?<![\w.$])[a-zA-Z_][a-zA-Z0-9_]*\b/g)) {
    if (WORDS.has(match[0])) continue;
    const labels = new Set<string>();
    const matchers = /^\s*\{([^}]*)\}/.exec(text.slice(match.index + match[0].length));
    for (const label of matchers?.[1]?.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:=~|!~|!=|=)/g) ??
      []) {
      labels.add(label[1] as string);
    }
    reads.push({ metric: match[0], at: match.index, labels });
  }
  // `sum by (l) (...)`, and `sum(...) by (l)`: every metric inside must have the label.
  for (const match of text.matchAll(/\bby\s*\(([^)]*)\)\s*(\()?/g)) {
    let start: number;
    let end: number;
    if (match[2] === "(") {
      start = match.index + match[0].length - 1;
      end = closing(text, start);
    } else {
      end = text.lastIndexOf(")", match.index) + 1;
      start = end;
      for (let depth = 0; start > 0; ) {
        start--;
        if (text[start] === ")") depth++;
        else if (text[start] === "(" && --depth === 0) break;
      }
    }
    for (const read of reads) {
      if (read.at < start || read.at >= end) continue;
      for (const label of names(match[1] as string)) read.labels.add(label);
    }
  }
  return reads.map(({ metric, labels }) => ({ metric, labels: [...labels] }));
}
