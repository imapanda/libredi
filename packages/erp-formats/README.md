# @libredi/erp-formats

The files ERPs import and export. It writes documents (canonical documents, or what a mapping
gives) as CSV, fixed width, JSON or XML, and reads these files back into documents, following a
format configuration described in
[`contracts/erp-formats`](../../contracts/erp-formats/README.md). It knows nothing
about EDIFACT or mappings: the `translator` runs a mapping, then hands its result to a renderer,
or hands what a reader gives to a mapping.

## Use

```ts
import { loadCsvFormat, readCsv, renderCsv } from "@libredi/erp-formats";
import { parse } from "yaml";

const format = loadCsvFormat(parse(configurationText)); // throws a LayoutError listing problems
const files = renderCsv(format, [order]); // [{ name: "order-lines.csv", bytes }]
const documents = readCsv(format, { "order-lines.csv": bytes }); // one per document in the file
```

- `loadCsvFormat`, `loadFixedWidthFormat`, `loadJsonFormat` and `loadXmlFormat` check a
  configuration against its schema and the rules a schema cannot say (record types that cannot
  be told apart, overlapping paths, files that share no document field...) and fill in the
  defaults. They throw a
  `LayoutError` whose `problems` each have a JSON Pointer and a message.
- `renderCsv` and `renderFixedWidth` return one file per file of the format; `renderJson` and
  `renderXml` return the bytes of one file.
- `readCsv` and `readFixedWidth` take the bytes of each file of the format, by name, and return
  the documents. They refuse a file of more than `maxRecords` records (200,000 by default) or
  `maxDocuments` documents (no limit by default), two limits of a third argument, with a
  `TooLargeError` that a caller can tell from a file that is wrong, as for a text that is too long
  ([limits](../../contracts/erp-formats/README.md#limits)); they make a position only for
  an error, so that reading takes a time that grows with the size of the file (#703).
- `readXml` and `readJson` take a format that describes its documents (`isDescribedXml`,
  `isDescribedJson`) and the bytes of one file. XML is parsed by
  [saxes](https://github.com/lddubeau/saxes), a strict parser tested against the W3C conformance
  suite, which opens nothing and defines no entity; the JSON reader is our own, because
  `JSON.parse` changes numbers and keeps one of two properties of the same name.
- `loadFormat`, `readFiles` and `renderFiles` do the same for a format of any kind, which is what a
  flow names; `whyNotReadable` says why an XML or JSON format is written only.
- `readCsvRecords` and `readFixedWidthRecords` read one file into its records, in order, each with
  its record type and the text of its columns, without making documents of them.
- `compareFiles(format, name, ours, theirs, options)` compares two files of a CSV or fixed-width
  format record by record and column by column, after normalizing what does not change a value
  (byte order mark, line endings, padding, how the format writes numbers and dates, zeros that do
  not count, and the order of the record types given in `sortKeys`), and gives each difference with
  its lines and values. It is
  what `libredi compare` runs; `normalizeValue` is its normalization of one value. The other
  decimal mark than the column's is read as one only where it cannot be a thousands separator
  (`1.500` in a column with a decimal comma stays as written, and a difference it makes has a
  `reason`).
- Reading or writing stops at the first problem with a `FormatError`: its `message` starts with
  the position in words, and `position` holds it as data (file, line, character, byte offset,
  record type, column, place in an XML or JSON file, document and path).
- Decimal numbers stay strings from end to end and never go through floating point.

The schemas are imported, not read from disk, so a bundled service carries them.
