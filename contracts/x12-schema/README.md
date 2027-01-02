# X12 schema

What the transaction sets of an ANSI X12 version hold, as a document **you** write: elements,
composites, segments, their rules, the structure of each transaction set, and how a group is
acknowledged. [`packages/x12`](../../packages/x12/README.md) checks files against it. The format is
described by [`x12-schema.schema.json`](x12-schema.schema.json) (JSON Schema 2020-12); this page
says how it is read.

## Why Libredi ships none

The X12 standard, its transaction sets, its dictionaries of segments and elements and its code lists
are copyrighted, and passing them on, rewritten or not, needs a licence that Libredi does not have
([ADR 7](../../docs/adr/0007-standards-licensing.md), [research](../../docs/research/standards.md)).
So Libredi holds the syntax of the envelope and this format, and no definition.

- **You bring the definitions**: from your licence of the standard, or from the implementation guide
  your partner gave you. Whether you may turn them into a schema, and share it, is between you and
  their owner.
- **Keep your schemas out of public places.** Do not open a pull request or an issue with one. Name
  them `*.x12-schema.yaml` (or `.yml`, `.json`), which Git ignores here, as it does `*.sef`.
  `scripts/check-derived-data.sh` fails when Git tracks such a file, or a YAML, JSON or text file
  with the keys `formatVersion` and `transactionSets`, the invented example excepted. It is a safety
  net with holes: it sees nothing in other kinds of files, and it runs after the push, when the file
  is public already.
- **The [example](examples/fictitious-orders.x12-schema.yaml) is invented** and is no X12
  transaction set. It has the parts any order has, to show the format.

## The document

| Key | Content |
| --- | --- |
| `formatVersion` | Version of this format: `1`. |
| `name`, `description` | For people. |
| `versions` | The versions it describes, as the eighth element of GS names them. |
| `elements` | The simple elements: type, length, codes. |
| `composites` | The composite elements: their components, which are simple elements. |
| `segments` | The segments by tag: their elements in order. |
| `transactionSets` | The transaction sets by the first element of ST: their structure. |
| `acknowledgement` | How a group is acknowledged. Optional. |

