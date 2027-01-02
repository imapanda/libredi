# @libredi/x12

The ANSI X12 engine of Libredi. It reads, checks and writes the **envelope** of an X12 file:
interchanges (ISA to IEA), groups (GS to GE) and transaction sets (ST to SE), with any delimiters.
With a schema **you** supply, it also checks what the transaction sets hold, reads and writes them
as JSON documents for the mappings, and writes the functional acknowledgement of a file. The file is
in memory, up to 2 GiB; reading and checking it takes the memory of one segment more, whatever its
size. Every function runs to its end without a pause: in a service, read a large file in a worker
thread (2 GiB take several seconds).

**It knows no transaction set.** The X12 standard is copyrighted, and passing on its transaction
sets, its dictionaries of segments and elements or its code lists needs a licence. None of them is
here, nor in the samples: the engine holds the syntax of the envelope, described in our own words,
and what a transaction set holds comes from a [schema](../../contracts/x12-schema/README.md) the
user writes ([ADR 7](../../docs/adr/0007-standards-licensing.md)). [X12 with your own
schemas](../../docs/x12.md) shows all of it from the command line. No service uses this package yet
([#179](https://github.com/imapanda/libredi/issues/179)).

Like the other packages it is private to the monorepo and exports its TypeScript source. The engine
has no dependency; only `@libredi/x12/schema`, which loads a schema, has one (Ajv). Its shape is the
one of [`@libredi/edifact`](../edifact/README.md): bytes in, a stream
out, one validator whose issues have the same fields.

## Read

```ts
import { readSegments, readTransactionSets } from "@libredi/x12";

for (const set of readTransactionSets(bytes)) {
  set.st.text(1); // the kind of transaction set, as ST says it
  set.gs?.text(8); // the version, as its group says it
  set.interchange.header.sender; // what ISA says, without the spaces that fill it
  for (const segment of set.segments) {
    segment.tag; // "QLN"
    segment.text(4); // element 4, or undefined
    segment.text(4, 2); // its second component
    segment.element(4)?.repetitions; // a list of components for each repetition
  }
}

for (const segment of readSegments(bytes)) {
  // every segment of the file, ISA and IEA among them, one at a time
}
```

- **The delimiters come from ISA**, the one segment with fixed widths: the character after its tag
  separates elements, its sixteenth element is the component separator, the character after that
  ends the segment, and its eleventh is the repetition separator, unless it is a letter, a digit or
  a space, as in older versions, and then there is none. Punctuation marks and ASCII control
  characters can be delimiters; a line break can only end a segment. Each interchange of a file has
  its own.
- **X12 has no escape character.** A delimiter in the file is always a delimiter, which is why a
  segment is found by looking for the next terminator, and its elements only when they are asked
  for.
- **The elements of ISA are never cut**, as two of them hold a separator. A delimiter in any other
  of its values is refused: a reader that goes by the delimiters and not by the widths would find
  other segments in the same file.
- **Skipped**: CR and LF between segments, a UTF-8 byte order mark at the start and, after the last
  segment, spaces, tabs, NUL bytes and 0x1A up to the end of the file.
- **The encoding** is not in the file, so it is an option: `utf-8` (default) or `iso-8859-1`. UTF-8
  is the default because it notices a mistake, where ISO 8859-1 gives wrong text without a word.
- **The structure is not judged** here: a transaction set without SE ends at the next envelope
  segment, one outside a group has no `gs`, and **`readTransactionSets` passes over any segment that
  is in no transaction set**. The validator reports all of these: validate a file before you take
  its transaction sets for the whole of it.
- **Positions**: segments count from 1 in their interchange (ISA is 1), elements and components from
  1; `start` and `end` are bytes of the input, and `interchange.locate(offset)` gives line and
  column.

When the reader cannot go on it throws an `X12ReadError`, after everything before the problem has
been given. It has a `code`, a `detail`, and the `offset`, `line`, `column`, `segment`, `tag` and
`element` of the problem. The codes are those of the
[validator](../../docs/x12-validation-errors.md#file-integrity), and three of their own:

| Code | When |
| --- | --- |
| `TRANSACTION_SET_TOO_LARGE` | The list of segments of one transaction set needs more than `memoryBudget` (64 MiB, which is 8 million segments). |
| `NOT_TEXT` | A value of a file read as data is not text in its encoding. Written back, it would be another value: read such a file with `values: "bytes"`. |
| `TOO_MANY_VALUES` | A file read as data has more than `maxValues` elements and components (1,000,000). |

`maxSegmentBytes` (256 KiB) limits one segment: a file that does not use the terminator its ISA
declares would otherwise be one segment as long as the file. An input of 2 GiB or more is refused
with a `RangeError`, by every function: offsets are signed 32-bit integers.

**Not supported**: segments that carry binary data, whose length is in the element before it. Such
data can hold any byte, the terminator too, which cuts the segment; the validator then reports what
follows as tags that are not valid. The security envelope is not read either: its segments are
reported as out of place.

## Validate

```ts
import { formatIssue, validate } from "@libredi/x12";

const report = validate(bytes);
report.valid; // no error was found
for (const issue of report.issues) {
  console.log(formatIssue(issue));
  // error SE_COUNT_MISMATCH at line 9, column 4 (segment 9 SE, element 1)
  //   SE01 gives the number of segments as 8, but the transaction set has 7 (ST and SE included).
  //   Hint: Count the segments from ST to SE inclusive and write that number in the first element of SE.
}
```

It reads the file once, a segment at a time, and never throws for a problem in the file: one that
stops the reader ends the check with an issue (`complete` is then false). It checks the layout of
ISA, the tags and the characters, the data the envelope segments must have and its form, that every
ISA, GS and ST is closed, and the counts and control numbers of SE, GE and IEA. One cause gives one
issue. **[X12 validation errors](../../docs/x12-validation-errors.md)** lists the codes, with what
each means and what to do; the page is written from `ISSUE_CATALOGUE`, and a test keeps them in
step.

- The control numbers of groups and interchanges are compared as numbers (`1` is `000000001`), those
  of transaction sets as written. One used twice in its group or interchange is a warning.
- `valid` means that the file can be read and that its envelopes are well formed, and its
  transaction sets too when there are schemas. Whether the qualifiers, the versions and the flags of
  ISA and GS are the ones you expect is for you to check: their codes belong to the standard.
- `complete` is false when a problem stopped the check, and `stoppedBy` is that problem: one tag
  that is not valid, and nothing after it has been checked.
- `maxIssues` (1,000) is how many issues are kept; all are counted. An issue has the `interchange`
  of the file it is in, from 0, and its `position` counts within that.

### With your schemas

```ts
import { validate } from "@libredi/x12";
import { loadSchema } from "@libredi/x12/schema";

// The document is plain data: read your YAML or JSON file with the parser you have.
const schema = loadSchema(document); // throws an X12SchemaError that lists all its `problems`
const report = validate(bytes, { schemas: [schema] });
```

The [format of a schema](../../contracts/x12-schema/README.md) has its own page, with an invented
example. Each transaction set is checked against the first schema that has the version of its group
and its type: the segments and loops, their order and their number, and for every element whether it
must be there, its repetitions, its type, its length, its code and the rules between elements. An
element is named in the messages by the name your schema gives it.

- **A transaction set that no schema describes is a warning**, `TRANSACTION_SET_NOT_CHECKED`, so
  `valid` does not say that everything was checked. Compare `checkedCount` with
  `transactionSetCount` when it matters.
- **Two schemas that describe the same transaction set in the same version** are no error: the first
  one is used.
- The transaction sets are checked a segment at a time, and nothing is read ahead. Each segment goes
  to the first place it fits; the contract says what that means for a segment that has several.
- `{ summary: true }` adds `interchanges` to the report: what was found in each interchange, group
  and transaction set. It holds 10,000 interchanges and 100,000 groups and transaction sets at most;
  `summaryComplete` is false for a file with more.

## Acknowledge

```ts
import { acknowledge } from "@libredi/x12";

const { complete, interchanges } = acknowledge(bytes, {
  schemas: [schema],
  layout: schema.document.acknowledgement!, // a schema need not have one
  agreement: {
    authorization: { qualifier: "Q0" },
    password: { qualifier: "Q0" },
    acknowledgementRequest: "Q",
  },
  controlNumber: (level) => next(level), // "interchange" or "group", from your own numbering
  notChecked: "reject", // a transaction set that no schema describes: "accept" or "reject"
});
for (const { outcome, bytes, notAnswered, problem } of interchanges) {
  // outcome: "accepted", "partlyAccepted" or "rejected"
  // bytes: the answer, an interchange of its own, or null, and then notAnswered says why
}
```

Each interchange gets an answer that goes back to its sender, with the same delimiters and one
acknowledgement for each group. **Which segments and codes say it is part of the standard, so they
come from the `acknowledgement` of your schema**, as templates filled with what the validation
found.

- **A transaction set with an error is rejected, a warning rejects nothing.** An error of a group or
  of its interchange (a count, a control number, a file that is cut) rejects every transaction set
  in it, and `group.error` tells why. `rejected: true` rejects a file that your own system did not
  take.
- **`notChecked` has no default.** A partner takes "accepted" for "somebody looked at it", and
  nobody did when no schema describes the transaction set: say which of the two you want.
- **Look at `complete`.** It is false when not every interchange of the file is in `interchanges`:
  one whose ISA cannot be read (`stoppedBy` says why) has no sender to answer, and neither has what
  comes after it.
- **Acknowledgements are never acknowledged**, or two gateways would answer each other for ever.
  They are the groups whose type is the `group` of the layout.
- **No answer**: `bytes` is null, and `notAnswered` is one of the reasons below. Each group has its
  own `notAnswered`, as an answer can leave out one group and name the others.
- **The partner's values are quoted as they are**, but for a character that cannot stand in an
  answer, which becomes `?`: a control character, one that turns the text around, or a delimiter.
- **The answer is checked as an envelope, not against a schema.** When you write a layout, validate
  a few answers against a schema of the acknowledgement itself.

| `notAnswered` | When |
| --- | --- |
| `no_group` | The interchange holds no group. |
| `is_acknowledgement` | It holds acknowledgements only. |
| `incomplete_group` | The group lacks its number, or an agency or a version that the layout does not give either. |
| `too_large` | It has more groups and transaction sets than a summary holds, or its answer would have more than 300,000 segments and elements, or 16 MiB. |
| `not_writable` | The answer could not be read by the partner; `problem` says what is wrong with it. |

- **Control numbers from a database** cannot be asked for in the middle of a call. Validate with
  `{ summary: true }`, take one number for the interchange and one for each of its groups, then call
  `acknowledgeInterchange(summary, options)` for each of `report.interchanges`.

## Documents for the mappings

```ts
import { buildInterchange, readDocument, readTransactionSets } from "@libredi/x12";

for (const set of readTransactionSets(bytes)) {
  const document = readDocument(set, [schema]); // the input of a mapping
}

const bytes = buildInterchange({
  sender: { qualifier: "QA", id: "SAMPLEBUYER" },
  receiver: { qualifier: "QB", id: "SAMPLESELLER" },
  preparedAt: new Date(),
  version: "00000",
  controlNumber: "42",
  usage: "Q",
  agreement, // as for an acknowledgement
  schemas: [schema],
  groups: [
    {
      sender: "BUYERAPP",
      receiver: "SELLERAPP",
      controlNumber: "7",
      agency: "Q",
      version: "Q00100",
      transactionSets: [{ type: "Q50", controlNumber: "0001", document }], // what a mapping gave
    },
  ],
});
```

The layout of a document is in the [mapping
format](../../contracts/mapping/README.md#x12-transaction-sets). A document that is written and read
again is the same document. The file is the same but for what says nothing: zeros in front of a
number, empty repetitions, and spaces and separators with nothing after them.

- **Validate before you read, and after you write.** `readDocument` refuses a segment or a value
  that the schema has no place for. `buildInterchange` refuses a property that the schema does not
  have, and more occurrences than it allows. Neither checks lengths, codes or what is required. A
  `DocumentError` has a `code`, and when a document is written the `path` in it, such as
  `line[2].QLN.e4.c2`.
- **A number has one form in a document**, whatever the file does: no zero in front, and a point
  where the schema implies one. It is written back with the decimals and the least length the schema
  asks for, and is refused rather than rounded.
- A transaction set of more than 500,000 segments, elements and components is refused (`TOO_LARGE`):
  that many take about 20 MB of memory, and 5 MB as JSON. `maxValues` raises the limit.
- The counts of SE, GE and IEA are counted. The control numbers are yours to give, and none is
  checked against the ones you used before.

## Write

```ts
import { readInterchanges, serialize, serializeData } from "@libredi/x12";

serialize(set); // the bytes of a transaction set, or of a segment, as they were read

const [data] = readInterchanges(bytes); // a file as plain data, one item for each interchange
serializeData(data); // ... and back: the same bytes, when its line breaks are all alike

serializeData({
  segments: [
    { tag: "ISA", elements: ["Q0", "", "Q0", "", "QA", "SENDER", "QB", "RECEIVER", "301015", "0830",
      "", "00000", "1", "Q", "Q", ""] },
    { tag: "QTX", elements: ["A", ["B", "C"], { repetitions: [["D"], ["E"]] }, ""] },
    { tag: "IEA", elements: ["0", "000000001"] },
  ],
  lineBreak: "\n",
});
```

- An element is a value, a list of components, or `{ repetitions }` with one list for each. Every
  one is written, trailing empty ones included. Values are text, which is encoded, or bytes.
- **ISA is filled to its widths**, with zeros in front of the control number and spaces behind the
  rest, and declares `delimiters` whatever its data says.
- **A value that holds a delimiter is refused** (`DELIMITER_IN_VALUE`): it cannot be escaped, and is
  never changed in silence. Change the value or use other delimiters, the control characters 0x1C to
  0x1F for instance, if the partner accepts them.
- Counts and control numbers are written as given: `validate` checks them.

An `X12WriteError` has a `code` (`X12WriteErrorCode` lists them) and the `position` of the data at
fault.

## Tests

`pnpm --filter @libredi/x12 test` runs the examples of each rule, and:

- the [sample corpus](../../samples/x12/README.md), fictitious files whose expected results were
  written without this package: read, validated, written back byte for byte, and cut at every byte;
- [fast-check](https://fast-check.dev) properties on interchanges written from a model, with any
  delimiters, line breaks and values, by a second writer that is plain string work;
- random structures and lists of segments, on which the checker must agree with a regular expression
  made from the structure;
- fuzzing (`src/fuzz.test.ts`): the samples cut, joined and edited, and noise, without and with the
  invented schema, their acknowledgements, and that schema with values changed. 300 seeded runs of
  each property here, 20,000 in the CI (see [Performance](../../docs/performance.md#fuzzing)).

## Benchmark

`pnpm --filter @libredi/x12 bench [megabytes] [runs]` measures a generated file of fictitious orders
of 80 lines (5 KB, 165 segments). Measured on 2027-01-01, Node.js 24.21.0, on one core of a shared
cloud machine that other work kept busy:

| What | 10 MB | 100 MB |
| --- | --- | --- |
| `readSegments` | 117 MB/s | 117 MB/s |
| ... and every value as text | 42 MB/s | 45 MB/s |
| `readTransactionSets` | 100 MB/s | 89 MB/s |
| `validate` | 87 MB/s, **57 µs per order** | 79 MB/s, 63 µs |
| `readInterchanges`, the whole file as data | 27 MB/s, 650 MB of memory | for small files |
| `serializeData` | 164 MB/s, 31 µs per order | |

The memory of the first four does not follow the size of the file: what the heap grows by (9 to 17
MB for 10 MB, 28 to 58 MB for 100 MB) is the garbage of segments already dropped and not yet
collected.
