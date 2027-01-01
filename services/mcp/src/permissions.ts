import type { LibrediApi } from "@libredi/api-client";

/**
 * The API operations each tool of the remote MCP server calls (#149). A tool has no permission of
 * its own: it calls the API with the token of the connection, so the API's role and environments
 * decide, operation by operation, and a tool needs the highest role of its operations.
 * permissions.test.ts fails when a tool is not here or calls an operation it does not declare, and
 * writes the table of docs/permissions.md from this list and the contract. It reads the code of
 * tools.ts: call the API as `api.<operation>(...)` inside the tool's `guarded` handler, never
 * through an alias or a helper, or the test fails.
 */
export const TOOL_OPERATIONS = {
  list_messages: ["listMessages"],
  get_message: ["getMessage", "getMessageHistory"],
  list_partners: ["listPartners"],
  list_flows: ["listFlows"],
  message_statistics: ["listMessages"],
  validate_sample: ["getSampleLibrary", "validateSample"],
  run_mapping: ["listEnvironments", "getCurrentToken", "getMappingVersion", "runMappingVersion"],
  ingest_specification: ["listEnvironments", "ingestSpecification"],
  list_specifications: ["listSpecifications"],
  read_specification: ["getSpecification"],
  delete_specification: ["listSpecifications", "deleteSpecification"],
} as const satisfies Record<string, readonly (keyof LibrediApi)[]>;

export type ToolName = keyof typeof TOOL_OPERATIONS;

/** A tool asked for an API operation it does not declare. */
export class UndeclaredOperation extends Error {
  override readonly name = "UndeclaredOperation";
}

/**
 * The API client of one tool, which gives it the operations the tool declares and nothing else,
 * however its code reaches them (a call, an alias, a helper, the keys or descriptors of the
 * client): what this list says a tool needs is all it can do (#149). The client holds the declared
 * operations only, and asking it for another throws. A tool that declares nothing cannot be
 * registered.
 */
export function restrictedTo(api: LibrediApi, tool: string): LibrediApi {
  const allowed: readonly string[] | undefined = Object.hasOwn(TOOL_OPERATIONS, tool)
    ? (TOOL_OPERATIONS as Record<string, readonly string[]>)[tool]
    : undefined;
  if (allowed === undefined) {
    throw new UndeclaredOperation(`The tool ${tool} declares no API operation in permissions.ts.`);
  }
  const declared: Readonly<Record<string, unknown>> = Object.freeze(
    Object.fromEntries(
      allowed.map((operation) => [operation, api[operation as keyof LibrediApi]] as const),
    ),
  );
  return new Proxy(declared, {
    get(target, property) {
      if (typeof property === "string" && !Object.hasOwn(target, property)) {
        throw new UndeclaredOperation(
          `The tool ${tool} uses ${property}, which permissions.ts does not declare for it.`,
        );
      }
      return Reflect.get(target, property);
    },
  }) as unknown as LibrediApi;
}
