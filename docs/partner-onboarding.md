# Onboarding a partner

How to go from a partner's specification to a mapping that passes its tests, with the tools that
exist today, by hand or with an AI assistant. The steps after that (running the flow in a test
environment, promoting it to production, connecting the partner's transport) come with the next
milestones; this page says where each one will fit.

You need the [command line](install.md#command-line) and, for the assistant, the
[local MCP server](mcp-local.md).

## 1. Gather the specification and samples

Ask the partner for its message implementation guide (which messages, which directory such as
EANCOM D.96A, which segments and codes it uses), and for a few real files of each message: a
simple one, one with many lines, and the unusual cases the guide mentions.

- **Keep them private.** Specifications are often under a confidentiality agreement, and samples
  hold business data. Keep them in a folder outside the repository, never in Git.
- **Anonymize what you share.** Fixtures, issues and conversations with an assistant work as well
  with fictitious names, identifiers and amounts; keep the structure, which is what a mapping
  needs.

## 2. Check the samples

Build the registry of the partner's directory once, then check each sample against it:

```bash
pnpm --filter @libredi/cli libredi registry build --out ~/.local/share/libredi/registry
pnpm --filter @libredi/cli libredi inspect samples/po-0042.edi --registry ~/.local/share/libredi/registry
```

Every issue says where it is and how to fix it ([validation errors](validation-errors.md)). Sort
them:

- **The file is wrong** (a count, a cut file, a wrong character set): tell the partner; Libredi will
  refuse such files.
- **The partner differs from the directory on purpose** (a code of its own, a shorter document
  number, a segment it requires): write it in the partner's overrides, next step.

## 3. Write the partner's overrides

A [partner override](partner-overrides.md) is a small JSON document of what this partner changes:
lengths, required elements, codes added or removed, severities. Check the samples again with it:

```bash
pnpm --filter @libredi/cli libredi inspect samples/po-0042.edi \
  --registry ~/.local/share/libredi/registry --overrides partners/retailer.overrides.json
```

Stop when every sample is valid and every remaining warning is understood. Each rule of the
overrides should point to a line of the guide.

## 4. Write the mapping

A [mapping](../contracts/mapping/README.md) turns the partner's message into a canonical document
(inbound), or a canonical document into the partner's message (outbound). The
[mapping reference](mapping-reference.md) has the format on one page and a cheat sheet.

- **Fixtures first.** For each sample, write a fixture: the message as the parser reads it
  (`libredi inspect --json` shows its segments) and the canonical document it must give. One
  fixture per case of the guide: a missing optional segment, several repetitions, an unknown code.
- **One field at a time.** Run `libredi test` after each change; it shows every difference with its
  path.
- **Say where each field comes from.** `specRef` points at the section of the guide, `note` explains
  a choice, and `confidence` says how sure you are.

```bash
pnpm --filter @libredi/cli libredi test mappings/retailer-orders.mapping.yaml
```

### With an AI assistant

With the local MCP server, the assistant can inspect and validate the samples, run the mapping's
fixtures and explain any error, and edits the files with its own tools. A way to work:

1. Give it the guide (or the sections that matter) and an anonymized sample, and ask for the
   overrides first: "Validate `samples/po-0042.edi` against the D.96A registry and draft the
   overrides that make it valid, each rule with the section of the guide it comes from."
2. Ask for the mapping with fixtures: "Draft `mappings/retailer-orders.mapping.yaml` from the guide,
   with a fixture for each sample, a `specRef` on every field and `confidence: low` where the
   guide is unclear, then run its fixtures until they pass."
3. Review what it drafted: every field of `low` or `medium` confidence, every `specRef` against the
   guide, and the fixtures against the samples. A field of `low` confidence blocks promotion until
   a person raises or removes it.

The assistant reads only what the server's folders hold, and everything taken from a file reaches
it marked as data, not instructions. What it reads still goes to its model provider: read the
[privacy notes](mcp-local.md#privacy-and-partner-data) before giving it real files.

## 5. Choose the ERP side

The mapping produces a canonical document; the ERP reads a file. Describe that file once as an
[ERP format](../contracts/erp-formats/README.md) (CSV, fixed width, JSON or XML), with a mapping
from the canonical document to its rows when the ERP needs another shape. One ERP format serves
every partner whose mappings produce the same canonical document.

Then run the whole chain on the samples: a flow file names the mappings, the ERP format and the
envelope of outbound interchanges, and [`libredi convert`](../packages/cli/README.md#libredi-convert)
turns a sample into the files of the ERP, or the files of the ERP into an interchange, checked by
the validator on the EDIFACT side. The reference flows of `examples/flows` show three of them.

## Next, with the coming milestones

- **A test environment, promotion to production and the console** come with milestones 3 and 5:
  a mapping revision is promoted only when all its fixtures pass and no field is of `low`
  confidence.
- **The partner's transport** (SFTP, AS2, HTTP, email) comes with milestone 4, and **drafting from a
  specification inside Libredi** with milestone 6.
