# Flow

A flow says how a file goes from a partner to the ERP, or back: the
[mappings](../mapping/README.md) it chains, the [ERP format](../erp-formats/README.md) on the other
side, the EDIFACT message, and, outbound, the envelope of the interchanges it writes. The format
is a YAML file described by [`flow.schema.json`](flow.schema.json) (JSON Schema 2020-12); the
reference flows of [`examples/flows`](../../examples/README.md) are its examples, and
`libredi convert` reads it.

| Key | Content |
| --- | --- |
| `formatVersion` | Always `1` for now. |
| `name`, `description` | What the flow is for. |
| `mappings` | The mapping files, in the order they run (below). |
| `format` | The ERP format file: CSV or fixed width both ways, JSON, XML and [e-invoice](../erp-formats/README.md#e-invoice) written only. |
| `message` | `agency` (default `UN`) and `associationCode` of UNH; the type and version are those of the partner mapping. |
| `envelope` | Outbound only: `syntax` (`identifier` UNOA, UNOB, UNOC or UNOW, which is also the character set, and `version` 3 or 4), `sender` and `recipient` (`id`, `qualifier`, `routingAddress`), and optionally `applicationReference`, `acknowledgementRequest`, `test`, `una`, `lineBreak`. `test` is for `libredi convert`: on the platform, the environment marks the tests (below). |
| `overrides` | Optional: what the partner changes in the directory, a list of [`contracts/overrides`](../overrides/README.md) files applied in order, such as the partner's rules, then those of this flow. |
| `fixtures` | Files a conversion reads and the files it must give, byte for byte. |
| `parties` | Optional: the parties each message must name, by environment ([below](#the-expected-parties)). |

Paths are relative to the flow file.

## The chain

`mappings` has one **partner mapping**, between the EDIFACT message and a canonical document,
and around it **ERP mappings**, between the canonical document and what the ERP format reads or
writes:

```text
inbound:  EDIFACT → partner mapping → canonical document → [ERP mappings] → format writes
outbound: format reads → [ERP mappings] → canonical document → partner mapping → EDIFACT
```

A flow is checked when it is loaded, so that one that cannot work is refused before it converts
anything:

- one partner mapping, first in an inbound flow and last in an outbound one; the ERP mappings go
  the other way, and all are about the same canonical document type;
- the ERP mapping next to the format is about the syntax of the format (`csv`, `fixed-width`...),
  and, inbound, gives every top-level property the format writes;
- an e-invoice format writes the canonical invoice itself: the partner mapping gives one, and there
  is no ERP mapping;
- with no ERP mapping, the format reads or writes the canonical document itself: every top-level
  property it names is one of that document;
- an inbound flow has no envelope, and an outbound one has one; the fixtures give the files the
  direction asks for, and outbound, the `reference` and `preparedAt` they were built with.

What a reading ERP mapping expects of the documents a format reads is not checked: an expression
can read anything.

## In the database

Flows are configuration of the api service from M3. The record of a flow (`api.flows` and
`api.flow_mappings` in the data model, draft PR #237) says the same as this file, with the
references a database has instead of paths:

| File | Record |
| --- | --- |
| the folder of the flow | the environment and the partner (`environment_id`, `partner_id`) |
| `mappings` | `flow_mappings`: a mapping version per position, in the same order |
| the partner mapping's `flow` | `direction`, `message_type`, `message_version` |
| `message.associationCode` | `association_code` |
| `format`, `envelope` | `settings` |
| `fixtures` | not stored: a version is promoted when the fixtures of its mappings pass |

The interchange reference and the time of preparation are given at each conversion in a file; in
the database they come from the numbering of the partner (`api.allocate_reference`).

The worker runs the flows of the database, never files (#452): `libredi flow import` writes a flow
file there, through the api. What it needs that a column does not say is in `settings`:

| Key | Content |
| --- | --- |
| `format` | The ERP format, as a document (the content of the format file, not its path) |
| `envelope` | Outbound: the envelope, as in the flow file (`lineBreak` is `lf` or `crlf`), without `test` |
| `message` | `{ "agency": "UN" }`: UNH 0051, `UN` when absent |
| `outputName` | The file name of a JSON or XML format, which names none; `output.json` or `output.xml` when absent. It follows the rule below |
| `fileNames` | Inbound: `per-message` (the default: the message id before the extension) or `as-configured`. Outbound: `per-message` adds the message id to the name of each interchange ([below](#the-names-of-what-goes-to-a-partner)) |
| `acceptTests` | `true` for production to take what the partner marks as a test (UNB 0035): inbound, its interchanges, as real ones; outbound, its CONTRLs for what the flow sent. By default, these files fail there with `TEST_IN_PRODUCTION` |
| `acknowledgements` | `{ "endpoint": "<name>" }`: where the CONTRLs of an inbound flow with `acknowledgement` `contrl` go; `"fileNames": "per-message"` beside it adds the message id to their names |
| `overrides` | The partner's rules, as documents (the content of the files), at most 8, in order ([below](#the-partners-rules)) |
| `parties` | The expected parties, by environment, as in the file ([below](#the-expected-parties)) |

**The names of the files** an inbound flow writes (`outputName`, or those of its CSV or fixed-width
format), with the id of the message that `fileNames` adds, must be names a delivery takes
([`transport.deliver`](../jobs/transport-deliver.schema.json), `fileName`): at most 200 bytes of
UTF-8, none of `/ \ : * ? " < > |`, no control or invisible character, no space or dot at an end, and
not a name Windows reserves. The api refuses a flow that breaks it when it is saved or promoted, with
the setting and the rule, and the worker does not run one (#637).

The worker delivers to the flow's destination endpoint, by its name, which must be one of the
connectors' (lowercase letters, digits, `.`, `_`, `-`). A message whose flow lacks what it needs
fails with `FLOW_NOT_CONFIGURED` and the reason.

**The test indicator** (UNB 0035) is not a setting: every interchange and CONTRL of the test
environment is marked as a test, and none of production is, except the CONTRL of an interchange that
was itself marked as one. The api refuses `settings.envelope.test`, `libredi flow import` leaves it
in the file, and a promotion drops the one an earlier version stored (#604).

### The names of what goes to a partner

| | In production | In test |
| --- | --- | --- |
| An interchange | `<reference>.edi` | `<reference>.test.edi` |
| A CONTRL | `<reference>.contrl.edi` | `<reference>.test.contrl.edi` |
| Where another partner's go too | `<reference>-<message id>.edi` | `<reference>-<message id>.test.edi` |

The reference is the interchange control reference (UNB 0020), numbered per partner and environment,
so two partners reach the same number. The worker adds the id of the message, by itself, when the
files of another partner go to the same endpoint: an outbound flow of another partner has the same
destination endpoint, or another partner's CONTRLs go to the same one. Counters whose prefixes keep
the numbers apart (neither starts with the other) keep the short names. What the worker cannot see
is two endpoints that reach one folder: set `fileNames` to `per-message` on their flows (#608).

## The partner's rules

`overrides` are the rules the partner changes in the directory (#711). They belong to the flow, so
they are promoted with it, and a message is checked with those its flow has when it runs. They
apply to every step that knows the directory:

- **what the partner sends** is checked with them, and the CONTRL says what that check found;
- **what is sent to the partner** is checked with them before it leaves;
- **the tree of a message**, which the mappings read or write, follows the directory, with one
  exception: where a rule lets a segment, a group or an element come several times and the directory
  only once, it is a list. A rule that asks for fewer changes no tree.

A document that does not follow its contract, or is for another directory than the flow's messages,
is refused by the api and by `libredi convert`. One that names what the directory does not have is
refused by `convert`, and fails the messages of the flow with `FLOW_NOT_CONFIGURED`: a rule that
would change nothing is a mistake.

## The expected parties

A flow may check the parties of a message against the flow's expected parties: the parties its
messages must name in NAD segments, by environment, since the test and production parties of a
partner may differ. Off unless the flow lists parties for its environment.

```yaml
parties:
  test:
    - { function: BY, identifiers: ["9520000000011"], agency: "9" }   # the buyer, by its GLN
    - { function: SU, identifiers: ["9520000000035"] }                # the supplier
    - { function: DP, identifiers: ["9520000000028"], required: false }
  production:
    - { function: BY, identifiers: ["9520000000011"], agency: "9" }
```

| Key | Content |
| --- | --- |
| `function` | The party function code of NAD (3035): `BY` buyer, `SU` supplier, `DP` delivery party, `IV` invoicee... |
| `identifiers` | The identifiers the party may have (C082 3039), such as its GLN: one of them must be the one the NAD gives |
| `agency` | The code list agency of the identifier (C082 3055), such as `9` for GS1; any when absent |
| `required` | `true` by default: a message that names no such party is refused; `false` checks only a party a message names |

Every NAD of a listed function must name one of its identifiers: a DESADV with two delivery
parties lists both under one `DP`, and a function is listed once. Each environment reads its own
list, and the promotion carries every list: write production's in test before promoting, or
production checks nothing.

The worker checks each message of an inbound file once it is valid, before mapping it, and each
message of an outbound interchange once it is built, before it takes a reference. A message that
names no required party fails with `MISSING_PARTY`; one that names a party by an identifier the
flow does not list, or without one, fails with `UNEXPECTED_PARTY`. The error says which message
and which segment, never the identifier the file gives, and the refusal is written in the audit
log (`message.parties-refused`). The api refuses a list it could not check; `libredi convert`
does not check parties.
