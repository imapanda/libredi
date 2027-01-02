# Describing an ERP file

Every ERP writes and reads files of its own, and Libredi has no list of them: you describe yours,
once, in a YAML file. This page goes from a sample to a description that holds, with one worked
example for each kind of file. Every key is in the
[reference of the formats](../contracts/erp-formats/README.md).

A description says where each value is in the file and how it is written. It computes nothing: names
that change, codes to look up and totals belong to the [mapping](mapping-reference.md), which takes
what the description reads, or gives what it writes.

The examples are checked by the tests of `packages/erp-formats`: each file below is read by its
description into the documents next to it, and written from them again, byte for byte (the CSV one
without the column that it leaves out).

## From a sample to a description

1. **Take a sample** with two or three documents, and one of each case you know: a line without a
   price, a credit note, a second pallet. Replace names, prices and numbers with invented ones: the
   draft quotes some of them. If the ERP has an import guide, keep it at hand.
2. **Draft the description**:

   ```bash
   pnpm --filter @libredi/cli libredi format propose despatches.csv --output despatches.csv.yaml
   ```

   The command writes a draft, and lists every choice it made with its reason and how sure it is:
   `sure` when the sample fits one only of the forms that are tried, `likely` when it speaks for the
   choice, `guess` when it does not say. Guesses and likely choices are also comments in the draft,
   each next to what it is about.
