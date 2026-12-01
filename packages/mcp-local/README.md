# @libredi/mcp-local

The local MCP server: `libredi-mcp [--drafts <folder>] [folder...]` serves four read-only tools
over stdio (`inspect_edifact`, `validate_edifact`, `test_mapping`, `explain_error`) to an AI
assistant, and with `--drafts` three tools to draft a mapping from a partner's specification
(`read_specification`, `draft_mapping`, `run_draft_fixtures`), which write only in that folder
and promote nothing. How to set it up with Claude Code and Claude Desktop, and what to know about
partner data:
[Local MCP server](../../docs/mcp-local.md).

```bash
node packages/mcp-local/src/main.ts ~/edi-work
```

## How it works

- Built on the official MCP TypeScript SDK, version 2 (`@modelcontextprotocol/server`, pinned in
  the pnpm catalog), which implements the 2026-07-28 specification.
- The tools run the commands of [`@libredi/cli`](../cli/README.md) in memory through its `run(argv,
  context)`, with `--json` where there is one, so a tool and the command give the same answer.
  The file is passed as an absolute path, or as standard input (`-`) when it is given as content.
  `test_mapping` given content writes it to a private temporary folder, removed at once, since the
  command reads a file. Nothing is started as a process and no shell is involved.
- `explain_error` reads the catalogue of [`@libredi/edifact`](../edifact/README.md)
  (`ISSUE_CATALOGUE`), the same one as [Validation errors](../../docs/validation-errors.md).
- `Folders` resolves every path, links included, and refuses one outside the folders the server
  was started with.
- What comes from a file goes between `<untrusted-file-content id="...">` markers; the id is random
  for each answer, so a file cannot close the markers itself.
- A failure the assistant can correct (a missing file, a registry that is not valid) is a tool
  result with `isError` and a plain-language message, not a protocol error.

`createServer(folders)` builds the server without connecting it, so the tests connect a client to
it in memory ([`InMemoryTransport`](src/server.test.ts)); one test also starts `main.ts` as a
process and talks to it over stdio.
