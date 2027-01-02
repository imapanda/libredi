# Mapping reference

A one-page reference for writing and reviewing a mapping: the keys of the file, what each field
can be, what the input looks like, and a JSONata cheat sheet for EDI. The format itself, with its
rules and their reasons, is [`contracts/mapping`](../contracts/mapping/README.md); its schema is
[`mapping.schema.json`](../contracts/mapping/mapping.schema.json). Where the two pages differ, the
contract wins.

## The file

```yaml
# yaml-language-server: $schema=../mapping.schema.json
formatVersion: 1
name: ORDERS D.96A to canonical order
description: The orders of a fictitious retailer.
version: 1
flow:
  direction: inbound
  message: { syntax: edifact, type: ORDERS, version: D.96A }
  canonical: { documentType: order, schemaVersion: 1 }
lookups:
  units: { PCE: PCE, KGM: KGM }
fields:
  documentType: { expression: '"order"' }
  schemaVersion: { expression: "1" }
  documentNumber: { expression: BGM.e2 }
  lines:
    forEach: SG25
    fields:
      lineNumber: { expression: $number(LIN.e1) }
fixtures:
  - name: one line
    input: { ... }
    expected: { ... }
```

| Key | Required | Content |
| --- | --- | --- |
| `formatVersion` | yes | `1` |
| `name` | yes | What the mapping is for, 1 to 1,000 characters |
| `description` | no | More words for the reviewer |
| `version` | yes | Revision, a whole number from 1; a promoted revision is never edited |
| `flow.direction` | yes | `inbound` (message to canonical) or `outbound` (canonical to message) |
| `flow.message` | yes | `syntax` (`edifact`, `x12`, `csv`, `fixed-width`, `json`, `xml`), `type`, optional `version` |
| `flow.canonical` | yes | `documentType` (`order`, `orderResponse`, `despatchAdvice`, `invoice`, `receivingAdvice`, `orderChange`), `schemaVersion: 1` |
| `lookups` | no | Tables of string keys to string values, by name |
| `fields` | yes | The properties of the output, by name (below) |
| `fixtures` | yes | At least one: `name` (unique), `input`, `expected` |

## Fields

Each property of `fields` is one of three things:

| Kind | Keys | Gives |
| --- | --- | --- |
| Value | `expression` | The result of one JSONata expression |
| Object | `fields` | An object of the properties listed |
| Array | `forEach` and `fields` | One object per item that `forEach` selects; inside, `$` is the item |

Any field may also carry review metadata: `confidence` (`high`, `medium`, `low`; a `low` field
blocks promotion until a person reviews it), `specRef` (`source`, `location`, optional `url`) and
`note`.

What an expression can use:

| Name | Is |
| --- | --- |
| `$` | The input; inside a `forEach`, the current item |
| `$root` | The whole input, also inside a `forEach` (not `$$` or `%`) |
| `$lookups` | The lookup tables: `$lookup($lookups.units, "PCE")` |
| `$index` | Position of the current item in the innermost `forEach`, from 0 |

The rules that matter most when reading a result:

- **Nothing is left out loud.** An expression that gives nothing (a missing input, an unknown
  lookup key, `null`) leaves its property out; an object or an item left empty is left out too.
- **A `forEach` of nothing** leaves the property out, not an empty array. One value is a list of
  one.
- **To fail instead of leaving out**, write `value ?? $error("why")`: the whole document fails,
  nothing partial is kept.
- **Numbers stay text.** Canonical amounts and quantities are decimal strings (`"2.50"`): copy
  them as they are. Use `$number` only where the target is a number, such as `lineNumber`.

## The input and the output

The shape depends on the other side of the flow, and every fixture shows it.

