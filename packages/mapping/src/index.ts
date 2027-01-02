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
  type Surroundings,
} from "./evaluate.ts";
export type { MappingErrorReason } from "./explain.ts";
export { UNAVAILABLE_FUNCTIONS } from "./expression.ts";
export { DEFAULT_LIMITS, type Limits } from "./limits.ts";
