import { RetentionPolicyError } from "@libredi/archive";
import { AlertSettingsError } from "./alerts.ts";
import { ConfigError } from "./config.ts";

/**
 * Why the worker cannot start, in words for its operator: what is wrong in the environment or in the
 * configuration files, which are the operator's own (#706). Undefined for any other error.
 */
export function startFailure(error: unknown): string | undefined {
  return error instanceof ConfigError ||
    error instanceof AlertSettingsError ||
    error instanceof RetentionPolicyError
    ? error.message
    : undefined;
}
