# Mapping format

A mapping is a YAML file that turns one message into one [canonical
document](../canonical/README.md), or the other way round. It is meant to be read by a person,
written by an AI assistant, tested without a partner, and run in a sandbox
([ADR 6](../../docs/adr/0006-declarative-mappings-with-jsonata.md)). Its expressions are JSONata, as
evaluated by the `jsonata` package in the catalog of `pnpm-workspace.yaml`. The format is described
by [`mapping.schema.json`](mapping.schema.json) (JSON Schema 2020-12). This page defines what a
mapping says, and how it must be read; the runner, [`@libredi/mapping`](../../packages/mapping/README.md),
executes it, and `libredi test <mapping>` runs its fixtures.

| Key | Content |
| --- | --- |
| `formatVersion` | Version of this format. Always `1` for now. |
| `name`, `description` | What the mapping is for. |
| `version` | Revision of this mapping, a whole number. A revision is promoted to production, never edited there. |
| `flow` | Direction, the message on the other side, and the canonical document. |
| `lookups` | Lookup tables, as data. |
| `fields` | What to produce: one JSONata expression per target field. |
| `fixtures` | Sample inputs with the output they must give. At least one. |

## Flow

```yaml
flow:
  direction: inbound        # the message is read and a canonical document is produced
  message: { syntax: csv, type: order-confirmation, version: "2" }
  canonical: { documentType: orderResponse, schemaVersion: 1 }
```

- `inbound` reads the message and produces the canonical document; `outbound` reads the
  canonical document and produces the message. A mapping is one-way: a partner that sends and
  receives needs two.
- `message` is whatever is on the other side: a partner message (`edifact`, `x12`) or a file of
  the ERP (`csv`, `fixed-width`, `json`, `xml`). `type` and `version` name it, for example
  `ORDERS` and `D.96A`.
