# @libredi/mcp-local

The local MCP server: `libredi-mcp [--drafts <folder>] [folder...]` serves four read-only tools
over stdio (`inspect_edifact`, `validate_edifact`, `test_mapping`, `explain_error`) to an AI
assistant, and with `--drafts` six tools to take in a partner's specification and samples
privately and draft a mapping and its flow from them (`ingest_specification`, `ingest_samples`,
`read_specification`, `draft_mapping`, `run_draft_fixtures`, `draft_flow`), which write only in
that folder and promote nothing. How to set it up with Claude Code and Claude Desktop, and what to know
about partner data:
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
  was started with. With `--drafts`, `<drafts>/sources` is one more folder it may read: the files
  taken in.
- `ingest.ts` turns a PDF into text page by page with `pdfjs-dist` (Apache-2.0) in the server's
  process, pages separated by form feeds so that drafts cite them by number. A PDF is untrusted:
  `IngestLimits` bound its size, pages, text and time, `PDF_OPTIONS` give pdf.js nothing to fetch
  (no worker thread, no WebAssembly, no font face, no output), and what pdf.js says about a file
  is not repeated. Its optional native canvas is not installed (`ignoredOptionalDependencies`):
  nothing is rendered.
- Files taken in are read with `readRegularFile` (one handle, `O_NOFOLLOW`, size checked on the
  handle) and written into folders of mode 700 as files of mode 600, whole or not at all.
  Calls for one partner take turns on `SOURCES.json`, so that none loses what another recorded.
  The tests make fictitious PDFs, one hostile (scripts and a link), and no partner data.
- An answer is a sentence of the server, then what comes from files between
  `<untrusted-content id="...">` markers ([`@libredi/mcp-text`](../mcp-text/README.md), shared with
  the remote server).
- A failure the assistant can correct (a missing file, a registry that is not valid) is a tool
  result with `isError`, a code and a plain-language message, not a protocol error.

`createServer(folders)` builds the server without connecting it, so the tests connect a client to
it in memory ([`InMemoryTransport`](src/server.test.ts)); one test also starts `main.ts` as a
process and talks to it over stdio.
