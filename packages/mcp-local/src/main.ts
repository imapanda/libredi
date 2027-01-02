#!/usr/bin/env node
// The local MCP server over stdio: `libredi-mcp [folder...]`. The folders are the only places its
// tools may read files from; without one, the working directory. Standard output carries the
// protocol, so messages for people go to standard error.
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { say } from "@libredi/mcp-text";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { defaultFolder, holdsHome } from "./files.ts";
import { createServer, Drafts, Folders, ToolProblem } from "./server.ts";

const argv = process.argv.slice(2);
// --drafts <folder>: where the draft tools may write. Without it, the server only reads.
const at = argv.indexOf("--drafts");
const draftsFolder = at === -1 ? undefined : argv[at + 1];
const args = at === -1 ? argv : [...argv.slice(0, at), ...argv.slice(at + 2)];
if (args.includes("--help") || args.includes("-h")) {
  console.error(
    "Usage: libredi-mcp [--drafts <folder>] [folder...]\n\nAn MCP server over stdio for EDIFACT files and mappings. Its tools read files only inside the\nfolders given (default: the working directory, unless it is the root of the disk or holds your home\nfolder). With --drafts, it may also save draft mappings in\nthat folder, and only there. See docs/mcp-local.md.",
  );
  process.exit(0);
}

try {
  if (at !== -1 && (draftsFolder === undefined || draftsFolder.startsWith("--"))) {
    throw new ToolProblem(say`--drafts needs the folder where drafts may be written.`);
  }
  // A home folder that is not there (a service) is compared as it is named.
  const home = await realpath(homedir()).catch(() => homedir());
  const folders = await Folders.open(
    args.length > 0 ? args : [defaultFolder(await realpath(process.cwd()), home)],
    process.cwd(),
  );
  // Before it is opened, which makes a folder in it.
  const draftsRoot = await realpath(draftsFolder ?? ".").catch(() => undefined);
  if (draftsFolder !== undefined && draftsRoot !== undefined && holdsHome(draftsRoot, home)) {
    throw new ToolProblem(
      say`The drafts folder is the root of the disk or holds your home folder: give a folder of its own.`,
      draftsRoot,
    );
  }
  const drafts =
    draftsFolder === undefined ? undefined : await Drafts.open(draftsFolder, process.cwd());
  await createServer(folders, undefined, drafts === undefined ? {} : { drafts }).connect(
    new StdioServerTransport(),
  );
  console.error(
    `libredi-mcp: reading files in ${folders.roots.join(", ")}${drafts === undefined ? "" : `; writing drafts in ${drafts.root} only`}`,
  );
} catch (error) {
  console.error(`libredi-mcp: ${error instanceof ToolProblem ? error.message : String(error)}`);
  process.exit(2);
}
