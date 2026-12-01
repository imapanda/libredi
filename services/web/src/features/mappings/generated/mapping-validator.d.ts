// Generated alongside mapping-validator.js. Do not edit.
import type { ErrorObject } from "ajv";

export interface MappingValidator {
  (data: unknown): boolean;
  errors?: ErrorObject[] | null;
}

export const validate: MappingValidator;
export default validate;
