/** The limits of one document. Every one applies inside a worker and in the browser alike. */
export interface Limits {
  /** Most time for one document, in milliseconds. */
  readonly timeoutMs: number;
  /** Deepest nesting of JSONata evaluations, which recursion makes grow. */
  readonly maxDepth: number;
  /**
   * Most evaluations under way at once, in an expression that cannot recurse: JSONata starts the
   * groups of `rows{key: value}` together, each in a few evaluations.
   */
  readonly maxAtOnce: number;
  /** Longest sequence an expression may build, the range operator `[1..n]` included. */
  readonly maxSequence: number;
  /** Most characters `$pad()` may add: it builds its padding in one allocation. */
  readonly maxPadLength: number;
  /** Longest picture of a date or of a number, such as `[Y0001][M01][D01]`. */
  readonly maxPictureLength: number;
  /** Longest string an expression, or a step of it, may give. */
  readonly maxStringLength: number;
  /**
   * Largest list or object an expression may build, in characters of JSON: a part shared in
   * memory counts each time it appears. Twice what the translator reads as an input (8 MiB), so
   * that a list of a whole document can be sorted, filtered or added to another. JSONata compares a value, writes it as text or looks for a
   * name in it in one step, which no other limit can interrupt: this one bounds that step.
   */
  readonly maxValueSize: number;
  /** Most lists and objects one inside the other, in a value an expression builds and in `fields`. */
  readonly maxNesting: number;
  /**
   * Largest output, in characters of JSON, counted before the output is serialized: a part
   * shared in memory counts each time it appears, as it would be written.
   */
  readonly maxOutputSize: number;
  /** Most fields of a mapping, at every depth. */
  readonly maxFields: number;
  /** Longest expression, in characters: what contracts/mapping/mapping.schema.json allows. */
  readonly maxExpressionLength: number;
  /** Most characters of all the expressions of a mapping together. */
  readonly maxMappingLength: number;
}

export const DEFAULT_LIMITS: Limits = {
  timeoutMs: 1000,
  maxDepth: 500,
  maxAtOnce: 100_000,
  maxSequence: 1_000_000,
  maxPadLength: 100_000,
  maxPictureLength: 1_000,
  maxStringLength: 1_000_000,
  maxValueSize: 20_000_000,
  maxNesting: 100,
  maxOutputSize: 10_000_000,
  maxFields: 2_000,
  maxExpressionLength: 1_000,
  maxMappingLength: 500_000,
};
