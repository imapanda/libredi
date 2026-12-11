import type { LibrediApi } from "@libredi/api-client";

/**
 * The API operations each tool of the remote MCP server calls (#149). A tool has no permission of
 * its own: it calls the API with the token of the connection, so the API's role and environments
 * decide, operation by operation, and a tool needs the highest role of its operations.
 * permissions.test.ts fails when a tool is not here or calls an operation it does not declare, and
 * writes the table of docs/permissions.md from this list and the contract.
 */
export const TOOL_OPERATIONS = {
  list_messages: ["listMessages"],
  get_message: ["getMessage"],
  list_partners: ["listPartners"],
  list_flows: ["listFlows"],
  message_statistics: ["listMessages"],
  validate_sample: ["getSampleLibrary", "validateSample"],
  run_mapping: ["listEnvironments", "getMappingVersion", "runMappingVersion"],
} as const satisfies Record<string, readonly (keyof LibrediApi)[]>;

export type ToolName = keyof typeof TOOL_OPERATIONS;
