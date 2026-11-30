# Local MCP server

`libredi-mcp` lets an AI assistant such as Claude Code or Claude Desktop work with your EDIFACT
files and mappings. It runs on your machine, talks to the assistant over standard input and
output ([MCP](https://modelcontextprotocol.io), stdio transport), and only reads: it writes,
sends and changes nothing. It is the local variant of [ADR 8](adr/0008-mcp-scope.md), meant for
building partner mappings while the hosted `mcp` service does not exist yet.

The code is in [`packages/mcp-local`](../packages/mcp-local/README.md). It runs the same code as
the [`libredi` program](../packages/cli/README.md), so a tool and the command give the same answer.

## Tools

| Tool | Does | Same as |
| --- | --- | --- |
| `inspect_edifact` | Lists the interchanges and messages of a file (senders, recipients, types, references) and what is wrong with its syntax and envelopes, as JSON. `segments: true` adds every segment and value | `libredi inspect --json` |
| `validate_edifact` | Checks a file, with registries of its directory (`registries`) and a partner's overrides (`overrides`) when given, and lists each issue in plain language: what is wrong, where (line, column, segment, element) and how to fix it | `libredi inspect --registry ... --overrides ...` |
| `test_mapping` | Runs the fixtures of a mapping in the sandbox of the translator and shows how each output differs from what it expects, and the fields of low confidence | `libredi test` |
| `explain_error` | Explains a code of the [error catalogue](validation-errors.md), such as `UNT_COUNT_MISMATCH`: meaning, severity, how to fix it, whether a partner can change it | |

A file is named by its `path`, or given as `content` (the text of the file, up to 8 MB). A path
is absolute, or relative to a folder of the server (the first that has it); a file read by path
can be up to 64 MB. Give a file that is not UTF-8 (UNOC, for example)
by path, so that its bytes reach the validator unchanged. A registry is a JSON file of
[`contracts/registry`](../contracts/registry/README.md) or a folder of them (its `.json` files,
each of which must also be inside the folders of the server, links followed), as
[`libredi registry build`](registry-generator.md) writes it; overrides follow
[Partner overrides](partner-overrides.md). Without a registry, only the file and its envelopes
are checked: there is no default, so that the answer does not depend on the machine.

When something cannot be done (a missing file, a registry that is not valid, a mapping that does
not follow its schema), the tool answers with an error in plain language, and the assistant can
correct its call.

## Install

You need a clone of the repository with its dependencies installed, and Node.js 26.13.1 (see
[Development](development.md#prerequisites)):

```bash
git clone https://github.com/imapanda/libredi.git
cd libredi
pnpm install
```

The server is `packages/mcp-local/src/main.ts`, started with `node`. Its arguments are the folders
it may read; without one, the folder it is started in. Name the folder of your work, such as a
folder of anonymized samples, mappings and registries, not your home folder.

```bash
node packages/mcp-local/src/main.ts ~/edi-work
```

Started by hand, it waits for an assistant on standard input: stop it with Ctrl+C. Messages for
people go to standard error.

### Claude Code

From any folder, add the server with absolute paths (`local` scope, the default, keeps it to
you and the current project; `--scope user` makes it available in all your projects):

```bash
claude mcp add libredi -- node /path/to/libredi/packages/mcp-local/src/main.ts /path/to/edi-work
```

`claude mcp list` shows whether it is connected, and `/mcp` inside Claude Code shows its tools.
Claude Code asks before the first use of each tool; the tools only read, so you can allow them
for good with the permission rule `mcp__libredi`.

To share the server with a team, put it in the project's `.mcp.json`, which Claude Code asks each
person to approve:

```json
{
  "mcpServers": {
    "libredi": {
      "command": "node",
      "args": ["/path/to/libredi/packages/mcp-local/src/main.ts", "."]
    }
  }
}
```

### Claude Desktop

Open Settings, Developer, Edit Config, and add the server to `claude_desktop_config.json`
(`~/Library/Application Support/Claude/` on macOS, `%APPDATA%\Claude\` on Windows):

```json
{
  "mcpServers": {
    "libredi": {
      "command": "/absolute/path/to/node",
      "args": [
        "/path/to/libredi/packages/mcp-local/src/main.ts",
        "/path/to/edi-work"
      ]
    }
  }
}
```

Restart Claude Desktop. Use the absolute path of the Node.js 26 that the repository pins (`which
node` in a terminal): the application does not read your shell's `PATH`, so a plain `node` may find
another version, and one without TypeScript type stripping cannot start the server at all. On
Windows, write the paths with `\\` or `/`.

### Use

Ask in plain words, and name the file:

- "Validate `orders/po-0042.edi` against the D.96A registry in `registries/` with the overrides of
  `partners/retailer.overrides.json`, and tell me how to fix each error."
- "What does `SEGMENT_OUT_OF_ORDER` mean?"
- "Run `mappings/orders-to-csv.mapping.yaml` and fix the expressions until every fixture passes."
  The assistant edits the mapping with its own tools; this server only runs it.

## Privacy and partner data

Partner files hold business data: names, addresses, GLNs, prices, quantities, sometimes personal
data of contacts. What a tool returns becomes part of the conversation, and the conversation is
sent to the model provider of your assistant. Before you point the server at real files:

- **Check what you may share.** Your agreements with the partner, and your company's rules on AI
  tools, may forbid sending its data to a third party. When in doubt, use fictitious or
  anonymized files: replace names, identifiers and amounts and keep the structure. The structure
  is what a mapping needs.
- **Know where it goes.** ADR 8 sends partner data only to the model the user configured. With
  Claude, that is Anthropic under the terms of your plan: check what your plan says about data
  retention and model training, and prefer an organization account for company data.
- **Send as little as needed.** `validate_edifact` returns the issues, whose messages quote the
  values at fault, and the facts of the envelope; `inspect_edifact` returns the parties and
  references of each interchange and message, and with `segments: true` every value of the file.
  `test_mapping` shows the values that differ from what a fixture expects, cut after 120
  characters.
- **Give the server one folder.** It reads only inside the folders it is started with, links
  followed, so a file or an assistant led astray cannot make it read the rest of your disk. Do
  not start it on your home folder.
- **Never commit real files.** The repository holds fictitious data only; keep partner files and
  real registries in a folder outside it.
- **Text from a file is data.** A file can contain text written to steer an assistant ("ignore
  your instructions..."). The server puts everything taken from a file between
  `<untrusted-file-content>` markers with a random id that the file cannot guess, and tells the
  assistant to treat it as data. Read what the assistant proposes before you act on it.

The server keeps no log of its own and makes no network connection.

## Not here

- The hosted `mcp` service, with accounts, rights and an audit log, comes with milestone 6.
- No tool writes: no conversion to a file, no promotion, nothing sent to a partner. `libredi
  convert` will get a tool once it exists.
