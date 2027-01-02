import { bindOperations, type LibrediApi } from "./generated/operations.ts";
import { type ClientOptions, createTransport } from "./transport.ts";

export type { LibrediApi } from "./generated/operations.ts";
export type { NoAnswer, RetryOptions } from "./retry.ts";
export {
  ApiError,
  type Breaker,
  type CallOptions,
  type ClientOptions,
  isTemporary,
  judgeApi,
  nothingWasDone,
  type Problem,
} from "./transport.ts";

/** A client of the Libredi REST API: one method per operation of the contract. */
export function createApiClient(options: ClientOptions): LibrediApi {
  return bindOperations(createTransport(options));
}
