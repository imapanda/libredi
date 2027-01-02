# ERP file formats

How Libredi writes the files an ERP imports, and reads the files it exports. A format is a
configuration, written in YAML or JSON and checked by a JSON Schema (2020-12), not code: an AI
assistant can draft one from the import guide of an ERP, and a person can review it. The code
that runs them is [`packages/erp-formats`](../../packages/erp-formats/README.md), and
[`packages/einvoice`](../../packages/einvoice/README.md) for the last one.
[Describing an ERP file](../../docs/erp-files.md) goes from a sample to a description, with the draft
that `libredi format propose` makes and a worked example for each kind of file.

| Format | Schema | Writes | Reads |
| --- | --- | --- | --- |
| CSV | [`csv.schema.json`](v1/csv.schema.json) | yes | yes |
| Fixed width | [`fixed-width.schema.json`](v1/fixed-width.schema.json) | yes | yes |
| JSON, JSON Lines | [`json.schema.json`](v1/json.schema.json) | yes | with `fields` or `records` |
| XML | [`xml.schema.json`](v1/xml.schema.json) | yes | with `fields` or `records` |
| [E-invoice](#e-invoice) | [`einvoice.schema.json`](v1/einvoice.schema.json) | yes | no |

[`common.schema.json`](v1/common.schema.json) holds what the formats share: encodings, line
endings, paths, columns and record types.

A format works on JSON documents: a [canonical document](../canonical/README.md), written
directly, or what a [mapping](../mapping/README.md) gives, such as `{ "rows": [...] }`. The
format does not compute anything: it says where each value goes. Renaming, lookups and
conditions belong in the mapping.

## Common rules

- **`formatVersion: 1`** and **`format`** (`csv`, `fixed-width`, `json`, `xml`, `einvoice`) start every
  configuration. The schemas of version 1 live in `v1/`; a change that breaks a configuration
  needs a version 2, as for the [canonical documents](../canonical/README.md#versioning).
- **Closed objects.** An unknown property is an error, so a misspelled option fails at once.
- **Encoding**: `utf-8` (the default), or the one that the ERP writes:

  | | |
  | --- | --- |
  | Western Europe | `windows-1252`, `iso-8859-1` (Latin-1), `iso-8859-15` (Latin-9, with the euro sign) |
  | Central Europe | `windows-1250`, `iso-8859-2` (Latin-2) |
  | Cyrillic, Greek, Turkish, Baltic | `windows-1251`; `windows-1253`, `iso-8859-7`; `windows-1254`, `iso-8859-9`; `windows-1257` |
  | DOS | `cp850`, `cp858` (with the euro sign), `cp437`, `cp852` (Central Europe) |
  | What Windows programs call Unicode | `utf-16le` |

  `bom: true` writes the byte order mark of `utf-8` or `utf-16le`; a reader accepts either with or
  without one, and refuses one in a file that the format says is in another encoding. A character
  that the encoding cannot write is an error when writing (XML writes a character reference
  instead). When reading, what does not match the encoding is an error with its byte offset: invalid
  UTF-8, a byte that the encoding does not define, a byte 0x80 to 0x9F in an ISO encoding (often the
  euro sign of a file that is in Windows-1252), a NUL character. Nothing is detected: a file in
  Windows-1252 read as `windows-1250` gives other letters, and only a person can see that.
- **Line endings**: `crlf` or `lf`, written after every line, the last one included. Readers
  accept both.
- **Paths** name a value in a document: property names joined by dots, such as
  `parties.buyer.gln`. A path never goes through an array; a record type iterates instead.
- **Errors say where.** A reader stops at the first problem and names what applies: the file,
  the line, the character (counted as people count them, an emoji is one) and the byte, the
  record type and the column. A renderer names the document, the
  record type, the column and the path of the value. Nothing is guessed, rounded or dropped
  without a word.

## CSV

```yaml
formatVersion: 1
format: csv
encoding: windows-1252
lineEnding: crlf
separator: ";"
decimalMark: ","
files:
  - name: order-lines.csv
    header: true
    records:
      - name: line
        source: rows
        columns:
          - { name: ORDER_NO, field: order_number, groupBy: true, required: true }
          - { name: QUANTITY, field: quantity, type: decimal }
          - { name: UNIT_PRICE, field: unit_price, type: decimal, scale: 2 }
```

| Key | Default | Meaning |
| --- | --- | --- |
| `separator` | `,` | One character between two values; `"\t"` for a tab. |
| `quote` | `"` | Character around a value that holds the separator, the quote or a line break; a quote inside is doubled (RFC 4180). |
| `quoting` | `minimal` | `minimal` quotes only what needs it, `all` quotes every value, `none` never quotes: a value that would need quotes is an error, and a reader takes the quote as an ordinary character. |
| `decimalMark`, `thousandsSeparator`, `sign`, `datePattern`, `twoDigitYearsFrom` | | How numbers and dates are written: see [Numbers and dates](#numbers-and-dates). |
| `trailingSeparator` | `false` | Every line ends with the separator, after its last value, the header line included. A reader refuses a line that does not. |
| `trimValues` | `false` | Spaces around a value are padding: a reader drops them, and writing a text that starts or ends with a space is an error. |
| `shortRecords`, `blankLines` | `error` | What a reader does with lines that stop early or hold nothing: see [Lines that are not as they should be](#lines-that-are-not-as-they-should-be). |
| `formulaGuard` | `quote` | Writing: what a text value that a spreadsheet would run becomes (below): `quote`, `reject` or `none`. |
| `unquoteFormulaGuard` | `false` | Reading: remove the apostrophe that `quote` wrote (below). |
| `lineEnding` | `crlf` | See above. |
| `files` | | One entry per file of a document, in order. Each has a `name`, `header` (a first line with the column names), `columnsByName` and its `records`. |

**Columns by name.** A reader expects the header line to have exactly the names of the format, in
their order. With `columnsByName: true`, it finds the columns by their names instead: in any
order, and a name that the format does not have is left out. Use it for an export of eighty columns
of which a mapping needs twelve, or whose columns move from one version of the ERP to the next. A
column that the header does not have, or has twice, is still an error.

**Formulas in cells.** The values of an ERP file come from partners: names, references, free
text. A spreadsheet runs a cell that starts with `=`, `+`, `-` or `@`, after blanks or quotes if
any, when a person opens the file (CSV injection, OWASP). The rule is about the whole value: no
formula at its start, nor after a character that a spreadsheet may split on (`,`, `;`, `|`, a tab
or a line break), whatever the separator of the file, and no tab or carriage return at its start,
after blanks or quotes either.
`formulaGuard` says what a value of a **text column** (`type: string`, not a constant) that breaks
the rule becomes:

- `quote` (the default): an apostrophe is written at each place where a formula would start, which
  a spreadsheet shows as text: `=1+1` is written `'=1+1`, and `A;=1` is written `"A;'=1"`.
  Apostrophes already there are counted: `'=x` is written `''=x`. Ordinary text may meet the rule:
  `Dock 7; -2 floors` is written `"Dock 7;' -2 floors"`.
- `reject`: the document is refused, with the file, the record, the column and the field of the
  value.
- `none`: the value is written as it is. Choose it only for an ERP that imports the file without
  a spreadsheet and needs the value unchanged.

The guard is for writing. A reader keeps every value as it is by default, because the files
Libredi reads are written by the ERP: an apostrophe there is part of the value, as in
`'s-Hertogenbosch`. For a file that Libredi wrote and reads back, `unquoteFormulaGuard: true`
removes one apostrophe at each of these places, and only there (`'=1+1` is read `=1+1`,
`'s-Hertogenbosch` stays as it is), so that writing then reading gives back the same text. Files
written by version 1.0.0-rc.1 were guarded at the start of a value only: one that held `A;'=1`
as its own text is read `A;=1`.

Decimal and integer columns are never changed (`-1.25` stays as it is), nor are constants: give a
column that holds a number the type `decimal` or `integer`, or a negative value in it will be
guarded as text.

### Record types and columns

A **record type** is one kind of line. Without `source`, it is written once per document,
from the document itself: the header of an order. With a `source`, such as `lines`, it is
written once per item of that array, and its fields are read in the item. The record types of a
file are written in their order, document after document. A `placement` is for the records that
start or end a file, or end a document: see [Control records](#control-records). A `parent` is for
those that belong to another record, and are written right after it: see
[Records inside records](#records-inside-records).

A **column** has a `name` (the header line, and the name in errors) and exactly one of:

| Key | The value is |
| --- | --- |
| `field` | At this path in the item, or in the document for a record type without source. |
| `documentField` | At this path in the document, repeated on every record of the item type, such as the order number on every line. |
| `value` | This constant, such as `H` for a header record. A reader checks it. |
| `count` | The number of records of these types, such as `[line]`: see [Control records](#control-records). |

and optionally:

| Key | Meaning |
| --- | --- |
| `type` | `string` (the default): copied as is, and the value must be a string. `decimal`: a decimal string of the document (`"2.50"`); a JSON number is refused, so no digit is lost in floating point. `integer`: a whole number, such as a line number, given as a JSON number or a string of digits, read back as a JSON number; it must fit a double exactly (up to 2^53 - 1). `date`: a date of the document in ISO 8601. |
| `scale` | Decimals only: number of decimals written. Missing zeros are added; more non-zero decimals are an error, never rounded. A reader keeps the decimals it finds, so `1.5` written with scale 2 comes back as `1.50`, the same number. |
| `impliedDecimals` | Decimals with a `scale` only: the digits without a decimal mark, the last `scale` of them being the decimals (`2.50` with scale 2 is `250`), as in amounts in cents. |
| `decimalMark`, `thousandsSeparator`, `sign`, `datePattern`, `twoDigitYearsFrom` | How this column is written, when it is not as the format says: see [Numbers and dates](#numbers-and-dates). |
| `emptyAs` | What the file holds for no value, such as `00000000` for a date or `NULL`. It is written for a missing value and read as one; an empty text is read as no value too. A value of the document that would be written the same is an error. |
| `required` | The value must be present and not empty, when writing and when reading. |
| `groupBy` | For a `field` of a record type with a source: see below. |

A missing value is written as an empty value, and an empty value is left out when reading, as
a mapping does.

### Numbers and dates

Whatever the file, a document has one way to write a number and a date: `"1234.50"`, with a point
and no zeros in front, and `"2030-10-15"`. The format says how the file writes them, for all its
columns or for one. Each key is for the columns of its type; the ones of numbers are taken from the
format by decimal columns only, and an `integer` column sets its own.

| Key | Default | Meaning |
| --- | --- | --- |
| `decimalMark` | `.` | `.` or `,`. |
| `thousandsSeparator` | none | `.`, `,`, a space, a no-break space (`"\u00a0"`), a narrow one (`"\u202f"`), `'` or `’`, between the groups of three digits: `1.234.567,50`. A reader takes a number with all its separators or none. Groups that are not of three digits, or start with a zero, are an error: with `.` between thousands, `1.50` is a number of another format, not 150. |
| `sign` | `leading` | `trailing` for `12.50-`. |
| `datePattern` | `yyyy-MM-dd` | How dates are written, such as `dd/MM/yyyy`, `yyyyMMdd` or `d.M.yyyy HH:mm`. |
| `twoDigitYearsFrom` | | For a pattern with `yy`, and needed there: the first of the hundred years that two digits stand for. With `1980`, `80` is 1980 and `79` is 2079. |

A reader also takes the other ways to write the same number: a plus sign where the minus sign would
be, zeros in front (`007,50`), and a decimal mark without digits on one side (`,50`, `12,`). Zero
has no sign: `-0,00` is read as `0.00`.

A pattern is made of `yyyy` or `yy`, `MM` or `M`, `dd` or `d`, and for a time `HH` or `H`, `mm` and
`ss`. Upper and lower case differ: `mm` is the minute. `M`, `d` and `H` are one or two digits.
Anything else that is not a letter stands for itself, and letters go between apostrophes:
`yyyy-MM-dd'T'HH:mm:ss`. A date must exist (`31/02/2030` is an error). With a time, the document
has `"2030-10-15T08:30:00"`, seconds included, the local time of the file: a mapping adds the UTC
offset that a [canonical document](../canonical/README.md) needs, and takes it off when writing,
since a pattern writes none. What the pattern cannot write, a time or an offset, is an error, never
dropped.

### Lines that are not as they should be

Readers are strict by default, because a line that differs from the others is often a file that
was cut or edited by hand. Two options accept what some tools do on every file:

| Key | Accepts |
| --- | --- |
| `shortRecords: accept` | A line that stops before its last columns, as when a tool leaves out empty values or spaces at the end. The missing columns are read as empty, so a `required` one is an error. The last line of the file may stop early only if it has a line end: without one, the file may have been cut. In fixed width, a line may not stop inside a value aligned to the right, which would have lost its last digits. |
| `blankLines: skip` | Lines that are empty, or hold nothing but separators and spaces (a tab is a character). A record whose every value is empty cannot be written then: it would be read as a blank line. |

A file may have 200,000 records, and a CSV line 10,000 values: see [Limits](#limits).

### Control records

Some files say what they hold, so that the one who reads them sees when a part is missing. A
record type without `source` and with a `placement` is written once at that place:

| `placement` | Written | Its `field` columns |
| --- | --- | --- |
| `file-start` | Once, before everything else in the file | The same in every document of the file: a different value in one of them is an error when writing. A reader gives it to each document. |
| `document-end` | Once per document, after its other records. Needs a record type that starts each document. | In the document, such as its totals. |
| `file-end` | Once, after everything else in the file | As for `file-start`. |

A `count` column holds a number of records: `count: [line]` in a record at the end of a document
is the number of its lines; in a record of the file, the number of lines in the whole file. Several
names are added up, and the record itself counts when it is named. The format writes the number,
and a reader checks it against what it read. With such records, a file that was cut is an error
and not a shorter order: the record that ends it is missing, or a count is not right. A file
without documents is written with its own records only, and not at all if one of their fields is
`required`, since no document gives it.

```yaml
records:
  - { name: start, placement: file-start, columns: [{ name: RECORD, value: A }] }
  - name: header
    columns:
      - { name: RECORD, value: H }
      - { name: ORDER_NO, field: documentNumber, required: true }
  - name: line
    source: lines
    columns:
      - { name: RECORD, value: L }
      - { name: QUANTITY, field: quantity.value, type: decimal }
  - name: total
    placement: document-end
    columns: [{ name: RECORD, value: T }, { name: LINES, count: [line] }]
  - name: end
    placement: file-end
    columns: [{ name: RECORD, value: Z }, { name: ORDERS, count: [header] }]
```

### Several record types in one file

When a file has several record types, each needs a column with a `value` at the same place, with a
different value, so that a reader can tell which record a line is: `H` and `L` in the first column,
for instance. A record type without source must come first, after the one of `file-start` if any:
it opens each document. A header line (`header: true`) is only for a file with one record type.

### Records inside records

A record type with a `parent` belongs to the record of that type before it, and not to the document:
the lines of a pallet, the batches of a line. Its `source` is a list in the item of the parent.

```yaml
records:
  - name: header
    columns:
      - { name: RECORD, value: H }
      - { name: DESPATCH_NO, field: number, required: true }
  - name: pallet
    source: pallets
    columns:
      - { name: RECORD, value: P }
      - { name: SSCC, field: sscc }
  - name: content
    parent: pallet
    source: contents
    columns:
      - { name: RECORD, value: C }
      - { name: LINE, field: line, type: integer }
      - { name: QUANTITY, field: quantity, type: decimal }
```

```csv
H;DES-0001
P;395200000000000012
C;1;40
C;2;24
P;395200000000000029
C;1;8
```

The format writes each pallet with what it holds, then the next one, and a reader gives each content
to the pallet above it: `pallets[0].contents` has two items here, and `pallets[1].contents` one. A
parent is an earlier record type of the same file, with a source, and may have a parent itself. A
record that comes before any it can belong to is an error. Without a `parent`, the contents would be
one list of the document, and nothing would say which pallet each was on: give one to every record
that depends on the line above it.

Only the place of a record says what it belongs to. Two files need another tool to group their lines
first: one with every pallet before all the contents, even if each content repeats the number of its
pallet, and one sorted in another order. Both would put the contents under the last pallet.

### Several documents in one file

A reader returns every document a file holds, one at a time, as a mapping expects them:

- **With a record type without source**, each of its records starts a new document; the
  records that follow belong to it.
- **Otherwise**, records that follow each other with the same `documentField` and `groupBy`
  values belong to one document, and a new document starts when one changes. A document whose
  records come back later in the file, after another one, is an error. Without any such
  column, the whole file is one document. A record with a `parent` starts none: its
  `documentField` must be the one of its parent's document.

### Several files per document

With several `files`, a document is spread over them: an order header file and an order lines
file, say. When reading, the parts are matched by the document fields that every file carries,
such as `documentNumber` (a `field` of the header record and a `documentField` of the line
record). The format must have one. A file whose first record type has no source must hold every
document; a file of items only holds nothing for a document without items, such as an order
without lines. Any other document found in one file but not in another is an error.

Examples: [`order-lines.csv.yaml`](v1/examples/order-lines.csv.yaml) (the rows of the
[order-to-csv mapping](../mapping/examples/order-to-csv.mapping.yaml), French conventions),
[`order-header-lines.csv.yaml`](v1/examples/order-header-lines.csv.yaml) (a canonical order
as `H` and `L` records, UTF-8 with a byte order mark),
[`order-two-files.csv.yaml`](v1/examples/order-two-files.csv.yaml) (a header file and a lines
file), [`orders-control.csv.yaml`](v1/examples/orders-control.csv.yaml) (control records, dates,
thousands separators and signs at the end) and
[`despatch-packages.csv.yaml`](v1/examples/despatch-packages.csv.yaml) (pallets, their cartons and
what is in each).

## Fixed width

```yaml
formatVersion: 1
format: fixed-width
encoding: windows-1252
lineEnding: crlf
files:
  - name: ORDERS.TXT
    records:
      - name: line
        source: lines
        columns:
          - { name: RECORD, value: "02", width: 2 }
          - { name: LINE, field: lineNumber, type: integer, width: 4, pad: "0" }
          - { name: DESCRIPTION, field: product.description, width: 30, overflow: truncate }
          - { name: PRICE, field: unitPrice.amount, type: decimal, scale: 2, impliedDecimals: true, width: 9, pad: "0" }
          - { name: FILLER, value: "", width: 5 }
```

Files, record types and columns work as for CSV (see above), without a separator, quotes or a
header line: a column has a `width` instead, and a line is exactly as long as the widths of its
record type added up. Widths count characters, not bytes: the same number in every encoding of
one byte per character, and not in UTF-8 nor UTF-16.

| Key | Default | Meaning |
| --- | --- | --- |
| `width` | | Number of characters of the column. |
| `align` | `right` for numbers, `left` otherwise | Side of the value; the padding fills the other side. |
| `pad` | a space | Character that fills the column. A pad other than a space needs `align: right`, and a number takes a space or `0` only. An empty value is always written as spaces, so that it is never read as zero; a minus sign goes before zeros of padding (`-0012.50`). |
| `overflow` | `error` | A value longer than the width is an error, or, for a string field, is cut to the width (`truncate`). |

With `sign: trailing`, the last character of the column is for the sign: `-`, or a space when the
number is positive (`00012.50-` for a negative one). `emptyAs` may be shorter than the column: it is
padded as a value is. A number with a `thousandsSeparator` is padded with spaces only.

A constant with an empty `value` is a filler: spaces, checked when reading. Record types in one
file are told apart by constants at the same place, such as `01` and `02` in the first two
characters.

The padding is not part of the value, so a string that starts or ends with the padding
character, on the side the padding fills, would lose it when read: writing it is an error. So is a
value with a line break, since a record is one line: a mapping replaces it with a space.
When reading, every line must have the exact length of its record type (or less, with
`shortRecords: accept`), and each value comes out of its padding before it is checked like a CSV
value.

Examples: [`order.fixed-width.yaml`](v1/examples/order.fixed-width.yaml) and
[`orders-control.fixed-width.yaml`](v1/examples/orders-control.fixed-width.yaml) (control records,
dates with zeros for none, and lines that may stop early).

## XML and JSON

An XML or a JSON file is a tree, and a format describes it in one of two ways:

- **With `fields` and `records`**, the format says where each value is in the file and which
  elements or arrays repeat, as the columns and record types of a CSV format do. Such a format is
  read and written. Use it for the files of an ERP.
- **Without them**, a document is written as it is, and the format is written only: see
  [Documents as they are](#documents-as-they-are).

```yaml
formatVersion: 1
format: xml
namespace: urn:example:erp:orders
wrapper: Export/Orders
root: Order
decimalMark: ","
datePattern: dd/MM/yyyy
file:
  - { path: "@version", value: "3" }
fields:
  - { path: "@number", field: documentNumber, required: true }
  - { path: Header/Date, field: issueDate, type: date }
  - { path: "Buyer/@gln", field: parties.buyer.gln }
records:
  - path: Lines/Line
    source: lines
    fields:
      - { path: "@no", field: lineNumber, type: integer, required: true }
      - { path: Quantity, field: quantity.value, type: decimal }
      - { path: "Quantity/@unit", field: quantity.unit }
```

reads and writes

```xml
<Export xmlns="urn:example:erp:orders" version="3">
  <Orders>
    <Order number="PO-0001">
      <Header>
        <Date>15/10/2030</Date>
      </Header>
      <Buyer gln="9520000000011"/>
      <Lines>
        <Line no="1">
          <Quantity unit="PCE">12,5</Quantity>
        </Line>
      </Lines>
    </Order>
  </Orders>
</Export>
```

A **field** is one value: its `path` in the file, and its `field` in the document (or in the item
of its record), or a constant `value` that a reader checks. Its `type` is the one of a CSV column,
or `boolean`; `required`, `scale`, `impliedDecimals`, `emptyAs` and the keys of
[numbers and dates](#numbers-and-dates) mean the same as there.

A **path** is names joined by slashes, from the element or the object of its record: `Header/Date`.
`.` is that element or item itself, for a list of plain values. In XML, `@name` at the end is an
attribute (YAML needs quotes around a path that starts with `@`), and a name may have a prefix. What
comes out follows the order of the description.

A **record** is an element or an array that repeats: each one is an item of the list at `source`.
Its `fields` are in the item, and it may have `records` of its own: pallets that hold lines. In XML
the last name of its path is the element that repeats (`Lines/Line`); in JSON the path is the one of
the array (`lines`).

| Key | Default | Meaning |
| --- | --- | --- |
| `file` | | Fields outside the documents, such as the sender in the envelope. They are the same in every document of the file, and a reader gives them to each. Needs a `wrapper`. |
| `rows` | | For a file whose repeated part is a row and not a document, such as the rows of a query: see below. |
| `unknown` | `error` | What a reader does with what the format does not describe. An element, an attribute or a property that nobody described is an error, so that no value is lost without a word; `ignore` leaves it out, for an export that holds much more than a mapping needs. |
| `missingValues` | `omit` | What is written for a missing value: nothing, or its place without a value (`empty` in XML: `<Date/>`; `"null"` in JSON, with its quotes in YAML). A reader takes both as no value. |
| `trimValues` | `false` | Spaces and line breaks around a text are padding, as for CSV. Around numbers and dates they never count. |

**Rows.** With `rows: { source: rows, groupBy: [order_number] }`, each `root` element, each object
of the array or each line is a row, and the fields are those of a row. Rows that follow each other
with the same `groupBy` values are one document, `{ "rows": [...] }`, as for a CSV file whose
columns have `groupBy`, so that the same mapping reads both. Without `groupBy`, the whole file is
one document. A file of rows says no more of its documents than its rows do: two documents that
follow each other with the same `groupBy` values are one to a reader, and writing a document without
rows is an error.

A format writes the fields that it names, and no others: what else a document holds is not in the
file. A missing value, an empty text and an empty list are the same thing, and are read as no value.

A reader takes the values as they come, in any order, and stops at the first problem with the line,
the byte and the place in the file: `/Export/Orders/Order/Lines/Line/@no` in XML, and a JSON Pointer
such as `/orders/0/lines/1/quantity` in JSON. An element or a property that comes twice where the
format describes one value is an error.

### XML

| Key | Default | Meaning |
| --- | --- | --- |
| `root` | | Element of each document, or of each row. |
| `wrapper` | | Element around the documents, or a path of elements (`Envelope/Body/Orders`), so that a file holds several; without it a file holds exactly one. |
| `namespace` | | Default namespace, on the outermost element: the one of every element without a prefix. An attribute without a prefix is in no namespace, as XML has it. |
| `namespaces` | | The namespace of each prefix used in the paths. A reader compares namespaces, whatever prefixes the file uses. |
| `encoding`, `bom`, `lineEnding` | `utf-8`, `false`, `lf` | See above. A character the encoding lacks is written as a character reference. A file that names another encoding than the format is refused (the usual other names are taken, such as `cp1250` or `IBM850`, and for `windows-1252` `ISO-8859-1`, which many programs on Windows give it), and so is one that names none and is in UTF-8 when the format says otherwise. |
| `declaration` | `true` | Writes `<?xml version="1.0" encoding="..."?>`; needed for any encoding but UTF-8. |
| `indent` | `2` | Spaces per level; `0` writes the document on one line. |

A file is untrusted input, and its reader is strict: XML 1.0 that is well formed, no document type
declaration (so no entity but the five of XML, and nothing read from elsewhere), 100 elements deep
and 1,000 attributes on an element at most. `xsi:nil="true"` is no value, and the other attributes
of XML Schema (`xsi:schemaLocation`) are passed over, as comments and processing instructions are.

Examples: [`despatches.xml.yaml`](v1/examples/despatches.xml.yaml) (two namespaces, pallets that hold
lines) and the format of [`xml-to-desadv`](../../examples/flows/xml-to-desadv/despatches.xml.yaml).

### JSON and JSON Lines

| Key | Default | Meaning |
| --- | --- | --- |
| `layout` | `document` | `document`: one document per file. `array`: the documents of a file in an array. `lines`: one document per line (JSON Lines). |
| `wrapper` | | With the `array` layout: where the array is in the object that is the file, such as `data/orders`. |
| `numbers` | `number` | What a `decimal` or an `integer` is in the file: a JSON number, or a text (`string`), written with `decimalMark`, `thousandsSeparator` and `sign`. A field may set its own. |
| `blankLines` | `error` | With the `lines` layout: `skip` reads on after an empty line. |
| `indent` | `2` | Spaces per level; `0` writes one line. The `lines` layout never indents. |
| `bom`, `lineEnding` | `false`, `lf` | See above. JSON is always UTF-8. |

**A number keeps its digits.** `2.50` is read as `"2.50"` and written back as `2.50`; so is a number
of thirty digits. Neither goes through floating point, where `2.50` is `2.5` and
`12345678901234567890` is `12345678901234567000`. A number with an exponent is read as the decimal it
stands for (`1.25e2` is `"125"`). A number where the format reads a text, such as an item number that
the ERP writes without quotes, is an error that says so: give the field a type.

The reader is strict (RFC 8259): no comments, no comma after the last item, no name twice in an
object, 100 objects and arrays deep at most.

Examples: [`invoice-rows.json.yaml`](v1/examples/invoice-rows.json.yaml) (JSON Lines, rows put together
into invoices) and the format of [`orders-to-json`](../../examples/flows/orders-to-json/orders.json.yaml).

### Documents as they are

Without `fields` and `records`, a format writes any document, and reads none.

**JSON** writes the values as they are, in the order of their properties (as in JavaScript, a
property whose name is a whole number, such as `"10"`, comes first): decimal strings stay strings. A
value JSON cannot hold, such as `NaN`, `-0`, `undefined`, a hole in an array or a cycle, is an
error, not silently dropped or changed.
Example: [`order.json.yaml`](v1/examples/order.json.yaml).

**XML** writes an object as an element with one child per property, in order. A string, a number or
a boolean becomes the text of an element, or an attribute:

```yaml
formatVersion: 1
format: xml
root: Order
wrapper: Orders
names: { documentNumber: Number, lines: Lines }
items: { lines: Line }
attributes: [lineNumber]
```

| Key | Meaning |
| --- | --- |
| `names` | Element or attribute name of a property, when it differs from the property name. A property whose name is not a valid XML name needs one. |
| `items` | For an array property, the element of each item: the array becomes one element holding them. Without an entry, each item is an element named after the property. |
| `attributes` | Properties written as attributes of their parent. |

`null`, an array directly inside an array, two attributes of the same name, a number that
JavaScript writes with an exponent (`1e21`; give it as a decimal string) and characters that
XML 1.0 forbids are errors.
Example: [`orders.xml.yaml`](v1/examples/orders.xml.yaml).

## E-invoice

```yaml
formatVersion: 1
format: einvoice
syntax: ubl                 # or cii
requirements: france        # en16931 by default
data:                       # what the messages lack
  operationCategory: goods
  deliveredToBuyer: true
  parties:
    - gln: "9520000000035"
      name: SAMPLE SUPPLIER SARL
      address: { street: 1 RUE FICTIVE, postalCode: "00000", city: EXEMPLEVILLE, country: FR }
      identifiers:
        - { scheme: siren, value: "000000001" }
        - { scheme: vat, value: FR00000000001 }
```

Writes a **canonical invoice** itself as an electronic invoice in a syntax of EN 16931, one XML file
per invoice: the flow has one mapping, from the INVOIC to the canonical invoice, and no ERP
mapping. Unlike the other formats it holds data: what the company knows and its messages do not
say. That data fills what an invoice lacks and never replaces what it says; a format can be shared
by several flows, or copied.

| Key | Default | Meaning |
| --- | --- | --- |
| `syntax` | | `ubl` (UBL 2.1) or `cii` (UN/CEFACT Cross Industry Invoice D16B). |
| `requirements` | `en16931` | What is checked before an invoice is written: a part of the rules of EN 16931. `france` adds data that the French tax code lists, meant for the invoice of a company established in France to another company (which is not verified). |
| `data` | | The parties with their names, addresses and company numbers, what is invoiced, where it is delivered, the codes of its units, the notes to add. |

An invoice that lacks a datum these checks ask for is not written, and the error lists every one by
code and place. [`packages/einvoice`](../../packages/einvoice/README.md) explains each key of
`data`, each check with its source, and **what is not checked**: a file that is written passes these
checks, and no more; it does not make the invoice compliant. Libredi hands the file to the endpoint
of the flow; it is not a French *plateforme agréée* and sends nothing to the tax administration.

The files are named `invoice.xml`, or `invoice-1.xml`, `invoice-2.xml`... when a message holds
several, and the worker adds the message's id. All are checked before the first is written; then
they are written and archived one at a time, and sent once the last one is. Each is a delivery of
its own: if one fails for good, send its
[dead letter](../../docs/operations.md#the-dead-letter-queue) again rather than replay the message,
which would send them all a second time.
Example: [`einvoice.yaml`](../../examples/flows/invoic-to-einvoice/einvoice.yaml) of the reference
flow.

## Limits

A reader refuses a file that goes over one of these, at the place where it does, rather than fill
the memory of the service that reads it:

| | At most |
| --- | --- |
| Records of a file | 200,000: split a larger export |
| Values of a file, empty ones left out | 3,000,000 |
| Values of a CSV line | 10,000 |
| Characters of one value, in CSV, XML and JSON | 1,048,576 |
| XML: characters of a text, a comment or a tag, as the file writes them | 4,194,304: leave larger attachments out of the export |
| XML: attributes of an element | 1,000 |
| JSON: names of an object | 10,000 |
| XML and JSON: elements, objects and arrays inside one another | 100 |

## Checked in CI

The tests of [`packages/erp-formats`](../../packages/erp-formats) load every example against its
schema, check that broken variants fail, write the canonical examples with every format, and
read the files back to the same documents, including with random documents and damaged files.