Elements, composites and loops have an identifier of your choice (letters, digits, `-` and `_`).
Loops and tags become the names of a
[transaction set read as JSON](../mapping/README.md#x12-transaction-sets), so short names without
hyphens are easier to use in a mapping.

### Elements

```yaml
elements:
  order-number: { name: order number, type: text, minLength: 1, maxLength: 20 }
  price: { type: integer, impliedDecimals: 2, minLength: 1, maxLength: 9 }
  unit: { type: text, minLength: 4, maxLength: 4, codes: [EACH, CASE] }
```

| `type` | A value is | Length counts |
| --- | --- | --- |
| `text` | any characters | characters |
| `integer` | digits, with a minus sign in front if need be; `impliedDecimals: 2` says that the last two are decimals, no mark being sent: `1250` is 12.50 | digits |
| `decimal` | the same with an optional point: `12`, `12.5`, `.5`, `12.`, `-3` | digits |
| `date` | a day that exists, `CCYYMMDD` or `YYMMDD` | digits |
| `time` | `HHMM`, `HHMMSS`, `HHMMSSD` or `HHMMSSDD`, from `0000` | digits |

`codes` is the list of values an element may have, as a list or as an object that says what each
means. Case counts. **Quote the codes that YAML reads as something else**: `"01"`, `"NO"`, `"1E5"`.
Two positions that take different codes need two elements.

### Segments and composites

```yaml
segments:
  QLN:
    name: order line
    elements:
      - { element: line-number, required: true }
      - { element: quantity }
      - { element: unit }
      - { composite: item, required: true }
      - { element: note, maxRepeat: 3 }
    rules:
      - { allOrNone: [2, 3] }
```

- **Every position is listed**, in order, those you never use included: the position is what counts.
- `required` means that a value must be there whenever the segment is; in a composite, whenever the
  composite has any value. Spaces only are no value. Default `false`.
- `maxRepeat` is for elements that use the repetition separator: a number or `unlimited`. Default 1.
- `rules` say which elements go together, by position from 1:

| Rule | Is broken when |
| --- | --- |
| `{ allOrNone: [2, 3] }` | one of them has a value and another has none |
| `{ atLeastOne: [2, 3] }` | none has a value |
| `{ atMostOne: [2, 3] }` | two of them have a value |
| `{ ifPresent: 2, thenAll: [3, 4] }` | 2 has a value, and 3 or 4 has none |
| `{ ifPresent: 2, thenAtLeastOne: [3, 4] }` | 2 has a value, and neither 3 nor 4 has one |

### Transaction sets

```yaml
transactionSets:
  Q50:
    name: fictitious order
    group: QQQ
    structure:
      - { segment: QHD, required: true }
      - loop: party
        max: 5
        structure:
          - segment: QPT
          - { segment: QTX, max: 2 }
      - { segment: QTL, required: true }
```

- `structure` lists segments and loops in order, ST and SE left out. `max` is how often one may
  occur in its place, a number or `unlimited`, 1 by default.
- **A loop is opened by its first segment.** Each time that segment comes the loop starts again, so
  it has no `max` of its own and is always there. Loops can hold loops, 20 deep at most.
- **Where a segment goes**: to the first place it fits that has room left, in the loop it follows,
  then in the loops around it. Nothing is read ahead, so a structure that has the same segment in
  two places that can follow each other can be read in a way you did not mean. With an optional
  `QTX` at the end of a loop and a required `QTX` after the loop, a single `QTX` is the one of the
  loop, and the other is reported missing. Tell the two apart with `when`, or make the second one
  optional.
- **Put `max` on everything that has one**: a segment that may come without limit never leaves its
  place to one of the same tag further on.
- `when` tells apart two places that take the same tag, by the value of an element:
  `{ segment: QPT, when: { element: 1, is: [BUYER] } }`. On the first segment of a loop it says
  which loop opens, which is how levels that all open with the same segment are written, one loop
  inside the other.
- `group`, the first element of GS, is checked when it is there, and is needed to build an
  interchange.

### Acknowledgement

A group is answered by a transaction set of its own, which says what was accepted, what was not, and
why. Libredi knows all of that from its validation. Which segments say it, in what order and with
which codes, is part of the standard: **you fill it in**, as templates. The example below, and the
one in the example schema, are laid out in a way of their own: a real answer looks different.

```yaml
acknowledgement:
  transactionSet: QRE
  group: QF
  statuses:
    transactionSet: { accepted: TAKEN, rejected: REFUSED }
    group: { accepted: TAKEN, partlyAccepted: PARTLY, rejected: REFUSED }
  errorCodes:
    segment: { UNKNOWN_SEGMENT: STRANGER, withElementErrors: VALUES, default: OTHER }
  segments:
    groupStart:
      - tag: QRG
        elements: [{ text: RESULT }, { from: group.controlNumber }, { from: group.type }]
```

The segments are written in this order, those of a place left out being skipped:

1. `groupStart`, once;
2. for each transaction set of the group: `transactionSetStart`; then, for each segment at fault,
   `segmentError` once for each thing wrong with it, followed by `elementError` once for each of its
   elements at fault; then `transactionSetEnd`;
3. `groupEnd`, once.

An element is a fact (`from`), a `text` that is always the same, or `components` of these. What is
not known is left empty, and empty elements at the end of a segment are not written. The facts about
a transaction set are known from its `transactionSetStart` to its `transactionSetEnd`, those about a
segment or an element only where its error is told. A text that holds a delimiter of the file that
is answered cannot be written, and that file gets no answer.

`version` and `agency`, beside `group`, are elements 8 and 7 of the GS of the answer. By default
they are those of the group that is answered, and a group that has none gets no answer.

| Fact | Is |
| --- | --- |
| `group.type`, `group.controlNumber`, `group.version` | elements 1, 6 and 8 of its GS |
| `group.status` | its code of `statuses` |
| `group.error` | the code of what is wrong with the group itself, then with its interchange; `number: 2` for the second |
| `group.declaredCount`, `group.receivedCount`, `group.acceptedCount` | the transaction sets that GE counts, that were found, and that were accepted |
| `transactionSet.type`, `transactionSet.controlNumber`, `transactionSet.convention` | elements 1, 2 and 3 of its ST |
| `transactionSet.status` | its code of `statuses` |
| `transactionSet.error` | the code of what is wrong with its ST, its SE or its count, or with its being there; `number: 2` for the second |
| `transactionSet.errorCount` | how many errors were found in it, those that are not told included |
| `segment.tag`, `segment.position` | the segment at fault and its number in the transaction set, ST being 1; for a missing segment, its tag and the number of the one found in its place |
| `segment.loop` | the identifier of the loop it is in |
| `segment.error` | the code of what is wrong with it |
| `element.position`, `element.component`, `element.repetition` | the element at fault, from 1; the component and the repetition are empty when they do not apply |
| `element.id` | its identifier in this document |
| `element.error` | the code of what is wrong with it |

`errorCodes` gives the code for each [issue](../../docs/x12-validation-errors.md) at each level, and
`default` for the others. Without either, nothing stands for the code. Three codes are for no issue:

| Level | Code | Is added when |
| --- | --- | --- |
| `group` | `notTaken` | the group is right and the receiver did not take the file (else `default`) |
| `transactionSet` | `withSegmentErrors` | something inside the transaction set is wrong |
| `segment` | `withElementErrors` | nothing is wrong with the segment but its elements |

- **What is wrong with the interchange is told of each of its groups**, in `group.error`: an
  acknowledgement has no other place for it.
- **A transaction set that is rejected with its group** has no error of its own:
  `transactionSet.error` is empty and `group.error` says why.
- **An answer does not tell everything.** It has the first 100 errors of a transaction set, 20 codes
  at most for a group or a transaction set, and no more errors once it is 100,000 segments and
  elements long. What was decided is always there, and `transactionSet.errorCount` counts them all.

## What is checked when a schema is loaded

`loadSchema` of `@libredi/x12/schema` refuses a document with anything wrong in it, and lists all of
it with its place. The objects are closed, so a misspelt key is an error and not a rule that never
applies. Besides the JSON Schema it checks that:

- every element, composite and segment that is named exists, and no composite has the name of an
  element;
- `minLength` is not above `maxLength`, a date has 6 to 8 digits and a time 4 to 8, and every code
  is a value of its element;
- the positions of a rule and of a `when` exist, and a `when` looks at a simple element, for values
  that it can have;
- a loop starts with a segment, which has no `required` and no `max` of its own, and two loops side
  by side have different names;
- no loop has a name with another meaning in a transaction set read as JSON: `interchange`, `group`
  and `transactionSet` at the top of the structure, and anywhere the tag of a segment beside it or a
  name such as `QTX_2`;
- of two places side by side for the same segment, the first does not take what is meant for the
  second;
- structures are at most 20 loops deep and have at most 10,000 segments and loops;
- the keys of `errorCodes` are codes that the validator can find at that level, a fact is used where
  it is known, and no transaction set travels in the group of the acknowledgements.

A structure can still be ambiguous, or say something you did not mean: try it on a few files.

## What the format does not say

- Binary segments, whose data can hold any byte.
- Elements that depend on the value of another one, other than by the rules above, and sums or
  totals: check those in the mapping.
- Numbers written with an exponent.
