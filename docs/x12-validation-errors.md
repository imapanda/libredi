# X12 validation errors

What the validator tells you when an ANSI X12 file is wrong, and how to read it. The validator is
`validate(bytes)` in [`@libredi/x12`](../packages/x12/README.md). Its issues have the fields of the
[EDIFACT ones](validation-errors.md): `code`, `message`, `position`, `line`, `column`, `expected`,
`found`, `hint`, `severity` and `layer`.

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

A segment is longer than the limit (`maxSegmentBytes`, 1 MiB by default). The check stops there.

Message: The QTX segment is longer than maxSegmentBytes (1048576 bytes): raise it if the segment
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

## Elements

The values: mandatory data and types.

### `MISSING_MANDATORY_ELEMENT`

**A mandatory element is empty.** Severity: error.

An element that the segment cannot do without has no value, or only spaces. The envelope segments
(ISA, GS, ST, SE, GE, IEA) are checked without a schema: for them the issue has the layer
`envelope`.

Message: The group control number (GS06) of the GS segment is empty.

What to do: Give the element a value: a mandatory element cannot be left out.

### `INVALID_DATA_TYPE`

**A value is not of the right type.** Severity: error.

A value does not match the type of its element. The dates, times, counts and control numbers of
the envelope are checked without a schema: for them the issue has the layer `envelope`.

Message: The SE segment has TEN for the number of segments (SE01), but the value must be a whole
number.

What to do: Check the value against the type of its element.
