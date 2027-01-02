# X12 validation errors

What the validator tells you when an ANSI X12 file is wrong, and how to read it. The validator is
`validate(bytes, { schemas })` in [`@libredi/x12`](../packages/x12/README.md). Its issues have the
fields of the [EDIFACT ones](validation-errors.md): `code`, `message`, `position`, `line`,
`column`, `expected`, `found`, `hint`, `severity` and `layer`.

- **The codes are stable.** A program may switch on `code`; renaming one is a breaking change.
  Messages and hints are English text for people: they may be improved without notice.
- **Positions** count from 1. `segment` is the number of the segment in its interchange (ISA is 1),
  and `interchange`, a field of its own, the number of the interchange in the file, from 0. For a
  segment that is missing it is the first segment after the gap, or the one after the last when the
  file ends. An empty element counts. A message names an element the way people who read X12 do:
  GS06 is the sixth element of GS.
- **One cause, one issue.** When a file stops being readable, the check ends there with that issue and
  does not add its consequences; the report then says it is not `complete`, and what it was
  `stoppedBy`.
- **The text of the file is quoted with care**: cut after 32 characters, control characters shown as
  `?`.
- **No text, dictionary or code list of the X12 standard is reproduced here**: it is copyrighted
  ([ADR 7](adr/0007-standards-licensing.md)). Libredi knows the syntax of the envelope, and describes
  it in its own words, with the usual terms of the trade such as control number.

## File integrity

Problems with the file itself, found while reading it: the ISA segment that opens it and declares
the delimiters, the segment tags, the characters, a file that is cut off.

### `MISSING_ISA`

**An interchange does not start with ISA.** Severity: error.

The file is empty, does not start with an ISA segment, or goes on after an IEA segment with
anything but another ISA. ISA declares the delimiters, so nothing can be read without it.

Message: The file does not start with an ISA segment, but with "U".

What to do: Check that this is an X12 file, that it was not cut at the start, and that nothing was
put in front of it. A file in UTF-16 is not read: have it written in UTF-8.

### `INVALID_ISA`

**The ISA segment cannot be read.** Severity: error.

ISA is the one segment with fixed widths, 106 characters with its terminator, and declares the
delimiters by using them. An element is shorter or longer than its width, a line break stands
inside the segment, a delimiter is a letter, a digit, a space or a character used twice, or a
value holds one of the delimiters.

Message: The ISA segment cannot be read: ISA06 (the sender) has 9 characters, and always takes 15:
fill it with spaces.

What to do: Ask the sender to fill every element of ISA with spaces up to its width. A file whose
lines were all cut at the same length went through a tool that wraps lines: get it without.

### `UNEXPECTED_END_OF_FILE`

**The file ends too early.** Severity: error.

The file ends inside a segment. Everything before it is still checked, and what the cut took away
is not reported as missing.

Message: The file ends inside the SE segment (segment 9): the segment terminator "~" is missing.

What to do: The file was probably cut off. Check that all of it was received or copied, and that
every segment ends with the terminator, the last one too.

### `INVALID_SEGMENT_TAG`

**A segment does not start with a valid tag.** Severity: error.

A segment does not begin with a capital letter and one or two capital letters or digits, followed
by the element separator or the terminator.

Message: Segment 5 does not start with a valid tag: a tag is a capital letter and one or two
capital letters or digits, followed by the element separator "*" or the segment terminator "~",
but found "q".

What to do: X12 has no escape character: a value that holds the terminator cuts its segment in
two, and the rest looks like a segment without a tag. Look at the end of the segment before this
one.

### `SEGMENT_TOO_LARGE`

**A segment is too long.** Severity: error.

A segment is longer than the limit (`maxSegmentBytes`, 256 KiB by default). The check stops there.

Message: The QTX segment is longer than maxSegmentBytes (262144 bytes): raise it if the segment
really is that long, or check that the segments end with "~", the terminator that ISA declares.

What to do: The character after the sixteenth element of ISA ends every segment: check that the
file really uses it.

### `INVALID_CHARACTER`

**A value holds a character that cannot be in one.** Severity: error.

A value holds a control character (a line break inside a segment is one), or bytes that are not
text in the encoding the file is read with. Reported once for each value.

Message: The QPT segment has byte 0xE9 in a value, where there can only be utf-8 text without
control characters.

What to do: For a line break, look for a tool that wraps lines. For a letter with an accent, read
the file as iso-8859-1, or have the sender write it in UTF-8.

## Envelopes

The segments that wrap the data: ISA and IEA around an interchange, GS and GE around a group, ST
and SE around a transaction set. Checked without a schema.

### `MISSING_ENVELOPE_SEGMENT`

**An envelope segment is missing.** Severity: error.

A transaction set has no SE, a group no GE, an interchange no IEA, or a transaction set is not in
a group opened by GS. The position is the segment found where the missing one belongs, or the one
after the last when the file ends.

Message: The SE segment is missing.