3. **Settle each guess**, with the guide or with someone who knows the ERP, then delete its comment.
   The ones to look at twice:
   - `01/02/2030` may be the first of February or the second of January;
   - `1,500` may be one and a half or fifteen hundred;
   - a column of digits may be a code, which must keep the zeros in front, or a quantity, which may
     have decimals tomorrow;
   - a sample without an accented letter does not show its encoding, and one with accented letters
     shows it to a person only: read the letters that the draft quotes;
   - in a fixed-width file, nothing shows where a column ends next to another. The draft gives the
     spaces before a number to the number, and puts those before digits in a column that must stay
     empty (`GAP_2`), so that a value longer than those of the sample is refused and not cut in two.
     Put the widths of the guide instead;
   - a record that depends on the one above it, such as the contents of a pallet or the batch of a
     line, needs its `parent` ([records inside records](../contracts/erp-formats/README.md#records-inside-records)):
     the draft finds it when another pallet follows in the same document, and asks when no document
     of the sample has two;
   - when the numbers show two decimal marks (`12,50` here and `1.1` there), `1.500` is a guess.
4. **Name the fields** as your mapping should read them: `quantity`, not `column_7`. Mark `required`
   the values without which a document makes no sense.
5. **Try it on other files** than the sample, a month of them if you can:

   ```bash
   pnpm --filter @libredi/cli libredi format check despatches.csv.yaml exports/*.csv
   ```

   It reads each file, says where one does not follow the description, and shows what the files hold
   at each column or field: the smallest and the largest number or date, the first text. **Read
   that list.** Two amounts exchanged, a month taken for a day or a column cut too early give a file
   that reads well and is wrong, and show there only. A field without a value in any file may have
   another name in the files. With `--documents`, it writes the documents that your mapping will
   take: replace the values of your customers before you keep one.
6. **Write the flow** with your mapping ([starting flows](starting-flows.md)) and run
   `libredi convert`. It warns of a column whose path nothing fills. To check a file that Libredi
   writes against the one your ERP imports today, use `libredi compare`.

A reader is strict on purpose. When a file differs from its description, it stops with the file, the
line, the character and the column, and the message says what it found and what it expected. Each
option that accepts more (`shortRecords`, `blankLines`, `unknown: ignore`...) is yours to turn on,
because a line that differs from the others is often a file that was cut.

## CSV

Invoice lines with French conventions: a semicolon, a decimal comma, a space between thousands,
`dd/MM/yyyy`. The export has a column that nobody needs, `NOTE`, so columns are found by their names.

```csv
INVOICE;DATE;LINE;ITEM;NOTE;QUANTITY;AMOUNT
INV-0001;15/10/2030;1;SAMPLE BISCUITS;;12;1 250,00
INV-0001;15/10/2030;2;"SAMPLE JUICE; 1L";fragile;2,5;6,25
INV-0002;16/10/2030;1;SAMPLE COFFEE;;6;72,00
```

```yaml
formatVersion: 1
format: csv
encoding: utf-8
lineEnding: lf
separator: ";"
decimalMark: ","
thousandsSeparator: " "
datePattern: dd/MM/yyyy
files:
  - name: invoices.csv
    header: true
    columnsByName: true
    records:
      - name: row
        source: rows
        columns:
          - { name: INVOICE, field: invoice, groupBy: true, required: true }
          - { name: DATE, field: date, type: date, required: true }
          - { name: LINE, field: line, type: integer, required: true }
          - { name: ITEM, field: item }
          - { name: QUANTITY, field: quantity, type: decimal, required: true }
          - { name: AMOUNT, field: amount, type: decimal, scale: 2, required: true }
```

Rows that follow each other with the same `INVOICE` are one document (`groupBy`), so this file has
two:

```json
[
  {
    "rows": [
      { "invoice": "INV-0001", "date": "2030-10-15", "line": 1, "item": "SAMPLE BISCUITS", "quantity": "12", "amount": "1250.00" },
      { "invoice": "INV-0001", "date": "2030-10-15", "line": 2, "item": "SAMPLE JUICE; 1L", "quantity": "2.5", "amount": "6.25" }
    ]
  },
  {
    "rows": [
      { "invoice": "INV-0002", "date": "2030-10-16", "line": 1, "item": "SAMPLE COFFEE", "quantity": "6", "amount": "72.00" }
    ]
  }
]
```

Numbers with decimals and dates are always the same in a document, whatever the file: a point, no
thousands separator, `yyyy-MM-dd`. They are texts, so that no digit is lost.

## Fixed width

Orders in records of two kinds, told apart by their first two characters, and a last record that
counts them: a file that was cut is an error, not a shorter order. Dates are `yyyyMMdd`, with zeros
for no date; quantities have three decimals that the file does not mark.

```text
01PO-0001   2030101520301022
020001SAMPLE BISCUITS     000012000
020002SAMPLE JUICE 1L     000002500
01PO-0002   2030101600000000
020001SAMPLE COFFEE       000006000
9900020003
```

```yaml
formatVersion: 1
format: fixed-width
encoding: windows-1252
lineEnding: lf
datePattern: yyyyMMdd
files:
  - name: ORDERS.TXT
    records:
      - name: order
        columns:
          - { name: RECORD, value: "01", width: 2 }
          - { name: NUMBER, field: number, width: 10, required: true }
          - { name: ORDERED, field: orderedOn, type: date, width: 8, required: true }
          - { name: DELIVERY, field: deliverOn, type: date, width: 8, emptyAs: "00000000" }
      - name: line
        source: lines
        columns:
          - { name: RECORD, value: "02", width: 2 }
          - { name: LINE, field: line, type: integer, width: 4, pad: "0", required: true }
          - { name: ITEM, field: item, width: 20 }
          - name: QUANTITY
            field: quantity
            type: decimal
            scale: 3
            impliedDecimals: true
            width: 9
            pad: "0"
            required: true
      - name: end
        placement: file-end
        columns:
          - { name: RECORD, value: "99", width: 2 }
          - { name: ORDERS, count: [order], width: 4, pad: "0" }
          - { name: LINES, count: [line], width: 4, pad: "0" }
```

```json
[
  {
    "number": "PO-0001",
    "orderedOn": "2030-10-15",
    "deliverOn": "2030-10-22",
    "lines": [
      { "line": 1, "item": "SAMPLE BISCUITS", "quantity": "12.000" },
      { "line": 2, "item": "SAMPLE JUICE 1L", "quantity": "2.500" }
    ]
  },
  {
    "number": "PO-0002",
    "orderedOn": "2030-10-16",
    "lines": [{ "line": 1, "item": "SAMPLE COFFEE", "quantity": "6.000" }]
  }
]
```

The same `placement` and `count` work in a CSV file that mixes records (`H`, `L`, `T`).

## XML

Despatches whose pallets hold their own lines. A path goes from element to element with slashes, and
ends with `@` and a name for an attribute; YAML needs quotes around one that starts with `@`.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<Export xmlns="urn:example:erp" version="2">
  <Despatches>
    <Despatch number="DES-0001">
      <ShippedOn>2030-10-20</ShippedOn>
      <Pallets>
        <Pallet sscc="395200000000000012">
          <Content line="1">
            <Quantity unit="PCE">40</Quantity>
          </Content>
          <Content line="2">
            <Quantity unit="KGM">2.50</Quantity>
          </Content>
        </Pallet>
      </Pallets>
    </Despatch>
  </Despatches>
</Export>
```

```yaml
formatVersion: 1
format: xml
namespace: urn:example:erp
wrapper: Export/Despatches
root: Despatch
file:
  - { path: "@version", value: "2" }
fields:
  - { path: "@number", field: number, required: true }
  - { path: ShippedOn, field: shippedOn, type: date, required: true }
records:
  - path: Pallets/Pallet
    source: pallets
    fields:
      - { path: "@sscc", field: sscc, required: true }
    records:
      - path: Content
        source: contents
        fields:
          - { path: "@line", field: line, type: integer, required: true }
          - { path: Quantity, field: quantity, type: decimal, required: true }
          - { path: "Quantity/@unit", field: unit }
```

```json
[
  {
    "number": "DES-0001",
    "shippedOn": "2030-10-20",
    "pallets": [
      {
        "sscc": "395200000000000012",
        "contents": [
          { "line": 1, "quantity": "40", "unit": "PCE" },
          { "line": 2, "quantity": "2.50", "unit": "KGM" }
        ]
      }
    ]
  }
]
```

An element that the description does not name is an error. An export usually holds more than you need:
`unknown: ignore` leaves the rest out.

## JSON and JSON Lines

The rows of a query, one JSON object on each line. Without `layout: lines`, the same description reads
a file that is one array (`layout: array`) or one document.

```jsonl
{"invoice":"INV-0001","date":"2030-10-15","line":1,"quantity":12,"price":2.50,"paid":false}
{"invoice":"INV-0001","date":"2030-10-15","line":2,"quantity":0.125,"price":10.00,"paid":false}
{"invoice":"INV-0002","date":"2030-10-16","line":1,"quantity":6,"price":1.00,"paid":true}
```

```yaml
formatVersion: 1
format: json
layout: lines
rows: { source: rows, groupBy: [invoice] }
fields:
  - { path: invoice, field: invoice, required: true }
  - { path: date, field: date, type: date, required: true }
  - { path: line, field: line, type: integer, required: true }
  - { path: quantity, field: quantity, type: decimal, required: true }
  - { path: price, field: price, type: decimal }
  - { path: paid, field: paid, type: boolean }
```

```json
[
  {
    "rows": [
      { "invoice": "INV-0001", "date": "2030-10-15", "line": 1, "quantity": "12", "price": "2.50", "paid": false },
      { "invoice": "INV-0001", "date": "2030-10-15", "line": 2, "quantity": "0.125", "price": "10.00", "paid": false }
    ]
  },
  {
    "rows": [
      { "invoice": "INV-0002", "date": "2030-10-16", "line": 1, "quantity": "6", "price": "1.00", "paid": true }
    ]
  }
]
```

`2.50` keeps its zero: the numbers of a JSON file are read and written digit by digit. The documents
have the shape of the CSV example above, so the same mapping could read both.

## When the description does not fit

| What you see | What it is | What to do |
| --- | --- | --- |
| `has 8 values, record type row has 7 columns` | Every line ends with the separator, or a column was added | `trailingSeparator: true`, or `columnsByName: true` with a header line |
| `"1,250.00" is not a decimal number with "," as decimal mark` | The export follows other conventions than the sample | Ask for one export setting; a format has one way to write numbers |
| `byte 0x80 is not a character in iso-8859-1` | The file is in Windows-1252, where that byte is the euro sign | `encoding: windows-1252` |
| Names come out with other letters (`³osoœ` for `łosoś`) | The file is in the encoding of another region | The one of its country, such as `windows-1250` in Poland ([encodings](../contracts/erp-formats/README.md#common-rules)) |
| `the header has "Export 2030" where the format expects "INVOICE"` | The export starts with a title or the date of the report | Take it out of the export: a format has no place for lines of prose |
| `is missing at the end of the file, which may be incomplete` | The last record is not there: the file was sent before it was whole, or cut | Nothing in the description: find out why |
| `is not described by the format` | An element or a property that the description does not name | Describe it, or `unknown: ignore` |
| `a file may have 200000 records` | One file for a whole year | Export by period |

A file that the formats cannot describe is worth an
[issue](https://github.com/imapanda/libredi/issues) with an invented sample: the formats grow by
general options, never by the name of an ERP.
