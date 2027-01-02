export { type Difference, diffJson } from "./diff.ts";
export { MAPPING_ENGINE } from "./engine.ts";
export {
  type LimitName,
  MappingError,
  type MappingErrorCode,
  type MappingErrorData,
} from "./errors.ts";
export {
  type CompiledMapping,
  compileMapping,
  type FieldNode,
  type Mapping,
} from "./evaluate.ts";
export type { MappingErrorReason } from "./explain.ts";
export { UNAVAILABLE_FUNCTIONS } from "./expression.ts";
export { DEFAULT_LIMITS, type Limits } from "./limits.ts";
export {
  type Finding,
  LINT_RULES,
  type LintedMapping,
  type LintRule,
  lintMapping,
} from "./lint.ts";
export type { Schema } from "./shape.ts";
export { type Unread, unreadBy } from "./unread.ts";
