# @libredi/cli

The `libredi` command line program. Its commands:

| Command | What it does |
| --- | --- |
| `libredi inspect <file>` | Shows the interchanges, messages and segments of an EDIFACT file and what is wrong with it, as text or as JSON ([#52](https://github.com/imapanda/libredi/issues/52)) |
| `libredi convert <input>...` | Converts an EDIFACT file into the files of the ERP, or the files of the ERP into an EDIFACT interchange, through a flow ([#71](https://github.com/imapanda/libredi/issues/71)) |
| `libredi compare <ours> <theirs>` | Compares the ERP files that two tools wrote for the same messages, such as Libredi and the provider it replaces, field by field, as text or as JSON ([#161](https://github.com/imapanda/libredi/issues/161)) |
| `libredi compare-edifact <ours> <theirs>` | Compares the EDIFACT messages that two tools wrote for the same documents, element by element, with explicit rules for what may differ ([#159](https://github.com/imapanda/libredi/issues/159)) |
| `libredi test <mapping>` | Runs the fixtures of a mapping in the sandbox and shows how the output differs from what they expect ([#62](https://github.com/imapanda/libredi/issues/62)) |
| `libredi lint <mapping>...` | Reads mappings for the mistakes that no fixture needs to show, and lists what they do not read of their fixtures |
| `libredi pilot day <pilot.yaml>` | Compares the files of a day (ERP files and EDIFACT messages) from Libredi and from the EDI provider, for each flow of the shadow pilot, and writes the reports of the day and the count of clean working days ([#161](https://github.com/imapanda/libredi/issues/161)) |
| `libredi pilot differences <pilot.yaml>` | Lists the differences of the pilot that its log does not settle yet, with the entries to fill in ([#162](https://github.com/imapanda/libredi/issues/162)) |
| `libredi pilot report <pilot.yaml>` | Computes the exit criteria of the pilot: met or not met, why, and the files that show it ([#162](https://github.com/imapanda/libredi/issues/162)) |
| `libredi flow import <flow.yaml>` | Imports a flow file, its mappings and its ERP format into a test environment through the api, which the worker runs ([#452](https://github.com/imapanda/libredi/issues/452)) |
| `libredi format propose <sample>` | Drafts the description of an ERP file from a sample of it, with each choice it made and how sure it is ([Describing an ERP file](../../docs/erp-files.md)) |
| `libredi format check <description> [<file>...]` | Checks the description of an ERP file, and reads files of the ERP with it: how many documents each holds, what does not follow, and what has no value in any of them |
| `libredi registry build` | Builds the EDIFACT definition registry from the UN/ECE directories ([Registry generator](../../docs/registry-generator.md)) |

```bash
pnpm --filter @libredi/cli libredi inspect orders.edi
pnpm --filter @libredi/cli libredi inspect orders.edi --json --registry ~/.local/share/libredi/registry
cat orders.edi | pnpm --filter @libredi/cli libredi inspect - --no-tree
pnpm --filter @libredi/cli libredi test contracts/mapping/examples/order-to-csv.mapping.yaml
```

`libredi` is also the `bin` of the package, which pnpm links inside the workspace. There is no
build step yet, so it is not installable outside it: Node.js does not strip types from a package
under `node_modules`, and bundling the program is for the release work. Run `libredi --help` or
`libredi inspect --help` for the options.

Started through pnpm, a relative path (the file, `--registry`) is relative to the folder where pnpm
was run (`INIT_CWD`), not to `packages/cli`; started with `node` directly, to the working directory.

## Where it lives

A package of its own, `packages/cli`, and not the registry generator or the EDIFACT engine:

- `@libredi/edifact` stays a library with no program and no file access (it works on bytes).
- `@libredi/registry` has `runCli`, the code of `libredi registry build`. It stays there and is
  exported as `@libredi/registry/cli`; the program here hands it the arguments that follow
  `registry`. Its own `libredi` script still works.
- `@libredi/mapping` runs mappings; `libredi test` gives it the mapping and its fixtures.
- `@libredi/erp-formats` reads and writes the files of the ERP. `libredi convert` chains it with
  the EDIFACT engine and the mappings (`src/pipeline.ts`, bytes in and bytes out, which the
  translator service can take over), and reads the flow file (`src/flow.ts`).
- This package depends on them, reads files, and is where the next commands (`validate` against a
  partner's rules, `ack`, `translate`) will go, one file for each.

`run(argv, context)` returns the exit status instead of exiting, and takes what it touches
(environment, output, standard input) in `context`, so the tests run the program in memory.

## `libredi inspect`

```text
libredi inspect <file> [options]
```

`<file>` is the EDIFACT file, or `-` for standard input. The file is read whole, then checked and
shown message by message; nothing is written or sent.

| Option | Meaning |
| --- | --- |
| `--json` | One JSON document instead of text (see below) |
| `--registry <path>` | A registry of [`contracts/registry`](../../contracts/registry/README.md) to check the messages against: a JSON file, or a folder of them such as the one `libredi registry build` writes (its `.json` files, links included, not hidden ones). Repeat for several. Without one, only the file and its envelopes are checked: there is no default registry, so that the result does not depend on the machine |
| `--overrides <path>` | A document of [partner overrides](../../docs/partner-overrides.md) ([`contracts/overrides`](../../contracts/overrides/README.md)): the rules a partner changes, applied on top of the registry of its directory, which a `--registry` must give. Repeat for several, the last one winning. Each is checked against its schema and against the registry as the documents before it leave it; one that is not valid, or names what that registry does not have, is refused (exit status 3, up to three problems shown). Rules about a directory need its `--registry`; a document of severities alone does not. A file named twice is applied twice, where it was named |
| `--no-tree` | Leave out the segments; the interchanges and messages are still listed |
| `--max-issues <n>` | Most issues to list; all are counted. Default 1000 |
| `--memory-budget <n>` | Most memory, in bytes, for the arrays of one message (4,096 to 2^31). Default 16 MiB, a message of about 4 MB. A message that needs more is reported as `MESSAGE_TOO_LARGE` and the check stops there |
| `--code-lists <mode>` | `closed` (default: the lists that hold every valid value), `all` (open lists too, as warnings) or `off` |
| `-h`, `--help` | Show the help |

What is checked is what [`validate`](../edifact/README.md#validate) checks, with the same codes and
messages ([Validation errors](../../docs/validation-errors.md)). A registry is checked against its
schema and its rules before it is used; two registries for one directory (`D.96A`) are refused, and
a file named twice is read once.

### Exit status

| Status | Meaning |
| --- | --- |
| 0 | The file has no error. Warnings do not count |
| 1 | The file has errors, or holds no interchange (an empty file) |
| 2 | The command line is wrong: no file, two files, an unknown option, a value that is not valid |
| 3 | The file, standard input, a registry or a document of overrides cannot be read, or is not valid |
| 4 | Something else went wrong: the output cannot be written (a full disk), or a bug |

Messages for 2, 3 and 4 go to standard error, prefixed `libredi:`, with nothing sensible on standard
output (the help of `--help` aside); a value of the file or a path in them is shown with its control
characters as `?`. For 0 and 1 everything goes to standard output, the same way whether the file is
valid or not. If the reader of standard output closes the pipe early (`libredi inspect big.edi |
head`), the program stops quietly with status 0.

### The text

The verdict and the issues come first, so that they are on the screen for a large file, then the
contents. Segments are numbered as in the issues (UNB is 1), and each value is shown as
`position=value`, with `:` between components and `*` between repetitions; an empty element is left
out, so `3=...` after `1=...` means the second was empty. Values are shown as they are decoded,
with their release characters removed, and a control character is shown as `?`.

```text
orders.edi: 280 bytes, 1 interchange, 1 message
Result: not valid (1 error)
No registry: only the file and its envelopes were checked (see --registry).

Issues
error UNZ_REFERENCE_MISMATCH at line 13, column 7 (segment 12 UNZ, element 2)
  UNZ closes interchange IC999999, but UNB opened interchange IC000001.
  Hint: Write the interchange control reference of UNB (its fifth element) as ...

Contents
Interchange 1: IC000001, 9520000000011:14 -> 9520000000035:14 (syntax UNOA:3, UNA string)  [1 error]
    1  UNB  1=UNOA:3  2=9520000000011:14  3=9520000000035:14  4=301015:0830  5=IC000001
  Message 1: ORDERS D.96A (UN), reference 1, 10 segments
    2    UNH  1=1  2=ORDERS:D:96A:UN:LBR001
    3    BGM  1=220  2=PO-0001  3=9
   12  UNZ  1=1  2=IC999999
```

When the file holds CONTRL messages, a last section, `Acknowledgements (CONTRL)`, says for each
interchange they name whether it was accepted, partly rejected or rejected, and the error of each
rejected message ([`readContrl`](../edifact/README.md#acknowledge-contrl)).

The contents do not show how groups (UNG to UNE) or the segment groups of a message nest; the issues
say where a segment is wrong. Everything taken from the file is shown with control characters, line
and paragraph separators and bidirectional overrides as `?`, in the issues too.

### The JSON

One document, written as the file is read and ending with a line break. `schemaVersion` is 1; a
change that breaks a reader increases it, and adding a field does not. Offsets are in bytes from the
start of the file, and `end` is the offset after the last byte, so `bytes.slice(start, end)` is the
segment or message.

| Field | Content |
| --- | --- |
| `schemaVersion`, `file`, `bytes` | The version of this layout, the file name given (`<stdin>` for `-`) and its size |
| `valid` | True when there is no error and at least one interchange: the exit status is 0 |
| `complete` | False when the check stopped before the end of the file (a cut-off file, a bad UNA string, a message too large for the memory budget); the issue says why |
| `counts` | `interchanges` (as many as `interchanges` below: one that could not be read counts), `messages`, `issues`, `errors`, `warnings`: all of them, including the issues beyond `--max-issues` |
| `registries` | The directories checked against, such as `D.96A (UN)`; empty without `--registry` |
| `overrides` | The documents of overrides applied, in order, as `{ file, name }` (`name` is null when the document has none); `[]` without `--overrides` |
| `issues` | The first issues in file order, as `validate` gives them: `code`, `severity`, `layer`, `position` (`segment`, `tag`, `element`, `component`, `repetition`), `expected`, `found`, `message`, `hint`, `offset`, `line`, `column` |
| `interchanges` | One object for each interchange, below |
| `acknowledgements` | What the CONTRL messages of the file say, as [`readContrl`](../edifact/README.md#acknowledge-contrl) gives them; `[]` for a file with none |

An interchange has `index` (from 0), `reference`, `sender` and `recipient` (`id`, `qualifier`,
`address`, or null), `syntaxIdentifier`, `syntaxVersion`, `characterSet`, `una`,
`acknowledgementRequest` (UNB 0031 is 1), `test` (UNB 0035 says that it is a test), `closed` (read
to its UNZ), `errorCount`, `firstError` (`code`, `segment`, `tag`, `element`, `component`,
`offset`, or null) and `messages`. An interchange with no readable UNB, or none at all, has null
for what it could not give.

A message has `number` (from 1 in its interchange), `reference`, `type`, `version`, `release`,
`agency`, `associationCode` (the parts of the UNH identifier), `firstSegment`, `start`, `end`,
`errorCount`, `firstError` and, unless `--no-tree`, `segmentCount` and `segments`.

A segment has `number`, `tag`, `start`, `end` and `elements`: for each element, in order, its
repetitions (one unless the interchange repeats elements, syntax version 4), and for each
repetition its components as text. The position of an element is its index plus 1. An empty
element is `[[]]`; an empty component of a composite is `""`.

The segments between messages (UNB, UNG, UNE, UNZ and any segment outside a message) are not in the
JSON: the facts of the interchange stand for them.

### Limits

The file is read into memory whole, as the engine works on bytes, and the check keeps a record for
each message so that the contents can say which ones have errors. That costs a multiple of the
size of the file: measured on a file of 200,000 small orders (28 MB), the peak was about 250 MB with
the output to a file, whatever the format. The output itself is not kept: it is written in blocks of
64 KiB, and the program waits for the reader between two blocks, so a slow reader slows it down
instead of filling its memory. A message is read whole, as in the engine, and is bounded by
`--memory-budget`; a single message of millions of segments takes memory in proportion. Use
`--no-tree` for a file whose segments you do not need. A file of 2 GiB or more cannot be read.

The generated file of the [benchmark](../edifact/README.md#benchmark) (1,087 orders, 443,498
segments, 9.25 MB), measured with Node.js 26.12.1 on a quiet moment of a shared cloud machine,
output to `/dev/null`:

| Command | Time | Peak memory |
| --- | --- | --- |
| `inspect --no-tree` | 0.17 s | 121 MB |
| `inspect --json` | 0.68 s | 146 MB |
| `inspect` (text, every segment) | 0.91 s | 187 MB |

## `libredi test`

```text
libredi test <mapping> [--timeout <ms>]
```

Reads a [mapping](../../contracts/mapping/README.md) in YAML, checks it against
`mapping.schema.json` and compiles its expressions, then runs each fixture in the worker pool of
[`@libredi/mapping`](../mapping/README.md), the sandbox of the translator: a time limit for each
fixture (`--timeout`, default 1,000 ms), a heap limit, and no `$eval`, `$now`, `$millis`,
`$random` or `$shuffle`. The output of each fixture is compared with what it expects as JSON values:
the order of the properties does not count, the order of array items does.

```text
small.mapping.yaml: Test mapping, version 2
FAIL missing and unexpected
  lines[1]: missing, expected {"lineNumber":2}
  documentNumber: not expected, got "1" (line 9)
FAIL a bad number
  EXPRESSION_FAILED in lines[1].lineNumber: $number() cannot read a number: n gives "x". Read another element, or guard the field for the messages that have no number there. (item 2 of rows)
    line 13: $number(n)
                    ^
Result: 2 of 2 fixtures fail.
```

Each difference gives the path of the value, then what was expected and what came out (`changed`),
or only one of them (`missing`, `not expected`), and the line of the expression in the file; the
first 20 are shown for each fixture. A fixture that fails gives the code of the error, the field,
what the expression read, what that gave (32 characters of it at most) and what to change, then the
expression with a caret under the call that failed: [Errors of a
mapping](../../docs/validation-errors.md#errors-of-a-mapping) explains each. A fixture that no real
message gives fails too, with `FIXTURE_INVALID` after what its run gave: its canonical side is not a
valid canonical document (`contracts/canonical/v1`), or the input of an inbound EDIFACT mapping
holds a number, a boolean or `null` where the reader gives text (#537). A last line, `Low
confidence, to review before promotion: ...`, lists the fields of `low` confidence, which block
promotion to production; they do not change the exit status.

| Status | Meaning |
| --- | --- |
| 0 | Every fixture gives what it expects |
| 1 | A fixture gives something else, fails, goes over a limit, or is not one a real message can give |
| 2 | The command line is wrong |
| 3 | The file cannot be read, is not YAML, does not follow the schema, has an expression that does not parse or calls an unavailable function such as `$eval`: nothing is run |
| 4 | Something else went wrong: the output cannot be written, or a bug |

## `libredi lint`

```text
libredi lint <mapping>... [--unread]
```

Reads each mapping for the mistakes that its fixtures do not have to show, because JSONata gives
nothing for a name that does not exist:

```text
orders.mapping.yaml:
  unknown-path in documentNumber: There is no E2 in the segment BGM. Did you mean e2?
    line 27: BGM.E2
                  ^
```

[What the lint finds](../../docs/mapping-reference.md#what-the-lint-finds) explains each rule. A rule
speaks only when it is certain: the mappings of this repository get no finding, and a test keeps it
so. `libredi test` shows the same findings after its results, without changing its exit status.

`--unread` also lists, for each fixture, the values of the input that no expression read, 32
characters of each. What the flow reads itself is left out: the envelope of a message (`interchange`
and `message`), the `documentType` and the `schemaVersion` of a canonical document:

```text
Not read of an order of one line, with a contract reference:
  DTM[].e1.c3: "102" (DTM[0].e1.c3, and 1 more)
  SG2[].NAD.e2.c3: "9" (SG2[0].NAD.e2.c3, and 1 more)
  SG7[].CUX.e1.c3: "9" (SG7[0].CUX.e1.c3)
  UNS.e1: "S"
```

| Status | Meaning |
| --- | --- |
| 0 | Nothing was found |
| 1 | Something was found, in one file at least |
| 2 | The command line is wrong |
| 3 | A file cannot be read, or is not a valid mapping; the others are read all the same |
| 4 | Something else went wrong: the output cannot be written, or a bug |

## `libredi recheck`

```text
libredi recheck --api <url> [--messages <n>] [--timeout <ms>]
```

Runs again the fixtures of the **promoted** and **retired** mapping versions an instance stores, on
the engine of this release (`jsonata` of the catalog, named in the first line). A promoted version
is frozen, the engine is not: run it from the new release, against the instance about to be
upgraded, before the upgrade ([upgrades](../../docs/upgrades.md#running-an-upgrade)). It reads the
environments, their flows and the mappings through the API (`--api`, or `LIBREDI_API_URL`) with the
token of `LIBREDI_API_TOKEN` (any role, allowed in every environment), and changes nothing.

- **What decides is the versions that an enabled flow runs**, in any environment. To repair one that
  fails, make a version that passes, and have the flows run it: the old one stays in the instance,
  and no longer counts ([#652](https://github.com/imapanda/libredi/issues/652)).
- **The other versions**, promoted and replaced since, or retired, only run when an old message is
  replayed with them. They are checked too; one that fails is a warning, which says when a
  disabled flow runs it: do not enable that flow before it runs a version that passes.
- **A fixture that this release refuses** (`FIXTURE_INVALID`: it breaks a rule newer than the
  version) is a warning when the mapping gives the output it expects, which is all the engine is
  asked. It may say little of real messages, for example when it holds a number where a message
  gives text: correct it in the next version, whose promotion is refused otherwise.
- **Drafts are left out**: they run in test only.

An instance whose enabled flows run no promoted version is not a pass: nothing was checked (3).

Then it runs real documents, which take paths that fixtures do not
([#638](https://github.com/imapanda/libredi/issues/638)): in each environment, the newest
`--messages` messages (50 by default, 0 for none, 100 at most) of each state of a mapped message
(`mapped`, `delivered`, `acknowledged`). Each of their documents goes again through the versions its
flow runs now, up to its
[canonical document](../../contracts/canonical/README.md#where-a-document-is-checked), which must be
valid. A message that fails here would fail in production after the upgrade: correct the mapping, have
the flow run it, and the same messages say whether it holds. Left out, and said so: messages whose
flow is disabled, gone or runs a draft, documents that retention removed, those past the first 100
of a message, and the flows that none of these messages went through. When no message could be
checked, a warning says that the result is of the fixtures only. The lines quote at most 32
characters of a value of a document: keep them as you keep the messages.

Each line is printed as it is known, one mapping after the other:

```text
Engine: jsonata 2.3.3.
warn mapping 1 version 1 (Order to CSV), which no flow runs: the output is not the one expected
  FAIL first order
    extra: missing, expected "x"
  Result: 1 of 1 fixture fails.
pass mapping 1 version 2 (Order to CSV): 3 fixtures
Messages: 61 documents of 58 messages mapped lately went through their flows again.
FAIL message 5b0c7a52-3f0e-4c43-9d53-1d8f5a0c7e11 (production, flow Invoices out), document 1: CANONICAL_INVALID in issueDate: it is "25/10/2030", and must be a date written YYYY-MM-DD, or a date and a time with its UTC offset (RFC 3339) (contracts/canonical/v1/invoice.schema.json, rule anyOf)
Versions that no enabled flow runs, only the replay of an old message: 1, of which 1 fails. They do not change the result.
Result: the version that enabled flows run passes on jsonata 2.3.3.
Result: 1 message mapped lately would fail on this release: do not upgrade before the flows run mappings that take them.
```

| Status | Meaning |
| --- | --- |
| 0 | The fixtures of every version that an enabled flow runs pass, and the messages checked |
| 1 | A fixture of such a version fails, or a message, or the version is no longer a valid mapping |
| 2 | The command line is wrong |
| 3 | The API cannot be read (wrong URL, no token, or a token it refuses), or no enabled flow runs a promoted version: nothing was checked |
| 4 | Something else went wrong, such as the API failing (5xx) or asking to wait (408, 429) |

## `libredi format propose`

```text
libredi format propose <sample> [--kind <kind>] [--document <path>] [--output <path>] [--json]
```

Drafts the description of an ERP file ([`contracts/erp-formats`](../../contracts/erp-formats/README.md))
from a sample: CSV, fixed width, XML, JSON or JSON Lines, of up to 2 MiB. The draft is YAML, on
standard output or in the file of `--output`, which is never written over. Every choice is listed on
standard error, the least sure first:

```text
despatches.csv: 18 choices, 3 of them guesses to check.
  guess   /files/0/records/0/columns/3: DATE is a date written dd/MM/yyyy, because the 12 values are dates, such as "01/02/2030".
          Otherwise: MM/dd/yyyy, which the sample fits too.
  likely  /files/0/header: the first line names the columns, because it holds texts only, where the other lines hold numbers or dates.
  sure    /separator: a semicolon between values, because no other separator cuts the lines into the same number of values.
The draft reads 3 documents in the sample, and writes the same file again.
```

`sure` means that the sample fits one only of the forms that are tried, `likely` that it speaks for
the choice, and `guess` that it does not say: a column of digits is drafted as a text, which loses
nothing, until you say that it is a number. What is not sure is also a comment in the draft, next to
what it is about. In a fixed-width file, the draft is cut so that a longer value of another file is
refused, and not split. The comments and the list quote values of the sample, and so do the names of
the columns when a line of values was taken for names: read the draft before you share it.

| Option | Meaning |
| --- | --- |
| `--kind <kind>` | `csv`, `fixed-width`, `xml` or `json`, when the file is taken for something else |
| `--document <path>` | XML and JSON: where the documents are, such as `Export/Orders/Order` |
| `--output <path>` | Write the draft there |
| `--json` | The draft, the choices and the trial on the sample as one JSON document |

| Status | Meaning |
| --- | --- |
| 0 | The draft reads the sample |
| 1 | It does not: the reason is given, and the draft is written to be corrected |
| 2 | The command line is wrong |
| 3 | The sample cannot be read, or looks like no format |
| 4 | Something else went wrong: the output exists already or cannot be written, or a bug |

[Describing an ERP file](../../docs/erp-files.md) says what to do with the draft.

## `libredi format check`

```text
libredi format check <description> [<file>...] [--documents | --json]
```

Checks the description of an ERP file, with every problem it has, then reads files of the ERP with
it and writes them again, without a flow, a mapping or a registry:

```text
despatches.csv.yaml: a valid description of CSV files
2030-10-01.csv: 12 documents; written again, the same file
2030-10-02.csv: 3 documents; written again, another file from line 4
2030-10-03.csv: line 3, character 8, byte 52, record line, column DATE: "31/02/2030" is not a date such as 15/10/2030
2 of 3 files read
What the files hold, to compare with what you know of them:
  ORDER (lines[].number): 84 texts, the first "PO-1"
  DATE (date): 15 dates, from 2030-10-01 to 2030-10-12; no day is over 12, so that dd/MM/yyyy may take the month for the day
  QUANTITY (lines[].quantity): 84 numbers, from 1 to 1250.00
No file that was read has a value for:
  BATCH (lines[].batch)
```

A file written again as another one is read all the same: `007,50` is written `7,50`, for instance.
It matters when Libredi writes that file.

**The same file is not a right description**: it proves that nothing was lost, and a quantity taken
for a price, a day for a month or a column cut too early are written back where they were. Read what
the files hold at each column: an amount of 9520000010010, a day that is never over 12 or a text
that starts in the middle of a word show there. The list at the end is where a mistake in a path
shows: a field whose element or property has another name in the files is empty in every document,
and no file is refused for it when the description says `unknown: ignore`.

For a description of several files, give the files of one export, named as the description says, and
one export at a time. All the files are opened before the first is read.
`--documents` writes the documents to standard output, and the report to standard error: they are
what a mapping takes, so a document is the start of a fixture, once the names, the prices and the
numbers of your customers are replaced. The report quotes some of them too.

| Status | Meaning |
| --- | --- |
| 0 | The description is valid, reads every file, and finds a document |
| 1 | A file does not follow the description, or none of them gives a document |
| 2 | The command line is wrong |
| 3 | The description is not valid, or a file cannot be opened |
| 4 | Something else went wrong: the output cannot be written, or a bug |

## `libredi convert`

```text
libredi convert <input>... --flow <flow> --registry <path> [--output <path>]
                [--reference <ref>] [--prepared-at <time>]
```

Converts a file through a [flow](../../examples/README.md#flow-files): the mappings, the ERP format
and, outbound, the envelope it names. The direction is that of the flow.

The canonical document between the mappings is checked against its schema as in production: an invalid
one stops the conversion (`CANONICAL_INVALID`, status 1).

- **Inbound**, an EDIFACT file (or `-` for standard input) becomes the files of the ERP format.
  The file is validated against the registry first, as `inspect` does: a file with errors is not
  converted. Each message, which must be the type and version of the flow, is read as a document,
  goes through the mappings in the sandbox of `libredi test`, and becomes one document of the ERP
  files.
- **Outbound**, the files of the ERP format become one EDIFACT interchange: each document they hold
  goes through the mappings and becomes one message, numbered from 1, with the envelope of the flow,
  the `--reference` given and the date and time of `--prepared-at` (default: now). What is built is
  validated before anything is written: an interchange with errors is not written. Give the files
  of a format with several files each under the name the format gives it.
- The output goes to standard output, or to `--output`: a file, or, for a format of several files,
  a folder, which must exist, where each keeps its name. Bytes are written as they are: a CSV in
  Windows-1252 stays Windows-1252.
- A column, a field or an element of the format whose path is neither in the canonical document nor
  in what the ERP mapping gives (`parties.buyer.glm`) is empty in every file, and nothing fails for
  it: `convert` and `flow import` warn of it on standard error, with the names that are there.

```bash
# An order from a distributor to the CSV of the ERP.
libredi convert examples/flows/orders-to-csv/fixtures/po-0100.edi \
  --flow examples/flows/orders-to-csv/flow.yaml --registry ~/.local/share/libredi/registry > orders.csv
# The despatch file of the ERP to a DESADV for the distributor.
libredi convert despatch.csv --flow examples/flows/csv-to-desadv/flow.yaml \
  --registry ~/.local/share/libredi/registry --reference IC000901 --output des-0001.edi
```

| Status | Meaning |
| --- | --- |
| 0 | Converted |
| 1 | The input is not valid (its issues are listed), is another message, a mapping fails (which one, the error and the field), or what is built is not valid (its issues are listed): nothing is written |
| 2 | The command line is wrong: no input, no `--flow` or `--registry`, an outbound flow without `--reference`, the wrong number of files, several output files and no `--output` |
| 3 | A file, the flow, a mapping, the format or a registry cannot be read or is not valid, or the mappings and the format of the flow do not fit (checked when the flow is loaded: see [`contracts/flow`](../../contracts/flow/README.md#the-chain)) |
| 4 | Something else went wrong: the output cannot be written, or a bug |

The interchange reference is given each time: allocating it without gaps, per partner and
environment, is the numbering of M3.

## `libredi compare`

```text
libredi compare <ours> <theirs> (--flow <flow> | --format <format>) [--file <name>]
                [--sort <record>=<column>,...]... [--ignore <column>]... [--no-rule <name>]...
                [--pair-by <how>]
                [--allow-empty] [--json] [--limit <n>]
```

Compares the files of a CSV or fixed-width ERP format that two tools wrote for the same messages:
during a pilot, what Libredi writes and what the EDI provider it replaces writes. The format comes
from the flow, or from `--format`. Both files are read with it, record by record, and each value is
normalized before it is compared, so that only what changes a value is a difference:

- the byte order mark and the line endings (CRLF or LF) are not part of a value;
- a fixed-width value is taken out of its padding, and implied decimals are read;
- a decimal or integer column is compared as a number: `12,50`, `12.5` and `0012,500` are equal;
  a text column is compared as written. The decimal mark of the column is read as one; the other
  mark too, except where it may be a thousands separator (one to three digits, then exactly
  three): in a format with a decimal comma, `1.500` is fifteen hundred to some tools and one and a
  half to others, so it is not read as a number, and `1.500` against `1,500` is a difference whose
  reason says so (#536);
- a column of dates is compared as days, when the value follows its pattern, and what the format says
  stands for no value (`emptyAs`) as an empty one;
- the first is a rule, `writing`, and the last two are another, `numbers`: the report says how often
  each took two things as equal, its JSON has that count for each column with the first 20 pairs
  (`absorbed`), and `--no-rule` turns one off, which makes them differences, all listed;
- `--sort line=GTIN` sorts, on both sides, the records of type `line` that follow each other, by
  the columns given, for records whose order carries no meaning; records of other types stay
  where they are;
- `--ignore CREATED` (every record type) or `--ignore header.CREATED` (one) leaves a column out:
  a time of creation, a number each tool gives on its own.

The records are then aligned (a shortest edit script, so that a missing line does not make every
line after it different), and two records of the same type at the same place are compared column
by column. Each difference has the record type and the line in each file, and for a field the
column, its number and the two values as written; a record that only one file has is listed with
its values. Above 2,000 edits, the files are compared line by line, and the report says so.

Two folders are compared file by file: by name, or with `--pair-by header.ORDER_NO` by the value
of that column in the first record of that type of each file, for a provider that names its files
its own way. A link to a file is compared as the file. What is not compared is listed, with why:
a subfolder (its files are not read), a hidden entry, a link to a folder or to nothing. The report
ends with how many pairs are identical, different, in one folder only, or not readable (a file
that does not follow the format, has no reference or the reference of another), and how many
entries were not compared. Two folders without a single file to compare are not identical:
nothing was compared, and the status is 1, unless `--allow-empty` says that a day without files
is expected (#535).
With a format of several files, each file is the file of the format whose name ends its name, or
the one `--file` names.

```bash
libredi compare out/po-0100.orders.csv provider/po-0100.csv --flow examples/flows/orders-to-csv/flow.yaml
libredi compare out/ provider/ --flow examples/flows/orders-to-csv/flow.yaml \
  --pair-by header.ORDER_NO --sort line=LINE --json > report.json
```

```text
PO-1 (po-1.orders.csv / 0001.orders.csv): identical (4 records)
PO-2 (po-2.orders.csv / 0002.orders.csv): 1 difference (4 records)
  line 2, line, column 6 QUANTITY: ours "12", theirs "13"
PO-3 (po-3.orders.csv): only in ours
Identical: 1, different: 1, only in ours: 1, only in theirs: 0, not readable: 0.
```

The JSON has `result` (`identical`, `different`, or `empty` when nothing was compared), `summary`
(the counts, `skipped` included), `skipped` (each entry not compared: its `side`, `path` and
`reason`) and `files`: for each, its `result` (`identical`, `different`, `onlyOurs`, `onlyTheirs`
or `unreadable`), the paths, the reference when pairing by one, `records` (how many on each side)
and `differences`, each with a `kind` (`field`, `onlyOurs` or `onlyTheirs`), and for a field the
`reason` when it was not read as a number, as `compareFiles` of `@libredi/erp-formats` gives them.
The text shows 50 differences per file (`--limit`); the JSON has all of them.

| Status | Meaning |
| --- | --- |
| 0 | The files, or every pair of files, are the same once normalized |
| 1 | They differ: a value, a record or a file one side only has, or a file that does not follow the format; or two folders hold no file to compare (without `--allow-empty`) |
| 2 | The command line is wrong, or `--sort`, `--ignore`, `--pair-by` or `--file` name what the format does not have |
| 3 | A file, a folder, the flow or the format cannot be read or is not valid, or the format is JSON or XML |
| 4 | Something else went wrong |

To run it every day on the files of the day of each flow of a pilot, use `libredi pilot day`.

## `libredi compare-edifact`

```text
libredi compare-edifact <ours> <theirs> [--type <type>]... [--pair-by <place>]
                        [--rule <name>]... [--no-rule <name>]... [--ignore <place>]...
                        [--allow-empty] [--json] [--limit <n>]
```

Compares the EDIFACT messages that two tools wrote for the same documents: the despatch advices,
invoices, order responses and CONTRLs of Libredi with those of the EDI provider it replaces. Two
files or two folders are read, and the messages are paired one by one, whatever the files and the
interchanges they are in: by their type and the number of their document (`BGM`, element 2), a
CONTRL by the interchange it answers (`UCI`, element 1), or by another place with `--pair-by`, such
as `RFF+DQ.1.2`. When several messages have the same number, those of the same parties go together,
the identical ones first; what is left is on one side only, so a document sent twice shows.

Each message is compared segment by segment and element by element, its `UNB`, `UNH` and `UNZ`
included: the parties, the version of the message and the test indicator are part of what a partner
receives. What legitimately differs between two tools is taken as equal **by these rules, and by
nothing else**:

| Rule | On | What it takes as equal | What it never hides |
| --- | --- | --- | --- |
| `separators` | yes | The service characters (`UNA`), line breaks between segments, release characters | A value, which is compared as read |
| `trailing-separators` | yes | Separators of what is empty at the end of a segment or a composite | An element at another place, a last value left out |
| `interchange-reference` | yes | The control reference of `UNB` and `UNG`, each tool's own | One that is missing, over 14 characters, not the one of `UNZ`, or that one side gives to two interchanges for one recipient |
| `message-reference` | yes | The reference of `UNH`, each tool's own | One that is missing, over 14 characters, not the one of `UNT`, or that two messages of an interchange have |
| `preparation-time` | yes | The date and time of `UNB` and `UNG`: when each tool wrote it | What is not a date of the calendar and a time of the day |
| `batching` | yes | How many messages an interchange holds | A count of `UNZ` that is not what the file holds |
| `numbers` | yes | Zeros that do not count and the decimal mark, in `QTY`, `PRI`, `MOA`, `PCD`, `CNT`, `MEA`, `PAC`, `QVR`, `TAX` and `CUX`, and how the counts of `UNT`, `UNE` and `UNZ` are written | Another value; a mark that may be a thousands separator (`1,875` against `1875.00`), with the reason; a zero in front of a code or a reference |
| `document-time` | no | The time of day of the date of the document (`DTM+137`) | Another day, any other date |
| `qualified-order` | no | The order of `DTM`, `RFF`, `MOA`, `QTY`, `PIA` and `MEA` that follow each other directly, by qualifier | Two of one qualifier swapped, one under another segment, another one just before a segment that says more about it |

`--no-rule` turns one off and `--rule` turns one on. `--ignore` leaves a place out: a segment
(`FTX`, `FTX+AAI`), an element (`UNB.7`) or a component (`DTM+2.1.2`). Nothing is taken as equal in
silence: the report lists every rule, whether it was on and how often it was used, and the JSON has
each pair of values (`absorbed`), ignored ones included.

The counts and references of each side's envelope (`UNT`, `UNE`, `UNZ`) are checked against its own
file, and a wrong one is a difference. So is a reference that one side gives twice, which a partner
takes for a duplicate and drops: within the files that are compared (`libredi pilot report` looks
across the days). The other errors of a message (a character that its character set does not have)
are listed with it, by code (`otherErrors`), and are no difference when both sides have the same
value; a text that cannot be decoded is compared by its bytes. Two messages that need more than
2,000 edits to align are paired by what their segments are, and the segments that are in another
order are differences like the others.

```text
INVOIC INV-2030-0101 (out.edi / 77001.edi): 3 differences
  segment 12 of ours, under LIN 1, only in ours: PIA+1+SUP-001:SA
  segment 18 of ours, 17 of theirs, QTY+47, under LIN 2, element 1.2: ours "1250", theirs "1205"
  segment 21 of theirs, under LIN 2, only in theirs: FTX+ZZZ+++ANOTHER
Rules on, and how often each took two values as equal: separators (1), trailing-separators (0), ...
Identical: 0, different: 1, only in ours: 0, only in theirs: 0, not readable: 0.
```

In the JSON, `messages` has for each document its `result`, its `type` and number (`document`), the
file, the reference and the parties of each side, and `differences`, each with a `kind`: `element`
(the segment, its qualifier, the line it is under, the element, the component, and on each side the
number of the segment in the message and the value), `onlyOurs` and `onlyTheirs` (a segment),
`moved` (the same segment at another place), `envelope` (a file that does not hold together) and
`writing` (how it is written, with its rule off). `otherTypes` counts the messages that `--type`
left out. The exit status is the one of `libredi compare`, and 1 when nothing was compared (without
`--allow-empty`).

## `libredi pilot day`

```text
libredi pilot day <pilot.yaml> [--date <YYYY-MM-DD>] [--json]
```

The daily comparison of the shadow pilot ([pilot exit
criteria](../../docs/pilot-exit-criteria.md#every-day-libredi-pilot-day)). For each flow of the
pilot file, the files of the day from both sides are copied into `<reports>/<date>/<flow>/`,
compared with the rules of the flow, by `libredi compare` (a flow with its `flow`, for ERP files) or
`libredi compare-edifact` (one with `edifact`, the types of its messages), and the day is summed up
in `summary.json` and `summary.md`: the counts of each flow, the rules with their reasons, and the
working days in a row without a difference. Without `--date`, the day before, in the time zone of
the pilot file. What was not compared is never identical: a working day with a flow that has nothing
to compare, an entry that is no file, or messages of a type that no flow compares is not clean until
the pilot file says why (#669); nor is a day compared before it was over, or without a flow that
joined the pilot file since, until it is compared again. The status is 0 when every flow is
identical or has nothing to compare as expected, 1 when one differs or something was not compared
without a reason, 2 on a usage error,
3 when the pilot file cannot be read or a flow could not be compared, 4 when the reports cannot be
written or another run compares the same day (`<reports>/.run-<date>/`). What the folder of a day
holds and is not a file is not compared, and counted in the summary.

Each difference of the day is also kept in `<reports>/<date>/differences.json`, with an id made from
what it is (the flow, the document, the place and both values, never a line number). A day compared
again keeps those that are gone, marked so: what was reported once has to be explained. The command
does not run on folders that are in a Git checkout, as what they hold is real.

## `libredi pilot differences`

```text
libredi pilot differences <pilot.yaml> [--all | --yaml | --json]
```

Lists the differences that the log of differences (`log` in the pilot file) does not settle, by flow
and by place, with what each lacks. Each entry of the log names the differences it explains by their
id, its category (`libredi`, `provider`, `convention`, `timing` or `open`), its reason, its author
and who agreed; `--yaml` writes the entries to fill in. A difference is settled when:

- it is gone from the comparison of its day, which has its message on both sides, and its category is
  `libredi` (fixed) or `timing`. With the files of the message taken away, it is not gone; when only
  Libredi had that message, someone other than the author has to agree that it was not to be
  written;
- or its category is `provider` or `convention`, and someone other than the author agreed (or the
  author, when `criteria.alone` of the pilot file names them).

An id changes with the values, so an entry never covers another difference than those it names. The
status is 0 when every difference is settled, 1 when some are not, 2 on a usage error, 3 when the
pilot file or the log cannot be read or is not valid, 4 when the reports cannot be.

## `libredi pilot report`

```text
libredi pilot report <pilot.yaml> [--until <YYYY-MM-DD>] [--outside] [--json]
```

Computes the six [exit criteria](../../docs/pilot-exit-criteria.md#the-criteria) from what `libredi
pilot day` recorded, the log and `criteria` of the pilot file, and says for each whether it is met,
why not, and which files of the reports folder show it. What cannot be established is not met, and a
file of evidence that cannot be read stops the command. The folders of both sides are listed again:
a file that came in after the comparison of its day, or on a day that nobody compared, is not met.
The report lists every rule that a day was compared with, and ends with what a person has to
confirm. It writes `report.md`, `report.json` and `outside.md` in `<reports>/end/`; the last one,
which `--outside` prints, has counts only, without a name, a document or a value. The status is 0
when every criterion is met, 1 while one is not, 2 on a usage error, 3 when the pilot file, the log
or a folder it names cannot be read, 4 when a report cannot be read or written.

### A rehearsal

`pnpm --filter @libredi/cli rehearse <folder> --registry <folder>` lays out a pilot of four weeks on
a fictitious business ([`src/rehearsal`](src/rehearsal)), compares every day and prints the report.
Libredi's side is made by `libredi convert` with the reference flows and by its CONTRLs. The
provider's is written by a second implementation from the business documents: it differs in every
way the rules allow, and is wrong twice (`--clean`: never). The tests run two weeks of it and check
that those two differences are found, and no other.

## `libredi flow import`

```text
libredi flow import <flow.yaml> --api <url> --partner <name> --destination <endpoint>
  [--environment <key>] [--source <endpoint>] [--acknowledgements <endpoint>] [--json]
```

The worker runs the flows the api stores, never files
([#452](https://github.com/imapanda/libredi/issues/452)). This command writes a flow file there,
through the api, with the admin token in `LIBREDI_API_TOKEN`. The file is checked first as `libredi
convert` checks it. Then:

- each mapping is found by its name, or created, and its document becomes a new draft version,
  unless a version has the same document, which is used instead;
- the flow of the same partner, direction and message in the environment (`test` by default) is
  updated, or created, with the ERP format and the envelope in its settings
  ([contracts/flow](../../contracts/flow/README.md#in-the-database)), the versions in its chain, and
  its endpoints, which must exist: `--destination` is where the worker delivers, `--source` where
  the files come from, `--acknowledgements` where the CONTRLs go. The file and the options are
  what the flow becomes: an update replaces its settings, endpoints and acknowledgement. The
  settings that a flow file cannot hold (`acceptTests`, `fileNames`), set through the api, stay, and
  the command names them.

Production is reached by promotion only: the api refuses an import there. The exit status is 0
when the flow is imported, 1 when the api refuses it or the partner or an endpoint is missing, 2 on
a usage error, 3 when the flow cannot be read, 4 on another failure.

## Tests

`pnpm --filter @libredi/cli test` runs:

- every valid and invalid sample of the [sample corpus](../../samples/edifact/README.md) through
  `inspect`: the exit status, the JSON against the `.expected.json` of the sample (interchange,
  messages, every segment and value, the offsets, what a CONTRL says), the expected issues with
  their positions, with and without the hand-written registries of the corpus written to a folder as
  `libredi registry build` would;
- the command line (each usage error, a file that cannot be read, each way a registry can be
  unusable, relative paths), the text and JSON layouts, a file cut off, an empty file, values that
  would act on a terminal (in the text, in an issue, in a file name, on standard error), a memory
  budget, and 3,000 messages written in blocks, waiting for a slow reader and giving up when it
  fails;
- the program as a process: the five exit statuses, standard input, a closed pipe and a full disk;
- `test`: the examples of `contracts/mapping`, a wrong expected value, missing and unexpected
  values, an expression that fails, a runaway expression stopped by `--timeout`, `$eval`, files that
  are not YAML or not valid mappings, the usage errors, and the program as a process;
- the three reference flows of `examples/flows`: each mapping passes its own fixtures, and each
  fixture of a flow gives its expected files byte for byte, the expected EDIFACT files being valid;
- `convert`: both directions, standard output and files, a format of two files written to a
  folder, the time of preparation by default, an invalid input or another message, a failing
  mapping, an invalid result that is not written, flow files that are not valid, the usage errors,
  and the program as a process.

The tests use only the fictitious registries of the corpus; no UN/EDIFACT directory is downloaded or
committed ([ADR 7](../../docs/adr/0007-standards-licensing.md)).
