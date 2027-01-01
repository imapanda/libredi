/*
 * What ADR 8 asks of a mapping an assistant drafts: each field that reads the input says how sure
 * its author is and where the specification describes it, and a field of low confidence stays so
 * until a person raises it. Checked here because the api takes mappings from people too, who owe
 * neither; the local server's draft_mapping asks the same (packages/mcp-local/src/drafts.ts).
 */

interface Field {
  readonly expression?: unknown;
  readonly forEach?: unknown;
  readonly fields?: unknown;
  readonly confidence?: unknown;
  readonly specRef?: { readonly source?: unknown; readonly location?: unknown };
}

/** An expression that is a constant: it reads nothing of the input, so it cites nothing. */
const LITERAL = /^\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|-?\d+(?:\.\d+)?|true|false|null)\s*$/;

/** Groups nest a few levels in practice; the api refuses a document its schema does not take. */
const DEPTH = 32;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The fields of a mapping document by path, such as `lines.price`, groups included. */
export function fieldsOf(document: Readonly<Record<string, unknown>>): Map<string, Field> {
  const found = new Map<string, Field>();
  const walk = (fields: unknown, prefix: string, depth: number) => {
    if (!isObject(fields) || depth > DEPTH) return;
    for (const [name, field] of Object.entries(fields)) {
      if (!isObject(field)) continue;
      const path = prefix === "" ? name : `${prefix}.${name}`;
      found.set(path, field);
      walk(field["fields"], path, depth + 1);
    }
  };
  walk(document["fields"], "", 1);
  return found;
}

const written = (value: unknown) => typeof value === "string" && value.trim() !== "";

/** What a field says of the input and of itself: two fields with the same say the same. */
const claimOf = (field: Field) =>
  JSON.stringify([
    field.expression ?? null,
    field.forEach ?? null,
    field.confidence ?? null,
    field.specRef?.source ?? null,
    field.specRef?.location ?? null,
  ]);

/**
 * Why a draft is not one an assistant may keep as a new version: one line per field. `versions`
 * are those of the mapping, newest first. A field left as the newest version has it is not asked
 * anything: a person may have written it. A field of low confidence stays where it is, and low:
 * left out, renamed or raised, it would no longer stop the promotion, and nobody would have
 * looked at it.
 */
export function draftProblems(
  document: Readonly<Record<string, unknown>>,
  versions: readonly Readonly<Record<string, unknown>>[],
): string[] {
  const earlier = versions.map(fieldsOf);
  const problems: string[] = [];
  const draft = fieldsOf(document);
  for (const [path, field] of earlier[0] ?? []) {
    if (field.confidence === "low" && !draft.has(path)) {
      problems.push(
        `${path}: its confidence is low, and the draft leaves it out: keep it, still low, until a person has looked at it`,
      );
    }
  }
  for (const [path, field] of draft) {
    // The last thing said of this field, even if a version in between left it out.
    const last = earlier.find((fields) => fields.has(path))?.get(path);
    const before = earlier[0]?.get(path);
    if (last?.confidence === "low" && field.confidence !== "low") {
      problems.push(
        `${path}: its confidence is low in an earlier version, and only a person raises or removes it`,
      );
      continue;
    }
    const reads =
      field.forEach !== undefined ||
      (typeof field.expression === "string" && !LITERAL.test(field.expression));
    if (!reads || (before !== undefined && claimOf(before) === claimOf(field))) continue;
    if (!written(field.confidence)) {
      problems.push(`${path}: no confidence (high, medium or low)`);
    } else if (!written(field.specRef?.source) || !written(field.specRef?.location)) {
      problems.push(
        `${path}: no specRef with a source and a location, such as {"source": "Retail guide v2", "location": "page 3, BGM"}`,
      );
    }
  }
  return problems;
}

/** A mapping version of a flow's chain, with its document. */
export interface Step {
  readonly mappingId: string;
  readonly version: number;
  /** `draft`: nobody has reviewed it yet. */
  readonly status: string;
  readonly document: Readonly<Record<string, unknown>>;
}

const lowIn = ({ document }: Step) =>
  [...fieldsOf(document)].filter(([, field]) => field.confidence === "low");
const whereLow = (path: string, step: Step) =>
  `${path}: its confidence is low in version ${step.version} of mapping ${step.mappingId}`;

/**
 * The fields of low confidence of the chain a flow runs that the chain wanted would no longer stop
 * the promotion for. A later version of the same mapping is right as it is: an assistant cannot
 * raise a field there (`draftProblems`), so a person did. So is a version a person has promoted.
 * Anything else, such as the same document under another mapping, would lose the doubt without
 * anybody having looked at it.
 */
export function doubtsLost(runs: readonly Step[], wanted: readonly Step[]): string[] {
  const added = wanted.filter((step) => runs.every((now) => now.mappingId !== step.mappingId));
  return runs.flatMap((now) => {
    const next = wanted.find((step) => step.mappingId === now.mappingId);
    if (next !== undefined && next.version >= now.version) return [];
    const instead = next === undefined ? added : [next];
    if (instead.length > 0 && instead.every((step) => step.status !== "draft")) return [];
    const low = new Set(instead.flatMap((step) => lowIn(step).map(([path]) => path)));
    return lowIn(now).flatMap(([path]) =>
      low.has(path)
        ? []
        : [`${whereLow(path, now)}, which the flow runs, and not in what you give`],
    );
  });
}

/**
 * The fields of a new flow's chain that say what a field of low confidence says in a flow of the same
 * partner, but for the doubt: the same expression, from the same place of the specification.
 */
export function doubtsCopied(others: readonly Step[], wanted: readonly Step[]): string[] {
  const reads = (field: Field) => claimOf({ ...field, confidence: undefined });
  const doubts = new Map<string, Step>();
  for (const step of others) {
    for (const [path, field] of lowIn(step)) doubts.set(`${path} ${reads(field)}`, step);
  }
  return wanted.flatMap((step) =>
    step.status !== "draft"
      ? []
      : [...fieldsOf(step.document)].flatMap(([path, field]) => {
          const from = doubts.get(`${path} ${reads(field)}`);
          const raised = from?.mappingId === step.mappingId && step.version >= from.version;
          return from === undefined || raised || field.confidence === "low"
            ? []
            : [`${whereLow(path, from)}, which another flow of this partner runs`];
        }),
  );
}
