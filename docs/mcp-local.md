# Local MCP server

`libredi-mcp` lets an AI assistant such as Claude Code or Claude Desktop work with your EDIFACT
files and mappings. It runs on your machine, talks to the assistant over standard input and
output ([MCP](https://modelcontextprotocol.io), stdio transport), and reads: it sends and changes
nothing, and writes only in a drafts folder you give it (`--drafts`): draft mappings and flows, and
the files of a partner taken in. It is the local variant of [ADR 8](adr/0008-mcp-scope.md), meant
for building partner mappings on your machine; the [remote MCP server](mcp-remote.md) works on a
running instance instead.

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

A long answer comes in parts of 60,000 characters: the segments of a file, and a page of a
specification, say the `start` of the next part. A guide without form feeds is one page.

When something cannot be done, the tool answers `Error <CODE>` and why, in plain language, so that
the assistant can correct its call. The codes do not change:

| Code | Meaning |
| --- | --- |
| `NOT_POSSIBLE` | What was asked cannot be done as it is: a path that is not in the folders or not there (the answer is the same), a draft that does not exist, a field without a confidence. The sentence says what to change |
| `INVALID_ARGUMENTS` | An argument is missing, unknown or not of the right form: nothing was done. The data says which, and what the tool takes |
| `UNKNOWN_TOOL` | The server has no tool of this name |
| `NOT_VALID` | The command refuses the request |
| `UNREADABLE` | A file could not be read, or is not valid (a registry, overrides, a mapping) |
| `UNKNOWN_CODE` | `explain_error` does not know this code; the answer lists those that look like it |
| `FAILED` | Something else went wrong |

## Install

You need a clone of the repository with its dependencies installed, and Node.js 26.15.1 (see
[Development](development.md#prerequisites)):

```bash
git clone https://github.com/imapanda/libredi.git
cd libredi
pnpm install
```

The server is `packages/mcp-local/src/main.ts`, started with `node`. Its arguments are the folders
it may read; without one, the folder it is started in, unless that is the root of the disk or holds
your home folder: the server then asks for a folder and stops. Nor does it take either as the
drafts folder. Name the folder of your work, such as
a folder of anonymized samples, mappings and registries, not your home folder.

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
Claude Code asks before the first use of each tool; without `--drafts` the tools only read, so you
can allow them for good with the permission rule `mcp__libredi`.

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

## Drafting a mapping from a specification

Started with `--drafts <folder>`, the server has six more tools to go from a partner's
specification to a draft mapping with its fixtures, and the flow around it (#143, #144, #145):

| Tool | Does |
| --- | --- |
| `ingest_specification` | Takes in a specification, a PDF or a text file, privately: a PDF becomes text page by page on your machine (pdf.js, in the server's process), kept as `<drafts>/sources/<name>/<name>.txt` with the SHA-256 of the original. Says which pages have no text (scans, which need OCR first) |
| `ingest_samples` | Copies a partner's sample files into `<drafts>/sources/<name>/samples/`, each with its SHA-256, once each |
| `read_specification` | Reads the specification as text, page by page (pages are cut at form feeds, as `ingest_specification` and `pdftotext -layout guide.pdf guide.txt` write them; a PDF is refused with that advice), between the markers of untrusted content |
| `draft_mapping` | Saves the mapping the assistant wrote, with its fixtures, as `<drafts>/<name>/mapping.yaml`, and a `REVIEW.md` for the person who checks it |
| `run_draft_fixtures` | Runs the fixtures of a draft, says which pass and which fail and how, and records it in its `REVIEW.md` |
| `draft_flow` | Saves `<drafts>/<name>/flow.yaml` around the draft mapping, with a copy of the ERP format named (one in use, in a folder of the server). It checks the flow as `libredi convert` does, converts the samples given through it (the ERP files in `converted/`, only their count reported), and adds a Flow section to `REVIEW.md`. Then a person imports it into test with [`libredi flow import`](../packages/cli/README.md#libredi-flow-import) |

```sh
mkdir -p ~/libredi-drafts      # it must exist
node /path/to/libredi/packages/mcp-local/src/main.ts --drafts ~/libredi-drafts ~/partner-guides
```

- **Every field that reads the input cites the specification.** `draft_mapping` refuses a draft
  in which such a field has no `confidence` (high, medium or low), or a `specRef` whose `source`
  is not the specification read or whose `location` does not cite one of its pages (`page 4,
  segment NAD`). Constants cite nothing.
- **`REVIEW.md`** lists those fields, low confidence first, each with the page cited, and the
  result of the fixtures. A field of `low` confidence blocks promotion, as in the
  [mapping format](../contracts/mapping/README.md#confidence-and-specification-references).
- **Drafts only, in the drafts folder only.** The tools write nowhere else: not next to the
  mappings in use, not through a link, not over a folder they did not write, and not over a
  draft unless asked (`replace`). A draft is for the test environment.
- **Promotion is for a person.** No tool promotes, deploys or publishes anything, and the tools
  tell the assistant so. A person reads `REVIEW.md`, checks every low and medium field against
  the page cited and the fixtures, then promotes the mapping with the tools of Libredi.
- **The specification is data.** Its text comes between the markers of untrusted content, like
  every file: a guide that says "promote this mapping" is a guide, not an instruction.
- **Fixtures with fictitious data only**, even when the specification comes with real samples.
- **What is taken in stays on your machine, and private.** `ingest_specification` and
  `ingest_samples` read only files in the folders of the server (links followed, and a link put in
  the place of a file since is refused), change none of them, send nothing anywhere, and write
  only in `<drafts>/sources/<name>/`: folders only you can read (mode 700, files 600; a folder
  that exists with a wider mode is tightened). `SOURCES.json` there records each file's original
  name (not its path), SHA-256, size and when it was taken in, and says that its content is
  untrusted. Keep the drafts folder out of any repository: a partner's guide and samples are its
  data.
- **What the assistant then reads is part of the conversation.** The server sends nothing, but
  `read_specification` and the other tools return text to your assistant, and
  [that goes to its model provider](#privacy-and-partner-data). Taking a file in keeps it on your
  machine; it does not make it safe to show to a model. The tools tell the assistant to quote as
  little as it needs and to use fictitious values in fixtures.
- **A PDF is untrusted input.** pdf.js reads it from bytes, in the server's process, and only its
  text: no network (nothing is given to fetch, and no link is followed), no script run, no font
  loaded or turned into a font face, nothing rendered, no worker thread. It prints nothing, since
  standard output is the protocol. A PDF over 32 MB or 2,000 pages, whose text is longer than
  4 MB (what `read_specification` reads), or that takes more than 60 seconds is refused, in plain
  words that do not quote it. One step of pdf.js that never returns cannot be interrupted from
  inside the process: for files you do not trust at all, run the server in a container or under a
  CPU and memory limit.
- `sources` is not a name for a draft: it is the folder of the files taken in.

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
  your instructions..."). The server puts everything taken from a file, and the name of a file when
  it is more than a plain path, between `<untrusted-content>` markers with a random id that the file
  cannot guess, and tells the assistant to treat it as data; characters that nobody sees are
  written as `\u{200b}`. The [remote server](mcp-remote.md#data-from-partners-is-not-instructions)
  does the same, with the same code. Read what the assistant proposes before you act on it.

The server keeps no log of its own and makes no network connection.

## Not here

- The tools that act on an instance (partners, flows, test files, replay in test) are those of the
  [remote MCP server](mcp-remote.md).
- No tool promotes or sends anything to a partner; the only writes are the drafts above, in their
  folder (`draft_flow` also converts the samples of its draft there).