What to do: Every ISA is closed by IEA, every GS by GE and every ST by SE, and transaction sets
are always in a group. Add the missing segment, or check that the file was not cut off.

### `UNEXPECTED_SEGMENT`

**A segment is where no segment can be.** Severity: error.

A segment that is not part of a transaction set stands between transaction sets, or SE or GE has
nothing to close. TA1, which answers another interchange, may stand between ISA and the first GS;
it is not read.

Message: The QLN segment is between transaction sets, where only the envelope segments can be.

What to do: Segments of data belong between an ST and its SE. Move the segment into its
transaction set, or remove it.

### `EMPTY_INTERCHANGE`

**An interchange holds nothing.** Severity: error.

An interchange holds no group between its ISA and IEA, and no TA1 either.

Message: The interchange holds no group.

What to do: Send an interchange only with the transaction sets it carries.

### `EMPTY_GROUP`

**A group holds no transaction set.** Severity: error.

A group holds no transaction set between its GS and GE.

Message: The group holds no transaction set.

What to do: Send a group only with the transaction sets it carries.

### `SE_COUNT_MISMATCH`

**SE counts the wrong number of segments.** Severity: error.

The first element of SE is not the number of segments of the transaction set, ST and SE included.

Message: SE01 gives the number of segments as 13, but the transaction set has 12 (ST and SE
included).

What to do: Count the segments from ST to SE inclusive and write that number in the first element
of SE.

### `SE_CONTROL_NUMBER_MISMATCH`

**SE closes another transaction set than ST opened.** Severity: error.

The control number in the second element of SE is not the one in the second element of ST,
compared as written: 0001 is not 1.

Message: SE02 closes transaction set 0002, but ST02 opened 0001.

What to do: Write the control number of ST, its second element, as the second element of SE.

### `GE_COUNT_MISMATCH`

**GE counts the wrong number of transaction sets.** Severity: error.

The first element of GE is not the number of transaction sets in the group.

Message: GE01 gives the number of transaction sets in the group as 3, but the group has 2.

What to do: Write the number of transaction sets between GS and GE in the first element of GE.

### `GE_CONTROL_NUMBER_MISMATCH`

**GE closes another group than GS opened.** Severity: error.

The control number in the second element of GE is not the one in the sixth element of GS. They are
compared as numbers.

Message: GE02 closes group 2, but GS06 opened 1.

What to do: Write the control number of GS, its sixth element, as the second element of GE.

### `IEA_COUNT_MISMATCH`

**IEA counts the wrong number of groups.** Severity: error.

The first element of IEA is not the number of groups in the interchange.

Message: IEA01 gives the number of groups in the interchange as 2, but it has 1.

What to do: Write the number of groups between ISA and IEA in the first element of IEA: groups,
not transaction sets.

### `IEA_CONTROL_NUMBER_MISMATCH`

**IEA closes another interchange than ISA opened.** Severity: error.

The control number in the second element of IEA is not the one in the thirteenth element of ISA.
They are compared as numbers.

Message: IEA02 closes interchange 000000009, but ISA13 opened 000000001.

What to do: Write the control number of ISA, its thirteenth element, as the second element of IEA.

### `DUPLICATE_CONTROL_NUMBER`

**A control number is used twice.** Severity: warning.

Two transaction sets of a group, or two groups of an interchange, have the same control number. An
acknowledgement names them by that number, and could not tell them apart. Only the first 100,000
numbers of a group, and of an interchange, are compared, and none of more than 32 characters.

Message: The transaction set control number 0001 is used twice in the same group.

What to do: Give each transaction set of a group, and each group of an interchange, a control
number of its own.

### `WRONG_GROUP`

**A transaction set is in a group of another kind.** Severity: error.

The schema says in which kind of group the transaction set travels (the first element of GS), and
it is in another one.

Message: The Q50 transaction set is in a group QF, and belongs in a group QQQ.

What to do: Put the transaction set in a group of the right kind, or correct the first element of
GS.

## Structure of a transaction set

The order of its segments and loops, and how often each may occur, as the schema you supply says
it.

### `TRANSACTION_SET_NOT_CHECKED`

**A transaction set has no definition, so it was not checked.** Severity: warning.

Schemas were given, but none describes this transaction set in the version that its group names
(the eighth element of GS). Its segments and values are not checked; its envelope is.

Message: No schema describes the transaction set Q50 in the version Q00100, so its segments and
values were not checked.

What to do: Load a schema that lists this version and this transaction set, or ignore this warning
if it is not meant to be checked.

### `MISSING_MANDATORY_SEGMENT`

**A required segment is missing.** Severity: error.

The structure of the transaction set requires a segment, or a loop (by the segment that opens it),
that is not there. The position is the segment found where the missing one belongs: the next one,
or SE when the transaction set ends.

Message: The required QHD segment is missing before the QPT segment.

