# Onboarding a partner

How to go from a partner's specification to a flow in production, with the tools that exist today,
by hand or with an AI assistant: check the samples, write the overrides and the mapping, review the
mapping in the console, put it in test, promote it, and compare with the provider during the pilot.

You need the [command line](install.md#command-line), the console (an administrator
token for steps 6 and 7) and, for the assistant, the [local MCP server](mcp-local.md).

## 1. Gather the specification and samples

Ask the partner for its message implementation guide (which messages, which directory such as
EANCOM D.96A, which segments and codes it uses), and for a few real files of each message: a
simple one, one with many lines, and the unusual cases the guide mentions.

- **Keep them private.** Specifications are often under a confidentiality agreement, and samples
  hold business data. Keep them in a folder outside the repository, never in Git.
- **Anonymize what you share.** Fixtures, issues and conversations with an assistant work as well
  with fictitious names, identifiers and amounts; keep the structure, which is what a mapping
  needs.
- **Take them in privately** (#343): with `--drafts`, the local MCP server's
  `ingest_specification` turns a PDF into text page by page on your machine (nothing is sent
  anywhere, pages without text are named so that nobody guesses them), and `ingest_samples` copies
  the samples, each with its SHA-256, into a folder only you can read. On a running instance, the
  remote MCP server's `ingest_specification` keeps the text and the samples in a test
  environment instead, behind the api's roles, for your assistant alone, until you delete them
  ([remote MCP](mcp-remote.md#a-partners-specification-and-samples)).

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

Name the documents in the flow file (`overrides: [retailer.overrides.json]`, step 6): `libredi
convert` and the worker check with them what the partner sends and what you send it, and the CONTRL
says what that check found ([the partner's rules](../contracts/flow/README.md#the-partners-rules)).
`inspect` only validates: a file can be valid by these rules and still hold what no mapping can
read, which `convert` tells ([partner overrides](partner-overrides.md)).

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
fixtures and explain any error, and edits the files with its own tools. The
server started with `--drafts <folder>` (#314) also lets it draft the mapping itself:

| Tool | What it does |
| --- | --- |
| `read_specification` | Reads the specification as text, page by page, marked as untrusted data |
| `draft_mapping` | Saves the draft with its fixtures as `<drafts>/<name>/mapping.yaml`, and a `REVIEW.md`. It refuses a draft where a field that reads the input has no `confidence`, or a `specRef` that does not cite a page of the specification |
| `run_draft_fixtures` | Runs the draft's fixtures and records the results in `REVIEW.md` |
| `draft_flow` | Saves the flow around the draft: `flow.yaml`, chaining the draft mapping to the ERP format you name, with a copy of that format. It checks the flow as `libredi convert` does and converts the samples through it, keeping the ERP files they give in `converted/` |

No tool promotes or publishes: `REVIEW.md` lists the fields of low confidence first, each with the
page it cites, then the fixtures, for the person who reviews it (next step). A way to work:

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

### From a specification to a flow in test: a walkthrough

[`examples/onboarding/fictitious-grocer`](../examples/onboarding/fictitious-grocer) has an invented
partner: a three-page guide for its ORDERS (`specification.txt`) and two sample orders. One has a
requested delivery date; the other has none, and a line sold by weight. `draft/mapping.yaml` is
what an assistant drafts from them. `services/api/src/onboarding.test.ts` runs the whole way in CI,
through the tools of the local MCP server and a running api, and checks that the flow ends ready
for a person to promote.

1. **Take the guide and the samples in**, privately: `ingest_specification` (path, and the name
   `fictitious-grocer`) and `ingest_samples` (both samples, the same name). The guide is now
   `<drafts>/sources/fictitious-grocer/fictitious-grocer.txt`: cite it as `fictitious-grocer.txt`.
2. **Read and check**: `read_specification` page by page, and `validate_edifact` on each sample
   taken in, with the registry of D.96A: both are valid.
3. **Draft the mapping**: `draft_mapping` with the name `fictitious-grocer`, the guide, and the YAML
   the assistant wrote. Every field that reads the input has a confidence and the page it comes
   from (`page 2, section 3, DTM qualifier 2`), and a fixture follows each sample.
   `run_draft_fixtures` says `2 fixtures pass`.
4. **Draft the flow**: `draft_flow` with the title, the ERP format already in use
   (`examples/flows/orders-to-csv/orders.csv.yaml` here), the samples and the registry. It writes
   `flow.yaml` and converts both samples: the CSV of each is in `converted/`, to compare with what
   the ERP expects.
5. **Review**: a person reads `REVIEW.md`. It lists each field with its confidence and page, the
   flow and its converted samples, and the fixtures.
6. **Import it into test**, with the partner and its endpoints created there first (step 7):

   ```bash
   LIBREDI_API_TOKEN=$ADMIN_TOKEN pnpm --filter @libredi/cli libredi flow import \
     ~/libredi-drafts/fictitious-grocer/flow.yaml --api http://127.0.0.1:8080/api \
     --partner 'Fictitious Grocer' --source grocer-sftp --destination erp-orders
   ```

7. **Check, then promote**: *Review and promote* in the console (or
   `POST /environments/test/flows/{id}/promotion/check`) shows that the fixtures pass, no field has
   low confidence and production has the endpoints. The promotion itself is a person's decision,
   step 7 below; no tool takes it.

## 5. Review the mapping in the console

The mapping editor of the console (*Mappings*) is made for this
review: *Open a mapping file*, the draft or your own.

- **Show only the fields with low confidence**: each one must be checked against the page its
  `specRef` cites, then raised to `medium` or `high`, or corrected. A field of `low` confidence
  blocks the promotion.
- *Edit* a field: its expression is checked as you type, with the place of an error; its
  confidence, its specification and its note are changed in the same panel. The input
  paths are completed as you type (#337).
- **The preview** runs every fixture in the browser with the code of the translator, and lists the
  differences path by path, those on a field of low confidence marked.
- *Download* the reviewed file. The console does not store mappings yet: the next step puts it in
  the test environment.

## 6. Choose the ERP side

The mapping produces a canonical document; the ERP reads a file. Describe that file once as an
[ERP format](../contracts/erp-formats/README.md) (CSV, fixed width, JSON or XML), with a mapping
from the canonical document to its rows when the ERP needs another shape. One ERP format serves
every partner whose mappings produce the same canonical document.

Then run the whole chain on the samples: a flow file names the mappings, the ERP format and the
envelope of outbound interchanges, and [`libredi
convert`](../packages/cli/README.md#libredi-convert) turns a sample into the files of the ERP, or
the files of the ERP into an interchange, checked by the validator on the EDIFACT side. The
reference flows of `examples/flows` show such chains, in both directions: orders, order responses,
despatch advices and invoices.

## 7. Put it in test, and promote it

The worker runs the flows the api stores, in each environment, never files (#452). In test:

1. **Partners**, in the console: the partner and its identifiers, among them the one its
   interchanges and its CONTRL give as sender (UNB), with its qualifier: without it, every inbound
   file of the partner is refused ([`SENDER_NOT_PARTNER`](validation-errors.md#sender_not_partner)),
   and its CONTRL too. An identifier without a qualifier takes any, so it cannot share its value
   with another partner's: give the qualifier whenever the partner has one
   ([`SENDER_AMBIGUOUS`](validation-errors.md#sender_ambiguous)).
2. **Endpoints**, in the console: how its files come and go, a secret stored sealed in the
   endpoint's *Secrets* or named, and the endpoint the worker delivers to (the ERP's folder for an
   inbound flow, the partner's for an outbound one). **That alone moves no file**: the connectors
   read `connectors.json`, where each has its entry, under the same name
   ([connectors](connectors.md#endpoints)). The flows of a partner's files may share its endpoint;
   each outbound flow needs a source of its own ([which flow a file
   runs](starting-flows.md#which-flow-a-file-runs)).
3. **Import the flow**: an administrator imports the flow file, its mappings and its ERP format
   through the api. Each mapping becomes a new version, unless one has the same document; the flow
   of the same partner and message is updated, or created. `--acknowledgements <endpoint>` sends
   the CONTRLs the partner asks for to that endpoint:

   ```bash
   LIBREDI_API_TOKEN=$ADMIN_TOKEN pnpm --filter @libredi/cli libredi flow import \
     "$PWD/flows/retailer-orders/flow.yaml" --api http://127.0.0.1:8080/api \
     --partner 'Sample Retail' --source retailer-sftp --destination erp-orders
   ```

   The ERP format and the envelope go into the flow's settings
   ([contracts/flow](../contracts/flow/README.md#in-the-database)). The console does not edit them
   yet: a flow made with *New flow* alone fails its messages with `FLOW_NOT_CONFIGURED` until the
   file is imported. Tell the partner that a file is taken whole or not at all: when one message of
   an interchange is wrong, the CONTRL rejects the whole interchange (`UCI` action 4) and names the
   message at fault, and the partner sends the interchange again, corrected
   ([worker](../services/worker/README.md#acknowledgements-contrl)). A file holds at most 10,000
   interchanges, groups and messages together
   ([`TOO_MANY_MESSAGES`](validation-errors.md#too_many_messages)).

   A changed mapping needs no command line, nor Node.js: an administrator sends the mapping file
   as it is, in YAML, as a new version, from any machine that reaches the api. The api checks it
   as it checks the JSON of the command line (the mapping contract, then its expressions), and
   answers with the version, a draft:

   ```bash
   (umask 077; rm -f .auth; read -rsp 'Admin token: ' t; printf 'Authorization: Bearer %s\n' "$t" >.auth)
   curl -s -H @.auth -H 'content-type: application/yaml' \
     --data-binary @mappings/retailer-orders.mapping.yaml \
     http://127.0.0.1:8080/api/mappings/<id>/versions      # the id: GET /api/mappings
   rm .auth
   ```

   Then the flow runs it once its chain names it: `PATCH /api/environments/test/flows/<id>` with
   its `mappings` (`[{"mappingId": "<id>", "version": <n>}]`).
4. **Test files**: put them where the partner's files come (its `in/` folder, its server, the
   mailbox), and follow them in *Messages*. A test flow runs its current
   versions, drafts included; a new version runs from the next message, without a restart.

   **A test file failed?** Fix the cause (an identifier of the partner, an endpoint, the flow or
   its mapping), then **replay** the message from its page in the console (or
   `POST /environments/test/messages/{id}/replay` with an `Idempotency-Key`): it runs again from
   its file, as a new message, with the versions its flow runs now. Sending the same file again
   does not: it is recorded as a `duplicate` of the failed message, and nothing runs. On a file
   refused for its sender (`SENDER_NOT_PARTNER`), the message's page shows the sender its
   interchanges name (UNB): add it to the partner's identifiers if it is theirs.
5. **Did another EDI provider send this partner interchanges?** Then set the numbers of its
   interchanges in production first, after the provider's last one ([numbers of the
   interchanges](console.md#numbers-of-the-interchanges)): a partner refuses a number that it has
   already, acknowledgements included.
6. **Promote**: *Review and promote* shows the differences with production, field by field, and
   runs the checks. The promotion is refused, and nothing changes, while a fixture fails or a field
   has low confidence; once it passes, its mapping versions are frozen and production runs them.
   What you promote is what the page checked: if someone changed the flow, its partner or production
   meanwhile, nothing is promoted, and the page shows what there is to review now.
   Production runs promoted versions only: a message of a flow whose chain holds a draft or a
   retired version fails with `FLOW_NOT_CONFIGURED`. A flow that sends CONTRLs is promoted once
   production has an endpoint of the name it sends them to.

**What is a test** is not in the flow: every interchange and CONTRL of the test environment is
marked as a test (UNB 0035 = 1, and `.test` in its file name), and none of production is, but the
CONTRL of an interchange that the partner marked itself. A partner with one inbox for both tells
them apart by it: check in test that it does, before you promote. The other way round, a test
interchange or CONTRL that the partner sends to production is refused (`TEST_IN_PRODUCTION`),
unless the flow takes them (`acceptTests`).

**Optional: check the parties of a message against the flow's expected parties.** When a partner's
messages must always name the same buyer, supplier or delivery party (NAD segments), list them in
the flow file under `parties`, by environment, with their identifiers (their GLN) and import it
again ([contracts/flow](../contracts/flow/README.md#the-expected-parties)). Each environment checks
its own list, which the promotion carries to production: write production's list in test before
you promote, or production checks nothing. A message that names no expected party, or another
one, fails with `MISSING_PARTY` or `UNEXPECTED_PARTY` before it is mapped (outbound: before it
leaves), with the message and the segment at fault, and an entry in the audit log. Fix the list,
or ask the partner which party is right, then replay the message.

## 8. Compare with the provider during the pilot

When Libredi runs next to the provider it replaces, compare their ERP files every day with
[`libredi compare`](../packages/cli/README.md#libredi-compare), one comparison per flow, and keep
the JSON reports:

```bash
pnpm --filter @libredi/cli libredi compare libredi/2030-10-15/ provider/2030-10-15/ \
  --flow flows/retailer-orders/flow.yaml --pair-by header.ORDER_NO --json > reports/2030-10-15.json
```

Each difference is fixed (the mapping, the overrides, the ERP format) or explained and accepted, in
writing; the [pilot exit criteria](pilot-exit-criteria.md) say when the pilot ends.

## Next

- **The partner's transport**: SFTP through the gateway, remote servers, mail and webhooks are in
  the connectors, and the console tests the connection to an endpoint (#349, #357); AS2 comes with
  milestone 8, through OpenAS2 ([ADR 13](adr/0013-as2-gateway.md)).
- **The same on a running instance**: an assistant connected to the
  [remote MCP server](mcp-remote.md#from-a-specification-to-a-flow) goes from the specification to a
  flow that runs in test, without files or a command line; a person promotes it.