| Syntax | Inbound input, outbound output |
| --- | --- |
| `edifact` | The message as the parser lays it out: segments by tag (`BGM`), groups by id (`SG25`), elements `e1`, `e2`..., components `c1`, `c2`...; plus `interchange` and `message` when reading. See [EDIFACT messages](../contracts/mapping/README.md#edifact-messages) |
| `csv`, `fixed-width` | `{ "rows": [...] }` or the shape the [ERP format](../contracts/erp-formats/README.md) describes: what its columns name |
| canonical | A document of [`contracts/canonical`](../contracts/canonical/README.md) (inbound output, outbound input) |

An ORDERS message, as a mapping reads it (`orders-d96a-s3-unoa-minimal.edi` of the sample
corpus, shortened):

```json
{
  "interchange": { "sender": { "id": "9520000000011", "qualifier": "14" }, "reference": "IC000001" },
  "message": { "reference": "1", "type": "ORDERS", "version": "D", "release": "96A", "agency": "UN" },
  "BGM": { "e1": { "c1": "220" }, "e2": "PO-0001", "e3": "9" },
  "DTM": [{ "e1": { "c1": "137", "c2": "20301015", "c3": "102" } }],
  "SG2": [
    { "NAD": { "e1": "BY", "e2": { "c1": "9520000000011", "c3": "9" } } },
    { "NAD": { "e1": "SU", "e2": { "c1": "9520000000035", "c3": "9" } } }
  ],
  "SG25": [
    { "LIN": { "e1": "1", "e3": { "c1": "9520000010010", "c2": "EN" } },
      "QTY": [{ "e1": { "c1": "21", "c2": "10", "c3": "PCE" } }] }
  ]
}
```

## Message types

What the reference mappings of [`examples/flows`](../examples/README.md) read and write for each
message, to start a mapping of your own from. They follow the message structure of D.96A, with
the segments and the codes that two fictitious partners use, no more: your partner's guide decides
for yours. The group numbers of another directory differ (`SG26` is the line of an ORDCHG in
D.96A, `SG27` in D.01B), so a mapping is written for one directory.

**What a mapping does not name, it does not read, and nothing says so.** Before you use one, list
the segments and the qualifiers of your partner's samples with `libredi inspect`, and compare them
with the tables below: a second price, another date or a level of packages that your partner sends
needs a field, or an `$error` that refuses it.

| Message | Canonical document | Reference flows |
| --- | --- | --- |
| ORDERS | `order` | [`orders-to-csv`](../examples/flows/orders-to-csv) |
| ORDRSP | `orderResponse` | [`ordrsp-to-csv`](../examples/flows/ordrsp-to-csv), [`csv-to-ordrsp`](../examples/flows/csv-to-ordrsp) |
| DESADV | `despatchAdvice` | [`desadv-to-csv`](../examples/flows/desadv-to-csv), [`csv-to-desadv`](../examples/flows/csv-to-desadv) |
| INVOIC | `invoice` | [`invoic-to-csv`](../examples/flows/invoic-to-csv), [`csv-to-invoic`](../examples/flows/csv-to-invoic) |
| [RECADV](#recadv-receiving-advice) | `receivingAdvice` | [`recadv-to-csv`](../examples/flows/recadv-to-csv), [`csv-to-recadv`](../examples/flows/csv-to-recadv) |
| [ORDCHG](#ordchg-order-change) | `orderChange` | [`ordchg-to-csv`](../examples/flows/ordchg-to-csv), [`csv-to-ordchg`](../examples/flows/csv-to-ordchg) |

### RECADV, receiving advice

What the receiver counted, against what was announced.

| In the message (D.96A) | In the canonical document |
| --- | --- |
| `BGM.e3` 9, 5, 1; `BGM.e2` | `documentFunction`; `documentNumber` |
| `DTM` 137, 50 | `issueDate`, `receivedDate`, in format 102: another format is refused |
| `SG1.RFF` `AAK`, `ON` | `references`: the despatch advice, the order |
| `SG4.NAD` `BY`, `SU`, `SF`, `DP` | `parties`: `buyer`, `supplier`, `shipFrom`, `shipTo` |
| `SG16.SG22.LIN`, and its `PIA` `SA` | One of `lines`; the levels (`CPS`) are not kept, and a line on several levels is refused |
| `QTY` 12, 48, 194 | `despatchedQuantity`, `receivedQuantity` (required), `acceptedQuantity` |
| `QVR` | One of `discrepancies`: its quantity, and its reason from the discrepancy code (`AC` `excess`, `AE` `notAnnounced`, `AF` `damaged`, `AG` `late`) or else from the quantity qualifier (119 `missing`, 121 `excess`, 124 `damaged`) |
| `SG26.GIN` `BX`, `BJ` | `batchNumber` (one: several are refused), `sscc`. A line without an SSCC takes those of the packages of its level (`SG17.SG18.SG20.GIN`), else of the level that holds it |

- **No accepted quantity means that all of it is accepted**: the ERP mapping writes the quantity
  received in its place, and refuses a line that is damaged, expired or of another product without
  saying how much of it is accepted.
- **An ERP file has less room than the message.** The ERP mapping refuses what its file cannot say:
  an advice that replaces or cancels an earlier one, a line in several units, a note.
- **A quantity that the table does not name is refused.** QTY 195 and 196 are received and not
  accepted, to be returned or destroyed: left unread, the whole of the line would count as accepted.
- **QVR gives no unit**: its quantity is in the unit of the quantity received. A document that has
  a discrepancy in another unit is refused on the way out.
- **Refused on the way out**: a reason without an agreed code (`expired`, `wrongProduct`, `other`),
  and a note, which RECADV D.96A has no segment for (D.01B has `FTX`).

### ORDCHG, order change

What changes in an order that was already sent, or the whole order again.

| In the message (D.96A) | In the canonical document |
| --- | --- |
| `BGM.e3` 4, 5, 1 | `changeKind`: `change`, `replacement`, `cancellation` of the whole order |
| `BGM.e2`; `DTM` 137, 2 | `documentNumber` (of the change); `issueDate`, `requestedDeliveryDate`, in format 102: another format is refused |
| `SG1.RFF` `ON`, and its `DTM` 171 | `references`: the order, with its date. Required: a change that names no order is refused |
| `SG3.NAD` `BY`, `SU`, `DP`, `IV` | `parties`: `buyer`, `supplier`, `shipTo`, `invoicee` |
| `SG8.CUX` 2 | `currency` |
| `SG26.LIN.e2` 1, 2, 3, 4 | `action` of the line of a change: `added`, `cancelled`, `changed`, `unchanged` |
| `QTY` 21, 18 | `quantity` after the change, `previousQuantity` before it |
| `SG30.PRI` `AAA`; `DTM` 2 | `unitPrice` and the quantity it is for, `requestedDeliveryDate` of the line |
| `FTX`, of the message or a line | `notes` |

- **The line number is that of the order**, so that the ERP finds what changes; an added line has a
  new one, and always a quantity.
- **What a change does not name does not change**; what a replacement does not name is no longer
  ordered. Ask your partner which of the two it sends.
- **A cancellation cancels the whole order.** One that has lines is refused: partners write it to
  cancel those lines only, which is a change with action 2.
- **Refused on the way in**: a change that changes nothing, as a whole or in a line; a replacement
  without lines; a line number given twice; a quantity the table does not name; a price for another
  unit than that of the quantity (`C509`, sixth component).
- **Refused on the way out**: a note longer than one line of `FTX` (70 characters), rather than
  cut. Refused by the ERP mapping, whose file has no column for it: an invoicee, a reference to
  something else than the order, a price for several units and a line in several units.

## JSONata cheat sheet

Each result below was computed by the runner on the message above, with
`lookups: { units: { PCE: ST } }`.

| To | Write | Gives |
| --- | --- | --- |
| Read an element | `BGM.e2` | `"PO-0001"` |
| Read a component | `BGM.e1.c1` | `"220"` |
| Pick a repetition by its qualifier | `DTM[e1.c1 = "137"].e1.c2` | `"20301015"` |
| Pick a party by its role | `SG2[NAD.e1 = "BY"].NAD.e2.c1` | `"9520000000011"` |
| Turn a `102` date into ISO 8601 | `$fromMillis($toMillis(d, "[Y0001][M01][D01]"), "[Y0001]-[M01]-[D01]")` | `"2030-10-15"` for `d` = `"20301015"`; `EXPRESSION_FAILED` for `"20301315"` |
| Read a date with the format it comes with | `$fromEdiDate(DTM[e1.c1 = "137"].e1)` | `"2030-10-15"`; nothing when there is no such `DTM` |
| Read a date and a time | `$fromEdiDate("203010150830", "203", "+02:00")` | `"2030-10-15T08:30:00+02:00"` |
| Write a canonical date in a format | `$toEdiDate("2030-10-15", "102")` | `"20301015"` |
| The same, with substrings | `$substring(d, 0, 4) & "-" & $substring(d, 4, 2) & "-" & $substring(d, 6, 2)` | `"2030-10-15"` |
| Translate a code | `$lookup($lookups.units, SG25[0].QTY[0].e1.c3)` | `"ST"` |
| A default value | `CUX[0].e1.c2 ?? "EUR"` | `"EUR"` (no CUX) |
| Fail when a value is missing | `BGM.e9 ?? $error("BGM has no element 9")` | `EXPRESSION_FAILED` |
| Always get an array | `DTM.e1.c2[]` | `["20301015"]` |
| Test that a value is there | `$exists(BGM.e4)` | `false` |
| Choose between two values | `SG2[0].NAD.e1 = "BY" ? "buyer" : "other"` | `"buyer"` |
| Count | `$count(SG25)` | `1` |
| A number, where the target is one | `$number(LIN.e1)` (in a `forEach` of `SG25`) | `1` |
| The position of an item, from 1 | `$index + 1` (in a `forEach`) | `1` |
| Read the document from an item | `$root.BGM.e2` (in a `forEach`) | `"PO-0001"` |
| An item of another list, by its number | `($n := LIN.e1; $root.SG25[LIN.e1 = $n].QTY.e1.c2)` (in a `forEach`) | `"10"` |
| What UNB and UNH say | `interchange.sender.id`, `message.type & " " & message.version & message.release` | `"9520000000011"`, `"ORDERS D96A"` |
| A decimal comma to a point | `$replace("12,50", ",", ".")` | `"12.50"` |
| A total, exact | `$decimalSum(lines.lineAmount)` (outbound) | `"144.00"` |
| A price given per 100 | `$decimalDivide("123.45", 100, 4)` | `"1.2345"` |
| An amount rounded to cents | `$decimalRound($decimalMultiply("12", "1.005"), 2)` | `"12.06"` |
| Pad with zeros | `$pad("12", -6, "0")` | `"000012"` |
| Trim and join | `$trim("  A  B ")`, `$join(SG2.NAD.e1, ",")` | `"A B"`, `"BY,SU"` |
| Build a text from values (JSONata 2.3) | `«Order {BGM.e2}»` | `"Order PO-0001"` |

Pitfalls:

- **`$sum` and arithmetic go through floating point.** `$sum(...)` of quantities gives the number
  `10`, and `0.1 + 0.2` is not `0.3`. Copy amounts from the message, and compute the others with
  `$decimalSum`, `$decimalSubtract`, `$decimalMultiply`, `$decimalDivide` and `$decimalRound`, which
  are exact and give canonical decimals
  ([functions of Libredi](../contracts/mapping/README.md#functions-of-libredi)).
- **Search a list with a plain comparison.** `$root.lines[number = $n]`, where `$n` is bound before,
  finds its item at once, however long the list: the runner has an index. So does
  `$root.packages[$n in contents.number]`, for a list inside each item. Any other condition, such
  as `[$string(number) = $n]`, `[number = $n and x]` or `$filter(...)`, is evaluated for each item,
  in some 10 µs. For each line of a document of 1,000 lines, that is a million evaluations, and a
  `TIMEOUT`.
- **A comparison is between text.** `e1.c2 = 10` is false when `c2` is `"10"`: write
  `e1.c2 = "10"`, or `$number(e1.c2) = 10`.
- **A date that does not exist fails the document.** `$toMillis` refuses `"20300231"` read with
  `[Y0001][M01][D01]`, a 13th month or a `25:00`, with a picture or without one
  (`EXPRESSION_FAILED`), where JSONata's own would move it to another day. A date in another
  layout than the picture (`"2030-10-15"` for `[Y0001][M01][D01]`) gives nothing and the field is
  left out: add `?? $error("...")` where it must be there.
- **A two-digit year (`[Y01]`) is read in the 1900s**: `"301015"` gives 15 October 1930. Read the
  century too (`[Y0001]`), or add it (`"20" & d`).
- **A hyphen or a space in a name needs backticks**: `` `order-number` ``. Without them,
  `order-number` is a subtraction and gives nothing.
- **A function without parentheses** (`$string` instead of `$string(x)`) is refused as output,
  with `EXPRESSION_FAILED`.
- **Numbers come with a point** when read from EDIFACT, whatever decimal mark the UNA string
  declares: a file whose UNA declares a comma gives `"12.50"` for `12,50`
  ([#235](https://github.com/imapanda/libredi/issues/235)). They come in the form of a canonical
  decimal: `012` gives `"12"`, `02.50` `"2.50"`, `24.` `"24"` and `.5` `"0.5"`, with no other
  digit changed ([#534](https://github.com/imapanda/libredi/issues/534)). A number whose mark nobody
  declared and that could separate thousands (`1,500`) fails the file (`AMBIGUOUS_NUMBER`), and with
  a partner rule that lets it through comes as it is written. This holds for the data elements of
  type `n` in the registry: a value of type `an`, such as a quantity in some
  directories, stays as written. They stay text: `$number()` turns them into numbers.

## What the sandbox refuses

`$eval`, `$now`, `$millis`, `$random` and `$shuffle` are not available: the result must depend on
the input alone. An expression reads its input and its lookup tables, and nothing else: no file,
no network, no environment.

A document is also stopped by limits, far above what a message needs: 1 second for all its fields, a
list of 1,000,000 items, a string of 1,000,000 characters, an output of 10,000,000 characters of
JSON and a list or an object of 20,000,000 on the way, 100 levels of nesting, 128 MiB of memory. A
mapping has at most 2,000 fields, and an expression 1,000 characters. The error names the limit,
`A list may have at most 1000000 items (limit maxSequence)`, and
[`@libredi/mapping`](../packages/mapping/README.md#what-a-run-may-cost) lists them with their codes.

The lookup tables cannot be changed by an expression: each compiled mapping reads its own frozen
copy, so a document never changes the output of the next ones
([#539](https://github.com/imapanda/libredi/issues/539)).

## The canonical document is checked on every message

What an `inbound` mapping gives must be a valid document of the type and version its
`flow.canonical` names ([contracts/canonical](../contracts/canonical/README.md#where-a-document-is-checked)).
On the fixtures, `libredi test` says so with `FIXTURE_INVALID`; on a message, the message fails with
`CANONICAL_INVALID`, the place, the rule and the schema, and the next mapping never runs. So:

- **An expression that gives nothing leaves its field out.** Where the schema needs the field, that
  is now an error of its own, and `?? $error("...")` is only worth writing for a better sentence
  (`"invoice " & number & " has no T row"`).
- **Copying a value copies its layout.** A date the ERP writes `25/10/2030` is refused as a canonical
  date: turn it into `2030-10-25` in the mapping.
- **Add the file that failed to the fixtures**, then correct the mapping: the fixtures showed the
  paths you knew.

## Checking the parties of a message

A mapping reads the parties of a message (`NAD` with its party function, `BY`, `SU`...) but does
not decide which ones are acceptable. A flow can: it checks the parties of a message against the
flow's expected parties, listed under `parties` in the flow file, by environment, with the
identifiers each party may have ([contracts/flow](../contracts/flow/README.md#the-expected-parties)).
The check runs before the mapping inbound and after it outbound, and a message whose parties do not
match fails with `MISSING_PARTY` or `UNEXPECTED_PARTY`: the mapping never sees it. Keep the
mapping free of such checks (no `$error` on a GLN), so that the list of a partner's parties lives in
one place, per environment.

## What the lint finds

JSONata gives nothing, without a word, for a name that does not exist, and a field that gives
nothing is left out: a letter wrong is an amount missing. `libredi lint <mapping>` reads a mapping
for such mistakes, which its fixtures do not have to show, and `libredi test` shows them after the
results. A rule speaks only when it is certain, from the mapping, the
[canonical schemas](../contracts/canonical/README.md), the form of the names of EDIFACT and the
fixtures: a mapping that works gets no finding. Of the names of a CSV, XML or JSON file, which only
the fixtures show, it says one thing: that one is another written differently, `orderNumber` for
`order_number`.

| Rule | The mistake | Instead |
| --- | --- | --- |
| `unknown-field` | A field that the canonical document, or an EDIFACT segment, does not have | `documentNumber`, not `documentNumberx` |
| `unknown-path` | A name that the input never has, or a code without its quotes | `BGM.e2`, not `BGM.E2`; `[e1 = "BY"]`, not `[e1 = BY]` |
| `unknown-variable` | A variable that nothing gives a value, `$$`, or a function that does not exist, in a branch that no fixture takes | `$lookups`, `$root`, `$uppercase` |
| `unknown-lookup` | A lookup table, or a key written in the expression, that is not there | The name of the table in `lookups` |
| `wrong-value` | A constant that the field does not accept, or a value of a lookup table that only this field reads | `"cancellation"`, not `"cancelled"` |
| `wrong-kind` | A text where a canonical field is a number, or a number where it is a text | `$number(LIN.e1)` for a line number, `QTY.e1.c2` as it is for a quantity |
| `never-true` | A comparison of a text with a number, or with a value the field never has | `c1 = "21"`, not `c1 = 21`; `lineNumber = 1`, not `lineNumber = "1"` |
| `always-true` | A code alone beside `or` | `e1 in ["BY", "OB"]`, not `e1 = "BY" or "OB"` |
| `date-without-picture` | `$toMillis(date)` of a `DTM` | `$fromEdiDate(DTM[e1.c1 = "137"].e1)` |
| `two-digit-year` | A picture with a year of two digits, `[Y01]`, which JSONata reads in the 1900s | `$fromEdiDate(date, "101")` |
| `text-without-value` | A text of which only the separators are left when its values are missing, `"--"` for no date: after a predicate that no segment may meet, or on fields that the schema does not require | `$d ? ... & "-" & ...` |
| `unused-lookup` | A lookup table that no expression reads | Remove it, or use it |

What no rule can know is whether a mapping drops something that matters. `libredi lint <mapping>
--unread` lists, for each fixture, the values that no expression looked at: a cancelled order booked
as new has its `BGM.e3` there, and a price per 100 its `PRI.e1.c5`. Give it the fixtures of a real
partner's variety, and read the list once.

## Testing and reviewing

- `libredi test <mapping>` runs every fixture in the sandbox and shows each difference with its
  path and the line of its expression, and, when an expression fails, what it read, what that gave
  and what to change ([CLI](../packages/cli/README.md#libredi-test), [errors of a
  mapping](validation-errors.md#errors-of-a-mapping)); the local MCP server has the same tool,
  `test_mapping` ([Local MCP server](mcp-local.md)). A fixture also fails (`FIXTURE_INVALID`)
  when its canonical side is not a valid canonical document, or when the input of an inbound
  EDIFACT mapping holds a value that is not text, which no message gives; the promotion gate
  checks the same ([fixtures](../contracts/mapping/README.md#fixtures)).
- Start the file with the `yaml-language-server` comment so that an editor checks it as you type.
- No YAML anchors or merge keys; quote lookup keys and values (`"01"`, not `01`).
- A reviewer reads every field of `medium` and `low` confidence, checks each `specRef` against the
  partner's guide, and adds a fixture for each case the guide describes (a missing optional
  segment, several repetitions, an unknown code).