What to do: Add the segment where the structure puts it. The order matters: a segment in the wrong
place can look like a missing one, and so can one that an earlier place of the schema for the same
segment has taken.

### `TOO_MANY_REPETITIONS`

**A segment or a loop occurs too often.** Severity: error.

A segment, or a loop (counted by the segment that opens it), occurs more often in its place than
the structure allows. The position is the first occurrence that is too many.

Message: QHD occurs more often than allowed: 2 occurrences, and at most 1 occurrence.

What to do: Remove the extra occurrences, or check that the segment that opens a new loop is not
missing in between. If the file is right, set `max` in the schema: without it, a segment or a loop
occurs once.

### `SEGMENT_OUT_OF_ORDER`

**A segment is in the wrong place.** Severity: error.

A segment that the structure has stands where the structure cannot go on with it: it belongs
before the segments in front of it, in a loop that has not started, or nowhere with the value that
tells its places apart (`when`).

Message: The QHD segment is out of order: at this point the transaction set can go on with QTX,
QLN (loop line) or QTL.

What to do: Move the segment to its place in the structure, or correct the value that tells which
place it is for. The segments of a loop follow the one that opens the loop.

### `UNKNOWN_SEGMENT`

**A segment is not part of the transaction set.** Severity: error.

The segment is nowhere in the structure of this transaction set.

Message: The QZZ segment is not part of this transaction set.

What to do: Remove the segment, or check the kind of transaction set in ST and the version in GS:
the segment may belong to another one.

## Elements

The values: which are mandatory, their types and lengths, and which go together, as the schema
says it.

### `MISSING_MANDATORY_ELEMENT`

**A mandatory element is empty.** Severity: error.

An element that the segment cannot do without, or a component that its composite cannot, has no
value, or only spaces. The envelope segments (ISA, GS, ST, SE, GE, IEA) are checked without a
schema: for them the issue has the layer `envelope`.

Message: The group control number (GS06) of the GS segment is empty.

What to do: Give the element a value: a mandatory element cannot be left out.

### `INVALID_DATA_TYPE`

**A value is not of the right type.** Severity: error.

A value does not match the type of its element. The dates, times, counts and control numbers of
the envelope are checked without a schema: for them the issue has the layer `envelope`.

Message: The SE segment has TEN for the number of segments (SE01), but the value must be a whole
number.

What to do: Check the value against the type of its element.

### `VALUE_TOO_LONG`

**A value is longer than its element allows.** Severity: error.

A value has more characters than its element allows; in a number, more digits. For an envelope
segment, the limit is 80 characters: it is Libredi's own, far above any real value.

Message: The QHD segment has 21 characters in order number (QHD01), which allows 20 characters at
most.

What to do: Shorten the value, or send it in an element that is long enough.

### `VALUE_TOO_SHORT`

**A value is shorter than its element requires.** Severity: error.

A value has fewer characters than its element requires; in a number, fewer digits.

Message: The QLN segment has 2 characters in unit (QLN03), which needs 4 characters at least.

What to do: Write the value in full, with the zeros or the spaces that fill it if that is how it
is defined.

### `UNEXPECTED_ELEMENT`

**A segment has more elements than its definition.** Severity: error.

A segment has a value after the last element of its definition. Separators at its end that
separate nothing are accepted.

Message: The QTL segment has 2 elements, and its definition has 1 element.

What to do: Remove the extra elements. A value that holds the element separator is read as two:
X12 cannot escape it. If the file is right, the schema lacks a position of this segment, and the
ones after it are read one too early.

### `UNEXPECTED_COMPONENT`

**An element has more components than its definition.** Severity: error.

A composite has a value after the last component of its definition, or a simple element has
several. The position is the first value too many.

Message: The QPT segment has 2 components in party name (QPT02), which is defined as a simple
value.

What to do: Remove the extra components. A value that holds the component separator is read as
two: X12 cannot escape it.

### `ELEMENT_REPEATED_TOO_OFTEN`

**An element is repeated more often than allowed.** Severity: error.

An element has more repetitions than its definition allows.

Message: The QTX segment has note (QTX01) 6 times, and it is allowed 5 times.

What to do: Remove the extra repetitions.

### `ELEMENT_RULE_BROKEN`

**Elements that go together do not.** Severity: error.

A rule of the schema between elements of a segment, or between components of a composite, is
broken: one is missing that another one needs, or two are there that exclude each other. The
position is the first one missing, or the second of those that exclude each other.

Message: The QLN segment needs QLN02 and QLN03 together, or none of them, and has QLN02.

What to do: Give the elements that are missing a value, or leave out those that cannot be there
together.

## Codes

Coded values, against the lists of the schema.

### `UNKNOWN_CODE`

**A coded value is not in its list.** Severity: error.

A value of an element that has a list of codes is not one of them. Case counts.

Message: The QPT segment has the code AGENT in party role (QPT01), which is not in its list.

What to do: Use one of the codes of the list, or add the code to the schema if your partner
defines it.
