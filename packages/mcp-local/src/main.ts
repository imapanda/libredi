#!/usr/bin/env node
// The local MCP server over stdio: `libredi-mcp [folder...]`. The folders are the only places its
// tools may read files from; without one, the working directory. Standard output carries the
// protocol, so messages for people go to standard error.
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createServer, Folders, ToolProblem } from "./server.ts";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.error(
    "Usage: libredi-mcp [folder...]\n\nA read-only MCP server over stdio for EDIFACT files and mappings. Its tools read files\nonly inside the folders given (default: the working directory). See docs/mcp-local.md.",
  );
  process.exit(0);
}

try {
  const folders = await Folders.open(args.length > 0 ? args : ["."], process.cwd());
  await createServer(folders).connect(new StdioServerTransport());
  console.error(`libredi-mcp: reading files in ${folders.roots.join(", ")}`);
} catch (error) {
  console.error(`libredi-mcp: ${error instanceof ToolProblem ? error.message : String(error)}`);
  process.exit(2);
}