- The canonical document is checked on every message, not only on the fixtures: an `inbound`
  mapping that gives an invalid one fails its message with `CANONICAL_INVALID`
  ([where a document is checked](../canonical/README.md#where-a-document-is-checked)).
- `canonical` names the document and the version of its schema, so a mapping keeps working when
  a version 2 appears.

The input and the output are JSON documents. Their shape depends on the syntax: an EDIFACT
message as below, the document an [ERP format](../erp-formats/README.md) reads or writes, and so
on. Each fixture shows it, so a mapping can be read without knowing the parser.

### EDIFACT messages

An inbound mapping of an EDIFACT message reads it, and an outbound one writes it, as JSON laid out
by the structure of the message in the registry of its directory, so that both directions agree:

```yaml
interchange: { sender: { id: "9520000000011", qualifier: "14" }, reference: IC000108, ... }
message: { reference: "1", type: ORDRSP, version: D, release: 96A, agency: UN }
BGM: { e1: { c1: "231" }, e2: ORS-0100, e3: "29" }
DTM:
  - { e1: { c1: "137", c2: "20301016", c3: "102" } }
SG3:
  - NAD: { e1: BY, e2: { c1: "9520000000011", c3: "9" } }
SG26:
  - LIN: { e1: "1", e2: "5", e3: { c1: "9520000010010", c2: EN } }
    QTY: [{ e1: { c1: "21", c2: "12", c3: PCE } }]
    SG30: [{ PRI: { e1: { c1: AAA, c2: "1.00" } } }]
UNS: { e1: S }
```

- A segment is a property named by its tag, a group by its id (`SG2`), in the object of the
  message or of the group occurrence it belongs to. A group occurrence holds its first segment
  (the trigger) under its tag, then what follows it. A tag that stands at two places of one group
  is `UNS` at the first and `UNS_2` at the second; so is a tag that comes back after the trigger
  of its group (`DTM`, then `DTM_2`).
- A segment or group that may occur more than once (`maxOccurs` above 1 in the registry) is an
  array, otherwise an object. When writing, one object is also accepted where an array is
  expected, since JSONata gives a single value for a list of one; an array where one object is
  expected writes each item, and the validation of the result reports the extra ones.
- Element n of a segment is `en`: text for a simple data element, an object of components `c1`,
  `c2`... for a composite, and an array of those when the element may repeat (syntax version 4).
  An empty element or component is left out, so nothing shifts when a value is missing.
- Values are text as written in the message, release characters removed, with one exception: a
  number (a data element of type `n` in the registry) has a point as decimal mark, whatever the
  UNA string declares, so that it goes into a canonical document as it is; when writing, it is
  written with the decimal mark of the envelope. Dates keep their EDIFACT format (`20301015` with
  format `102`). When writing, a whole number is
  accepted for text, and an empty text is left out like a missing value.
- Inbound, `interchange` (what UNB says: `syntax`, `sender`, `recipient`, `date` and `time` as
  written, `reference`, `applicationReference`, `acknowledgementRequest`, `test`) and `message`
  (the reference and the five parts of the message identifier of UNH) come with the segments. A
  value the registry has no place for (an element or component too many) stops the reading
  instead of being lost: validate the message against the registry first.
- Outbound, the envelope (UNB, UNH, UNT, UNZ) comes from the settings of the flow and is not
  written by the mapping.

## Fields

`fields` lists the properties of the output object. Each property is one of three things:

```yaml
fields:
  documentNumber:                  # a value: one JSONata expression
    expression: rows[0].confirmation_number
  parties:                         # an object: its properties in turn
    fields:
      buyer:
        fields:
          gln: { expression: rows[0].buyer_gln }
  lines:                           # an array: one object per item that forEach selects
    forEach: rows
    fields:
      lineNumber: { expression: $number(line) }
```

One expression per field: a value is never built from several partial expressions. Constants
are expressions too: `expression: '"orderResponse"'` and `expression: "1"`. What an expression
can use, besides the input:

| Name | Is |
| --- | --- |
| `$` | The input; inside a `forEach`, the current item (the innermost one when they are nested). |
| `$root` | The whole input, also inside a `forEach`. Do not use `$$` or `%`: they are not supported. |
| `$lookups` | The lookup tables: `$lookup($lookups.units, unit)` gives the value for a key. |
| `$index` | Position of the current item in the innermost `forEach`, from 0. |

### Evaluation rules

Every runner follows them. The
[reference evaluator](../../packages/contracts/src/reference-evaluator.ts) is their executable
statement and runs the fixtures of the examples in CI; it is not the runner, which also
sandboxes and limits time, depth and memory.

- A property whose expression gives nothing (a missing input, an unknown lookup key, `null`) is
  left out. A group with no property left is left out too, and so is an item of a `forEach` that
  ends up empty, so the output never contains `{}`.
- A `forEach` expression is evaluated against the enclosing `$`. What it selects is taken as a
  list: one value is a list of one item. With no item at all the property is left out, not an
  empty array.
- A leaf may give an array of values. JSONata turns an array of one into its single element, so
  write `rows.note[]` to always get an array. An array of objects is a `forEach` group.
- The properties of an object come out in the order written, and the api keeps a version as
  written. Fields named like integers (`"10"`) are the exception: JavaScript puts them first, in
  their numeric order. Fixtures compare JSON values, in which only the order of arrays counts.
- The result depends on the input alone: `$now()`, `$millis()`, `$random()`, `$shuffle()` and
  `$eval()` are not available. Pass a date in through the input if a mapping needs it.
- To refuse an unknown code instead of dropping the field, write
  `$lookup($lookups.units, unit) ?? $error("unknown unit")`. A thrown error, from `$error` or
  from a function such as `$number("")`, fails the whole document; nothing partial is kept.
- A mapping reads one document per input: whoever splits a file (the CSV reader, an interchange
  splitter) hands it one document at a time.

Canonical documents carry numbers as decimal strings (`"2.50"`), so copy them as they are and
use `$number` only where the target is a number, such as a line number.

### Functions of Libredi

Every runner adds these functions to those of JSONata, for what an EDI mapping needs and JSONata
has nothing exact for. Amounts are decimals written as text, in and out (`"12.50"`), and are
computed on exactly: nothing goes through floating point. A number is accepted too, as a JSON file
gives one, if it has at most 15 digits: more are the mark of a computation in floating point
(`0.1 + 0.2` is 0.30000000000000004), which fails.

| Function | Gives |
| --- | --- |
| `$fromEdiDate(element, offset)` | The date of a DTM element, an object with the date in `c2` and its format in `c3`, as a canonical date: `$fromEdiDate(DTM[e1.c1 = "137"].e1)` gives `"2030-10-15"`. With a text first, `$fromEdiDate("20301015", "102", offset)`, the format comes second |
| `$toEdiDate(date, format)` | A canonical date written in a format: `$toEdiDate("2030-10-15", "102")` gives `"20301015"`. A time is written as it is, without its offset |
| `$decimalSum(list)` | The sum of a list, with the most places of its items: `$decimalSum(["0.10", "0.2"])` gives `"0.30"`. The sum of an empty list is `"0"` |
| `$decimalSubtract(a, b)` | `a - b`, with the most places of the two |
| `$decimalMultiply(a, b)` | `a × b`, every place kept: `$decimalMultiply("12", "2.50")` gives `"30.00"` |
| `$decimalDivide(a, b, places)` | `a ÷ b`, rounded to a number of places: a price per 100 is `$decimalDivide(price, 100, 4)` |
| `$decimalRound(value, places)` | The value rounded, or filled with zeros, to a number of places: `"7"` to 2 places is `"7.00"` |

- **A missing value gives nothing**, as with the functions of JSONata: the field is left out. In a
  list, what is missing is not counted.
- **What cannot be read fails the document**: a date that does not exist or is not written in its
  format, a text that is not a decimal (`12,50`, `1e3`, an empty text, more than 60 characters), a
  division by zero, a number of places that is not a whole number from 0 to 20.
- **Rounding is half away from zero**, as invoices do: `0.125` is `0.13` and `-0.125` is `-0.13`.
  `$round` of JSONata rounds half to even, on a floating point number.
- **The formats of a date** are `102` (CCYYMMDD), `101` (YYMMDD), `203` (CCYYMMDDHHMM), `201`
  (YYMMDDHHMM) and `204` (CCYYMMDDHHMMSS). A year of two digits is one of 2000 to 2099. Read another
  format with `$toMillis` and a picture.
- **A date with a time needs its offset from UTC**, `"+01:00"` or `"Z"`, which a canonical moment has
  and EDIFACT does not say: without it, the document fails. Names of time zones are not read: what
  they mean changes from one release of their database to the next, and the same message must always
  give the same output.

The [reference evaluator](../../packages/contracts/src/reference-evaluator.ts) has them, written apart
from those of the runner.

## Lookup tables

```yaml
lookups:
  lineStatus: { A: accepted, C: changed, R: rejected }
```

A table maps string keys to string values. It is data, not code: it is shown in the console and
can be edited without touching an expression. Quote every key and value: YAML reads `01` as the
number 1 and `1.10` as 1.1, and the lookup would then miss. A numeric code is a string, so
convert a number first, `$lookup($lookups.codes, $string(code))`.

## Fixtures

```yaml
fixtures:
  - name: one line accepted, one changed, one rejected
    input: { rows: [ ... ] }
    expected: { documentType: orderResponse, ... }
```

Running the mapping on `input` must give exactly `expected`. A revision can be promoted to
production only when all its fixtures pass. For an inbound mapping `expected` is a canonical
document and for an outbound one `input` is; either way it must be valid against its schema.
The input of an inbound EDIFACT mapping holds text only, as the reader gives every value as a
string: a fixture comparing with an unquoted `21` would pass and never match a message. `libredi
test`, the MCP tool `test_mapping` and the promotion gate check both, and fail such a fixture
with `FIXTURE_INVALID`, after what its run gave
([#537](https://github.com/imapanda/libredi/issues/537)). Fixtures contain fictitious data only.

## Confidence and specification references

Any field may carry review metadata, optional and meant first for mappings that an AI assistant
drafts:

```yaml
unitPrice:
  fields: { amount: { expression: unit_price } }
  confidence: low                  # high, medium or low
  note: The guide does not say whether the price is net or gross.
  specRef:
    source: Sample ERP confirmation export guide, version 2
    location: Column UNIT_PRICE
```

- `confidence` says how sure the author is. The console is to show every `medium` and `low` field to
  the reviewer.
- **A field of `low` confidence blocks promotion** to production, like a failing fixture. A
  person reviews it, then raises `confidence` or removes it.
- `specRef` points at the passage of the specification that explains the field: `source` (a
  standard and its version, or an implementation guide), `location` (a section, a table or a
  segment) and an optional `url`. Point to the document; do not copy its text, which is often
  not ours to redistribute.
- `note` explains a choice to the next reader.

## Writing rules

- Start the file with `# yaml-language-server: $schema=../mapping.schema.json` (adjust the path)
  so that editors check it as you type.
- Do not use YAML anchors or merge keys (`&`, `*`, `<<`): parsers disagree on them, and repeated
  data is clearer in a fixture than a clever one.
- Quote an expression that starts with a backtick, a quote, `%` or `*`, or that contains a
  colon followed by a space, a `#` or, in flow style, a comma; or write it with `>-` over
  several lines.
- A column name with a hyphen or a space needs backticks in JSONata: `` `order-number` ``;
  without them `order-number` is a subtraction and gives nothing.
- Name the fixtures after what they show; the names are unique in a mapping.

## Checked in CI

[`mapping.test.ts`](../../packages/contracts/src/mapping.test.ts) checks that every example
passes the schema, that broken variants fail, that every expression is valid JSONata, that the
canonical side of every fixture is valid against the canonical schemas, that fixture names are
unique and that no anchors or merge keys are used, and that the reference evaluator turns every
fixture input into its expected output.

## Examples

| Example | Direction | Shows |
| --- | --- | --- |
| [`order-to-csv.mapping.yaml`](examples/order-to-csv.mapping.yaml) | outbound, canonical order to CSV rows | A reviewed mapping: `forEach`, a lookup table, `$root`, spec reference |
| [`csv-to-order-response.mapping.yaml`](examples/csv-to-order-response.mapping.yaml) | inbound, CSV rows to canonical order response | An AI draft: objects, constants, a deduced header status, a field of `low` confidence |
