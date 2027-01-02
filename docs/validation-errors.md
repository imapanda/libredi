# Validation errors

What the validator tells you when a file is wrong, and how to read it. The validator is
`validate(bytes)` in [`@libredi/edifact`](../packages/edifact/README.md); each problem it finds is
an **issue**, and an issue is made to answer four questions for someone who does not know EDIFACT.

| Question | Field | Example |
| --- | --- | --- |
| What is wrong? | `code`, `message` | `UNT_COUNT_MISMATCH`: UNT gives the number of segments as 13, but the message has 12 |
| Where? | `position`, `line`, `column`, `offset` | segment 23 (UNT), element 1; line 23, column 5 |
| What was expected, what was found? | `expected`, `found` | `12` and `13` |
| What do I do about it? | `hint` | Count the segments from UNH to UNT inclusive and write that number in the first element of UNT |

Other fields: `severity` (`error`: the message cannot be trusted as it is; `warning`: it can, but
something is off) and `layer` (the layer of the validator that found the problem; for
`MISSING_MANDATORY_ELEMENT` and `INVALID_DATA_TYPE` it is `envelope` when the segment is one of the
envelope, which is checked without a registry). `expected` and `found` are short phrases, and are
`null` when there is nothing to compare.

- **The codes are stable.** They are the names of the sample corpus
  ([`samples/edifact`](../samples/edifact/README.md)). A program may switch on `code`; renaming one
  is a breaking change. Messages and hints are English text for people: they may be improved
  without notice, so do not parse them.
- **Positions** are the ones of the registry and the corpus: `segment` is the 1-based number of the
  segment in the interchange (UNB is 1, the UNA string is 0); `element` and `component` are
  1-based, a composite counts as one element and an empty element counts; `repetition` is the
  1-based number of the repetition of an element that uses the syntax 4 repetition separator,
  counted from the second: `null` means the element itself, which is its first repetition, and
  `component` counts within the repetition. A field is `null` when the issue is about something
  larger: a whole segment, a whole element, or the whole file.
  For a segment that is missing, `segment` is the first segment after the gap, or the one after
  the last when the file ends.
- **One cause, one issue.** When a file stops being readable (a cut-off file, a bad UNA string, a
  message too large for the memory budget), the check ends there with that issue and does not add
  the consequences, such as every segment that is missing after the cut; the report says it is not
  `complete`. A missing composite is one issue, not one for each of its components.
- **The text of the file is quoted with care.** A reference or a count taken from the file is cut
  after 32 characters and its control characters are shown as `?`. A message with such values is
  shown in the console and kept with the message; log lines from `info` up and alerts carry only
  its code and position ([ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)).
- `formatIssue(issue)` writes an issue as a block for a terminal or a log.
- **A partner can change the severity of a code**, for one flow, or drop it: see
  [Partner overrides](partner-overrides.md). The codes under File integrity cannot be changed.

## Catalogue

The messages below are examples, with the values of the file in the place of the words in braces
of the catalogue. The ones for file integrity are written by the reader of the file and name the
place in its own words.

### File integrity

Problems with the file itself, found while reading it: the UNA string, the segment tags, the
character set, a file that is cut off, a message too large to check.

#### `INVALID_UNA`

**The UNA service string is not valid.** Severity: error.

The UNA string, which declares the six service characters, uses a character that is not
punctuation, a decimal mark that is neither . nor ,, or the same character twice. A space is read
as no release character, or no repetition separator, in the position of these two.

Message: The UNA service string is not valid: the component separator and the element separator
are both ':'.

What to do: Write UNA followed by six different punctuation marks: component separator, element
separator, decimal mark (. or ,), release character, repetition separator (a space before syntax
version 4) and segment terminator. The usual string is UNA:+.? '.

#### `NO_INTERCHANGE`

**The file holds no interchange.** Severity: error.

The file is empty, or has nothing but line breaks and spaces.

Message: The file holds no interchange: it is empty, or blank.

What to do: Check that the file was written and received whole: an empty file is often one that
was picked up before its sender had finished it.

#### `UNEXPECTED_END_OF_FILE`

**The file ends too early.** Severity: error.

The file ends inside the UNA string, a segment tag or a segment, or right after a release
character. Everything delivered before is still checked, and what the cut took away is not
reported as missing.

Message: The file ends inside the NAD segment (segment 6): the segment terminator "'" is missing.

What to do: The file was probably cut off. Check that all of it was received or copied, and that
every segment ends with its terminator.

#### `INVALID_SEGMENT_TAG`

**A segment does not start with a valid tag.** Severity: error.

A segment does not begin with three capital letters or digits followed by the element separator or
the terminator. Line breaks, spaces and tabs between segments are read over. When the file starts
as UTF-16 or EBCDIC text does, the message says so.

Message: Segment 4 does not start with a valid tag: a tag is three capital letters or digits
followed by the element separator "+" or the segment terminator "'", but found "a".

What to do: A segment starts with a three-character tag such as BGM or NAD, then the element
separator or the terminator. Look for a stray character, a lowercase tag or a missing terminator
before this point.

#### `INVALID_CHARACTER`

**A character is not allowed in the character set.** Severity: error.

A value holds a byte that the character set named in UNB does not allow, such as an accented
letter in UNOB, a control character (a line break inside a segment is one), or a broken UTF-8
sequence in UNOW.

Message: Invalid character in UNOB: byte 0xC9 is not a character of UNOB.

What to do: Re-encode the file in the character set that UNB declares, or declare a wider one in
UNB: UNOC for Western European accents, UNOW (UTF-8) for any character.

#### `CHARACTER_OUTSIDE_UNOA`

**UNB names UNOA, and the values have other characters.** Severity: warning.

UNOA has capital letters, digits and some signs, and a value has a lowercase letter, or a sign
such as # or @. Many senders leave UNOA in UNB and write names as they are. The character is the
same in every character set, so the value is read as it was meant. Reported once per interchange,
at the first value.

Message: UNB names UNOA, which does not have "p": the value is read as it is written.

What to do: Nothing is lost. Ask the sender to name UNOB, which has lowercase letters; a strict
flow can make this an error.

#### `UNSUPPORTED_CHARSET`

**The character set is not supported.** Severity: error.

The syntax identifier in UNB is not one of the character sets that are read: UNOA and UNOB
(ASCII), UNOC to UNOL (the parts of ISO 8859) or UNOW (UTF-8). Or UNB names, in the fourth
component of its first element, another encoding than the one of the set. Values are then read as
ISO 8859-1 and not checked.

Message: The character set "UNOZ" is not supported (UNOA to UNOL, and UNOW are); values are read
as ISO 8859-1 and not checked.

What to do: Declare one of UNOA to UNOL, or UNOW, in the first component of the first element of
UNB, and write the file in that set.

#### `WRONG_ENCODING`

**The file is in UTF-8, and UNB says otherwise.** Severity: error.

The interchange comes after the byte order mark of UTF-8, UNB names a part of ISO 8859 (UNOC to
UNOL), and a value has a letter outside ASCII, which the two read differently. Reported once per
interchange, at the first value.

Message: The byte order mark before the interchange says that it is in UTF-8, and UNB names UNOC:
"Ã©" here would be "é".

What to do: Ask the sender to name UNOW, which is UTF-8, or to write the file in the character set
that UNB names, without a byte order mark.

#### `SUSPECT_ENCODING`

**The file is probably in UTF-8, and UNB says otherwise.** Severity: warning.

UNB names UNOC, UNOK or UNOL, where a byte is a letter, and the accents of a value are the pairs
of bytes of UTF-8. The values are read in the set that UNB names, as the syntax requires, so each
of these letters comes out as two characters. Reported once per interchange, at the first value.
It is a guess: text of the letters U+00A0 to U+00FF is recognised, and other files in UTF-8 may
not be.

Message: UNB names UNOC, but the values are probably in UTF-8: "Ã©" here would be "é".

What to do: Ask the sender to write the file in the character set that UNB names, or to name UNOW,
which is UTF-8.

#### `UNNEEDED_RELEASE_CHARACTER`

**A release character stands before a character that needs none.** Severity: warning.

The release character makes the next character part of the text, and is left out of the value.
Before a character that is not a service character, of this file or of the usual ones, it has no
use: the sender may have meant it as text, a question mark most often. Reported once per value.

Message: The release character "?" stands before "N", which needs none, and is left out of the
value.

What to do: If the character belongs to the text, the sender must write it twice ("??" for a
question mark). If it does not, nothing is missing.

#### `MESSAGE_TOO_LARGE`

**A message is larger than the memory budget.** Severity: error.

A message, or a run of segments outside messages, needs more memory than the budget allows. The
check stops there; the file may be valid, only too large to check as it is.

Message: The message that starts here needs more than the memory budget of 16777216 bytes; raise
memoryBudget, or check that the file has the UNH and UNT segments it should.

What to do: Raise memoryBudget if the message really is that large. If it is not, a UNT is
probably missing, which makes the rest of the file one message.

#### `TOO_MANY_ELEMENT_REPETITIONS`

**An element is repeated too many times.** Severity: error.

An element has more than 65,535 repetitions. The check stops there.

Message: An element is repeated more than 65,535 times.

What to do: Look for a repetition separator used as ordinary text (write it with the release
character in front), or for a missing segment terminator.

#### `SEGMENT_TOO_LONG`

**A segment is too long.** Severity: error.

A segment has more than 65,536 bytes, many times the longest segment of any message. The check
stops there.

Message: The segment that starts here has 70000 bytes, and a segment may have 65536; look for a
segment terminator that is missing, or that another character stands for.

What to do: Check that the segment ends with the terminator that the UNA string declares, or with
an apostrophe without one: when a terminator is missing, what follows is read as the same segment.

#### `TOO_MANY_RECORDS`

**The file holds too many messages to be answered.** Severity: error.

The file holds more interchanges and messages than are kept of one file to answer it with a
CONTRL, 100,000 together, or more messages than are read of one file, 1,000,000. The check stops
there.

Message: The file holds more than 100000 interchanges and messages, the most that one file is
answered for.

What to do: Ask the sender to send the messages in several files.

#### `TOO_MANY_ISSUES`

**The file has too many issues to go on.** Severity: error.

More than 1,000,000 issues were found. The check stops there.

Message: The file has more than 1000000 issues before this point.

What to do: Correct the first issues and check the file again: so many usually have one cause,
such as a file that is not EDIFACT or that was written with another separator.

### Envelopes

The segments that wrap the data: UNB and UNZ around an interchange, UNG and UNE around a group,
UNH and UNT around a message. Checked without a registry.

#### `UNSUPPORTED_SYNTAX_VERSION`

**The syntax version is not supported.** Severity: error.

The second component of the first element of UNB is not one of the ISO 9735 syntax versions, 1 to
4. Versions 1 and 2 are read as version 3. An empty version is a missing mandatory element
instead.

Message: UNB declares syntax version 9, which is not supported.

What to do: Use syntax version 3 or 4 (1 and 2 are read too), as the second component of the first
element of UNB (for example UNOC:3).

#### `MISSING_ENVELOPE_SEGMENT`

**An envelope segment is missing.** Severity: error.

A message has no UNT, a group no UNE, an interchange no UNZ, or the messages are not preceded by a
UNB, or a UNA string is not followed by one. The position is the segment found where the missing
one belongs, or the one after the last when the file ends.

Message: The UNT segment is missing.

What to do: Every UNB is closed by UNZ, every UNG by UNE and every UNH by UNT. Add the missing
segment, or check that the file was not cut off.

#### `EMPTY_INTERCHANGE`

**An interchange holds no message.** Severity: error.

An interchange holds no message and no group between its UNB and UNZ: what ISO 9735 calls a lower
level that is empty. The position is its UNZ.

Message: The interchange holds no message and no group.

What to do: Send an interchange only with the messages it carries.

#### `EMPTY_GROUP`

**A group holds no message.** Severity: error.

A group holds no message between its UNG and UNE: what ISO 9735 calls a lower level that is empty.
The position is its UNE.

Message: The group holds no message.

What to do: Send a group only with the messages it carries, or leave the group out.

#### `GROUPS_AND_MESSAGES_MIXED`

**An interchange has messages both in groups and in none.** Severity: error.

An interchange has at least one group (UNG to UNE) and at least one message outside any group. ISO
9735 allows one or the other: UNZ counts the groups when there are some, so no count would show
that a message outside them was lost. Reported once per interchange, where the second kind begins.

Message: The interchange has groups, and messages that are in none.

What to do: Put every message in a group, or none.

#### `UNEXPECTED_SEGMENT`

**A segment is where no segment can be.** Severity: error.

A segment that is not part of a message stands between messages, or UNT or UNE has nothing to
close.

Message: The BGM segment is between messages, where only the envelope segments UNB, UNG, UNE and
UNZ can be.

What to do: Segments other than the envelope segments belong between a UNH and its UNT. Move the
segment into its message, or remove it.

#### `UNT_COUNT_MISMATCH`

**UNT counts the wrong number of segments.** Severity: error.

The first element of UNT is not the number of segments of the message, UNH and UNT included.

Message: UNT gives the number of segments as 13, but the message has 12 (UNH and UNT included).

What to do: Count the segments from UNH to UNT inclusive and write that number in the first
element of UNT. A sender that edits a message by hand must update it.

#### `UNT_REFERENCE_MISMATCH`

**UNT closes another message than UNH opened.** Severity: error.

The message reference in UNT is not the one in UNH.

Message: UNT closes message 2, but UNH opened message 1.

What to do: Write the message reference of UNH (its first element) as the second element of UNT.

#### `UNE_COUNT_MISMATCH`

**UNE counts the wrong number of messages.** Severity: error.

The first element of UNE is not the number of messages in the group.

Message: UNE gives the number of messages in the group as 3, but the group has 2.

What to do: Write the number of messages between UNG and UNE in the first element of UNE.

#### `UNE_REFERENCE_MISMATCH`

**UNE closes another group than UNG opened.** Severity: error.

The group reference in UNE is not the one in UNG.

Message: UNE closes group G2, but UNG opened group G1.

What to do: Write the group reference of UNG (its fifth element) as the second element of UNE.

#### `UNZ_COUNT_MISMATCH`

**UNZ counts the wrong number of messages or groups.** Severity: error.

The first element of UNZ is not the number of messages in the interchange, or the number of groups
when it holds groups.

Message: UNZ gives the number of messages in the interchange as 2, but it has 1.

What to do: Write the number of messages (or of groups, if the interchange uses groups) between
UNB and UNZ in the first element of UNZ.

#### `UNZ_REFERENCE_MISMATCH`

**UNZ closes another interchange than UNB opened.** Severity: error.

The interchange control reference in UNZ is not the one in UNB.

Message: UNZ closes interchange IC999999, but UNB opened interchange IC000001.

What to do: Write the interchange control reference of UNB (its fifth element) as the second
element of UNZ.

#### `INVALID_DATE_TIME`

**The date or the time of preparation is not one.** Severity: warning.

The date of preparation in UNB or UNG is not a day of the calendar written YYMMDD (CCYYMMDD in
syntax version 4), or the time is not HHMM. Nothing of the messages depends on it, so the file is
read.

Message: The UNB segment has 20301015 for the date of preparation, which is not YYMMDD.

What to do: Write the date as YYMMDD before syntax version 4 and as CCYYMMDD in it, and the time
as HHMM.

### Message structure

Segment order, groups and how often a segment may occur, from the message structure of the
registry.

#### `MESSAGE_NOT_CHECKED`

**A message has no definition, so it was not checked.** Severity: warning.

Registries were given, but none describes the message type, version, release and agency that UNH
names. The structure and the data of that message are not checked; its envelope is.

Message: No definition of the message ORDERS D 96A UN is loaded, so its structure and its data
were not checked.

What to do: Load the registry of that directory (the one made from the UN/ECE files for the
version in UNH), or ignore this warning if the message is not meant to be checked.

#### `MISSING_MANDATORY_SEGMENT`

**A mandatory segment is missing.** Severity: error.

The message structure requires a segment (or a group, by its first segment) that the message does
not have. The position is the segment found where the missing one belongs: the next segment, or
UNT when the message ends.

Message: The mandatory BGM segment is missing before the DTM segment.

What to do: Add the segment where the message structure puts it. The order of the segments
matters: a segment in the wrong place can look like a missing one.

#### `TOO_MANY_REPETITIONS`

**A segment or group occurs too often.** Severity: error.

A segment, or a group (counted by its first segment), occurs more times in its place than the
message structure allows. The position is the first occurrence that is too many.

Message: The BGM segment occurs more often than the message allows: 2 occurrences, and at most 1
occurrence.

What to do: Remove the extra occurrences, or check that a segment that starts a new group is not
missing in between.

#### `SEGMENT_OUT_OF_ORDER`

**A segment is in the wrong place.** Severity: error.

A segment that the message structure has stands where the structure cannot continue with it: it
belongs before the segments that precede it, or in a group that has not started.

Message: The FTX segment is out of order: at this point the message can continue with NAD, LIN or
UNS.

What to do: Move the segment to its place in the message structure. Segments of a group follow the
segment that opens the group.

#### `UNKNOWN_SEGMENT`

**A segment is not part of the message.** Severity: error.

The segment is not in the structure of this message at all.

Message: The XYZ segment is not part of the structure of this message.

What to do: Remove the segment, or check the message type and version in UNH: this segment may
belong to another message.

### Data elements

The values: mandatory data, types and lengths, from the segment and data element definitions of
the registry.

#### `MISSING_MANDATORY_ELEMENT`

**A mandatory element or component is empty.** Severity: error.

A data element or component that the segment definition makes mandatory has no value. The envelope
segments (UNB, UNG, UNH, UNT, UNE, UNZ) have fixed definitions and are checked without a registry:
for them the issue has the layer `envelope`.

Message: The mandatory interchange control reference of the UNB segment is empty.

What to do: Give the element a value, even if the sender has nothing to say: a mandatory element
cannot be left out.

#### `INVALID_DATA_TYPE`

**A value is not of the right type.** Severity: error.

A value does not match the data type of its element: letters where digits are expected, or digits
where letters are expected. The envelope segments are checked without a registry, and for them the
issue has the layer `envelope`: an error for the counts of UNT, UNE and UNZ, a warning for the
flags and dates of UNB and UNG, which change nothing of the messages.

Message: The LIN segment has ONE for line number (1082), but the value must be a number.

What to do: Check the value against the type of the element: numeric elements hold digits, with a
minus sign in front and one decimal mark (the one of the UNA string; before syntax version 4
without a UNA string, and in version 4, a point or a comma), alphabetic elements hold letters.

#### `UNEXPECTED_ELEMENT`

**A segment has more elements than its definition.** Severity: error.

A segment has an element after the last one that its definition has.

Message: The BGM segment has 5 elements, but its definition has at most 4 elements.

What to do: Remove the extra elements, or check for a separator in a value that should have been
written with the release character in front.

#### `UNEXPECTED_COMPONENT`

**An element has more components than its definition.** Severity: error.

An element has a component after the last one that its definition has; a simple data element has
none. The position is that of the first component too many.

Message: The DTM segment has 4 components in an element that is defined with at most 3 components.

What to do: Remove the extra components, or write a component separator that is part of a value
with the release character in front.

#### `REPETITION_NOT_ALLOWED`

**An element is repeated in syntax version 3.** Severity: error.

An element uses the repetition separator, which only syntax version 4 has, and the interchange is
of an earlier version.

Message: The FTX segment repeats an element, which syntax version 3 does not allow.

What to do: Use syntax version 4 in UNB, or declare no repetition separator in the UNA string (a
space just before the segment terminator) and send the values in separate segments.

#### `ELEMENT_REPEATED_TOO_OFTEN`

**An element is repeated more often than allowed.** Severity: error.

An element has more repetitions than its definition allows.

Message: The FTX segment repeats an element 4 times, and the definition allows at most 3 times.

What to do: Remove the extra repetitions.

#### `AMBIGUOUS_NUMBER`

**A number could be two.** Severity: error.

A number has a point or a comma that the UNA string does not declare, after one to three digits
and before three: 1,500 is one and a half, or fifteen hundred for a sender that separates
thousands, which ISO 9735 forbids. It is not guessed.

Message: The QTY segment has 1,500 for quantity (6060), whose mark could be that of the decimals
or a separator of thousands.

What to do: Ask the sender never to separate thousands, and to declare the mark it writes before
the decimals in its UNA string.

#### `VALUE_TOO_LONG`

**A value is longer than its element allows.** Severity: error.

A value has more characters than the maximum length of its data element. In the envelope segments,
which are checked without a registry, it is an error for a value that names the interchange, a
party, a group, the message or its type, which no partner rule changes, and a warning for the
others.

Message: The BGM segment has 36 characters in document identifier (1004), where the element allows
35 characters at most.

What to do: Shorten the value to the length of the data element. In a message, a longer element
may take it; a reference or an identifier of the envelope has to be a shorter one.

#### `VALUE_TOO_SHORT`

**A value is shorter than its element requires.** Severity: error.

A value has fewer characters than the minimum length of its data element.

Message: The DTM segment has 6 characters in date value (2380), where the element needs 8
characters at least.

What to do: Write the value in full: fixed-length elements are not padded for you.

### Code lists

Coded values, against the code lists of the registry.

#### `UNKNOWN_CODE`

**A coded value is not in its code list.** Severity: error.

A value of an element that has a code list is not one of its codes. For a list that is only what
the directory knows (an open list) it is a warning, and only when the setting asks for it.

Message: The NAD segment has the code QQQ in party qualifier (3035), which is not in its code
list.

What to do: Use one of the codes of the list. The documentation of the message guideline of your
partner says which of them it uses.

## Refused before the checks

The worker gives these codes to a file it refuses before it processes it. The message fails at
`received` and nothing reads its documents.

### `SENDER_NOT_PARTNER`

**The interchange does not come from the partner of its endpoint.** Severity: error.

An inbound interchange comes from the partner whose endpoint received the file, so its sender (UNB,
its identification and qualifier) must be one of that partner's identifiers, in the environment of
the message. An identifier recorded without a qualifier takes any. The worker refuses the file when
an interchange's sender is not one of them, when the partner has no identifiers, and when the file
came from no partner. It sends no acknowledgement (CONTRL) for the file, and the audit log records
the refusal (`message.sender-refused`). An interchange that names no sender is refused too, even
where the partner's rules let it through.

Message: The sender of interchange 2 of the file (UNB) is not one of the identifiers of the partner
it came from: the file is not processed, and gets no acknowledgement.

What to do: If the partner sends under an identifier it was not given, add it to the partner (its
scheme, qualifier and value) and replay the message. Otherwise find out where the file came from
before anything else.

### `SENDER_AMBIGUOUS`

**Another partner could own the sender of the interchange too.** Severity: error.

A sender is a partner's when one of the partner's identifiers has its value and the same qualifier,
or no qualifier (which takes any). One partner only of an environment may own a sender, or a file
of one could pass for the other's: the api refuses to register two identifiers that one sender
could carry. When identifiers recorded before it did name a sender for two partners (active or
not), a file that gives that sender is refused, whichever of the two it came from, as a CONTRL is
(`CONTRL_SENDER_AMBIGUOUS`). It sends no acknowledgement for the file, the audit log records the
refusal (`message.sender-refused`), and neither partner is named.

Message: The sender of interchange 1 of the file (UNB) is one that more than one partner of the
environment could own: the file is not processed, and gets no acknowledgement. Give each partner
identifiers of its own, each with its qualifier where two partners share a value.

What to do: In *Partners*, find the partners with an identifier of that value: give each the
qualifier it sends under, or remove the identifier from the one that does not send it. Then replay
the message.

### `TEST_IN_PRODUCTION`

**The partner marked the interchange as a test, and sent it to production.** Severity: error.

The test indicator (UNB 0035, 1 to 5 or T) says that an interchange is a test. Its orders are not
real, so production does not process the file: nothing goes to the ERP, and its CONTRL rejects it.
A file is processed whole or not at all, so a test among real interchanges stops them too. The test
environment takes every file, marked or not.

Message: Interchange 1 of the file is marked as a test (UNB 0035), and this is production: the file
is not processed. Ask the partner to send its tests to the test environment. If it leaves the
indicator on by mistake, ask it to send the file again without it, or set acceptTests in the
settings of the flow and replay the message. Not both: a new copy under another control reference
is a second order.

What to do: Ask the partner whether it is a test. If it is, nothing else is needed, but to send the
next ones to the test environment. If the partner leaves the indicator on, which happens after a
go-live, ask for it to be taken off, and for the file again: its CONTRL already asked for that.
Meanwhile, `acceptTests: true` in the settings of the flow takes its files as real ones: set it in
test, and promote the flow. Before you replay the message, look for a new copy of it. One with the
same control reference is a duplicate of the replay, or the replay a duplicate of it. One with
another reference is a second order: nothing links the two, and the ERP would receive both.

**A CONTRL marked as a test** fails the same way in production, and changes nothing. Production
sends no test, so it answers an interchange of the test environment, whose control reference one of
production can have too. Ask the partner to send the CONTRLs of its tests to the test environment.
For a partner that marks all it sends, `acceptTests: true` in the settings of the flow that sends
to it takes them; then replay the CONTRL. One that the partner does not mark is applied as any
other: nothing says that it answers a test.

### `MESSAGE_NOT_READ`

**A message has what the directory gives no place to.** Severity: error.

The flow has partner rules (`settings.overrides`) that make the file valid, and a message of it
holds a segment, an element or a component that the tree of the directory has no place for. The
mapping would not see it, so the worker fails the file instead of losing it, and its CONTRL rejects
it. It happens when a rule turns off an error such as `TOO_MANY_REPETITIONS`,
`UNKNOWN_SEGMENT` or `UNEXPECTED_ELEMENT`.

Message: The file is valid with the partner's rules, but a message of it has what the directory
gives no place to: BGM: segment 3 (BGM) comes again, and the document has room for one: a partner
that sends several needs a rule that lets them come (maxOccurs). Change the rules of the flow
(settings.overrides) to allow it, rather than to hide the error.

What to do: When the partner means to send it, allow it: `maxOccurs` for a segment, a group or an
element that comes several times. The mapping then reads a list. What the directory does not know
cannot be read: ask the partner to leave it out.

### `CONTRL_MIXED`

**The file holds acknowledgements (CONTRL) and other messages.** Severity: error.

A file is processed as one message, which ends `acknowledged` when it is a CONTRL, or goes on to
the ERP when it is an order. Networks and partners' stations sometimes put both in one file. The
worker then processes neither, in whatever order they come: it applies no acknowledgement, so the
interchanges you sent still wait for theirs, and it rejects the other interchanges, with a CONTRL
when they ask for one, so that the partner knows they were not taken. Nothing is lost without a
word, and nothing is processed in part.

Message: The file holds acknowledgements and other messages: interchange 1 of the file is an
acknowledgement (CONTRL) and interchange 2 is not. None of it is processed: no acknowledgement is
applied, and its other messages are rejected. Ask the partner to send its acknowledgements in files
of their own, and to send both again.

What to do: Ask the partner, or its network, to send the acknowledgements in files of their own, and
to send both again. A replay fails the same way.

### `CONTRL_NOT_UNDERSTOOD`

**The partner's acknowledgement (CONTRL) does not say what it answers.** Severity: error.

An acknowledgement gives an action (0083) for each interchange it answers, and for the messages of
it: 7 accepted, 4 rejected, 8 received. The worker applies none of a CONTRL that gives another one,
or none, or that does not say what it answers (a UCM before any UCI, a UCS before any UCM): it could
be a rejection. The interchanges you sent still wait for their acknowledgement.

Message: The CONTRL cannot be understood: the action it gives for interchange IC000900, or for a
message of it, is not accepted (7), rejected (4) or received (8). Nothing of it is applied. Ask the
partner what its answer is.

What to do: Read the CONTRL (`libredi inspect`), and ask the partner whether it accepted the
interchange and to send a CONTRL that says so.

### `TOO_MANY_SENDERS`

**The interchanges of the file name more senders than one partner has.** Severity: error.

A file comes from one partner, which sends under one identifier, or a few. The worker takes at most
50 distinct senders (UNB, identification and qualifier) in a file, a CONTRL or any other, and
refuses a file of more before it asks which partners own them. It sends no acknowledgement (CONTRL)
for the file.

Message: The interchanges of the file name more than 50 senders (UNB), the most one partner may send
under in one file: it is not processed, and gets no acknowledgement. Ask the partner to send each of
its senders' interchanges in files of their own.

What to do: Look at the senders of the file (`libredi inspect`). A file that gathers the
interchanges of several companies has to come as one file for each, through the endpoint of each.

### `TOO_MANY_MESSAGES`

**The file holds more messages than the worker processes in one file.** Severity: error.

The worker processes at most 10,000 interchanges, groups and messages together in a file: each
message is a document that the worker maps, keeps and records, the record of all of them in one
step, and each interchange gets its own acknowledgement. It counts them one at a time, as it reads them,
and refuses a file with more before it checks or summarises it; the senders of the interchanges
it read until then are still checked first (`SENDER_NOT_PARTNER`). It sends no acknowledgement
(CONTRL) for the file. The size of a file of fewer does not matter, up to what the intake takes.

Message: The file holds more than 10000 interchanges, groups and messages together, the most the
worker processes in one file: it is not processed, and gets no acknowledgement. Ask the partner to
send them in several files.

What to do: Ask the partner to send its messages in several files, then tell the partner that this
one was not processed.

### `TOO_MANY_INTERCHANGES`

**More interchanges of the file ask for an acknowledgement than the worker answers for one file.**
Severity: error.

Each interchange that asks for an acknowledgement (UNB 0031 is 1) gets a CONTRL of its own: a number
of the partner's counter, a file in the archive and a delivery. The worker writes at most 500 for one
file, and only when its flow sends them. It refuses a file that asks for more once the senders of its
interchanges are checked (`SENDER_NOT_PARTNER`), before it writes any, so the partner gets no
acknowledgement. An interchange that does not ask does not count.

Message: 620 interchanges of the file ask for an acknowledgement, and the worker writes at most 500
for one file: it is not processed, and gets none. Ask the partner to send its interchanges in several
files.

What to do: Ask the partner to send its interchanges in several files, then tell the partner that
this one was not processed.

### `INTERCHANGE_RECEIVED_ALREADY`

**Some interchanges of the file were received already.** Severity: error.

An interchange is the same when its sender, recipient and control reference (UNB) are, in the
environment, whatever file it comes in. A valid file whose interchanges were all received already
is not processed: it is recorded as a `duplicate` of the first, and the audit log records it
(`message.duplicate-interchange`). A file is processed whole, so one that repeats some of its
interchanges among new ones, or holds the same one twice, fails with this code and claims none of
them. The CONTRL of either rejects the interchanges received already with 26 (duplicate detected),
and the new ones with the file, so that the partner knows. A file that failed its checks is not
an original: the partner may send the same interchange again, corrected. One that failed later,
at its mapping, is: once the flow is fixed, replay it. Do not replay the file of this code: all its
interchanges would be processed, those received already a second time, so the api refuses it unless
the request asks for a second delivery (`deliverAgain`). `LibrediInterchangesReceivedAgain` alerts
on them ([operations](operations.md#interchanges-received-again)).

Message: Some interchanges of the file were received already (interchange 1 was received already,
in message 0192e4a8-0000-7000-8000-000000000001): a file is processed whole, so it is not
processed, and its acknowledgement rejects them all, those received already as duplicates. Ask
the partner to send its new interchanges again, in a file of their own.

What to do: Ask the partner to send the new interchanges of the file again, in a file of their
own. If the original was replayed or must be processed again, replay the original rather than the
copy.

## Errors of a mapping

A mapping that fails gives no output: nothing partial is kept. Its error says which field it was
computing, what the expression read there, what that gave, and what to change. `libredi test`, the
preview of the console and the message itself show the same text:

```text
EXPRESSION_FAILED in lines[1].quantity: $number() cannot read a number: QTY[0].e1.c2 gives
"12,50". Turn the decimal comma into a point: $number($replace(QTY[0].e1.c2, ",", ".")). (item 2
of SG25)
  line 57: $number(QTY[0].e1.c2)
                  ^
```

| Part | Field of the error | Example |
| --- | --- | --- |
| What failed | `code`, and `reason` when it is an expression | `EXPRESSION_FAILED`, `NOT_A_NUMBER` |
| For which field of the output | `field` | `lines[1].quantity`, whose item is the second that `forEach` selects |
| In which expression, and where | `expression`, `position`: the characters up to the end of the call or the operator that failed | `$number(QTY[0].e1.c2)`, `8` |
| What was read | `reads`: the part of the expression, as it is written | `QTY[0].e1.c2` |
| What it gave | `found`: 32 characters of it at most ([ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)) | `"12,50"` |
| Which limit was reached | `limit` | `maxSequence` |

The codes and the reasons are stable; the messages may be improved without notice.

### The codes

| Code | What happened | What to do |
| --- | --- | --- |
| `INVALID_EXPRESSION` | An expression is not valid JSONata. It is refused before any document is read | Correct it at the position given |
| `UNAVAILABLE_FUNCTION` | An expression reads `$now`, `$millis`, `$random`, `$shuffle` or `$eval` | Take the value from the message, such as `interchange.date`, or from a lookup table |
| `EXPRESSION_FAILED` | An expression is valid, and fails on this document | See the reason below |
| `TOO_DEEP` | A function calls itself too many times, or a value nests too deeply (`limit` says which) | Look for a recursion that does not end |
| `TOO_LONG` | A list, a text, a value, the output or the mapping itself is larger than its limit | Look for a range or a loop that grows with the message: the limits are far above what a message needs |
| `TIMEOUT` | The document took longer than the time limit | Look for a list read again for each item of another one, or for a regular expression with a repetition inside another, such as `(a+)+` |
| `OUT_OF_MEMORY` | The document needed more memory than the limit | The same |
| `INVALID_MAPPING` | The mapping is not shaped as [its contract](../contracts/mapping/README.md) says | Check the file against its schema: the field is named |
| `CANONICAL_INVALID` | The mapping ran, and what it gave is not the valid canonical document its `flow` names | The message names the place, the rule and the schema ([canonical documents](../contracts/canonical/README.md)). Map the value, or ask for a file that has it |
| `INVALID_INPUT` | The input is not JSON data | A fault of the program that calls the runner |
| `WORKER_FAILED`, `BUSY` | The worker stopped, or too many documents wait | Not a fault of the mapping: try again, then see the logs of the translator |

### The reasons of an expression

| Reason | What happened | What to do |
| --- | --- | --- |
| `SYNTAX` | The expression cannot be parsed | The message names what is missing, and what stands before it |
| `UNKNOWN_FUNCTION` | What is called does not exist, or is a value | Write its name as the [reference](mapping-reference.md#jsonata-cheat-sheet) does, with its `$` |
| `WRONG_ARGUMENT` | A function is given another kind of value than it takes: most often a list, because the segment repeats | Pick one item (`QTY[0]`), or call the function on each (`QTY.$f($)`) |
| `NOT_A_NUMBER` | `$number()` or an operator is given something else than a number: a text, an empty element, a decimal comma | Convert the text, or guard the field for the messages without a value |
| `NOT_COMPARABLE` | `<`, `>` or `^(...)` is given a number and a text | Convert one of them |
| `NOT_A_DATE` | The date does not exist, such as a 13th month, or is not written as the picture says | Check the picture, then the date the partner sent |
| `WRONG_PICTURE` | The picture of a date or of a number is not valid | Correct it: `[Y0001]-[M01]-[D01]`, `#,##0.00` |
| `NOT_ONE_RESULT` | `$single()` finds no result, or several | Narrow its condition, or take the first with `[0]` |
| `WRONG_KEY` | The name of a property of an object is not a text, or is there twice | Put names in quotes: `{"name": value}` |
| `NOT_DATA` | The field gives a function, or a number that JSON cannot hold | Call the function: `$string(x)`, not `$string` |
| `RAISED` | The mapping itself refused the document, with `$error()` or `$assert()` | The message is the one its author wrote, 300 characters at most: what it quotes of the document is their choice |
| `OTHER` | Another error of JSONata, in its own words | |

A field that is **missing** is not an error: the property is left out of the output, and the
canonical document or the partner's message is then checked against its schema. To fail there and
then, with the words of your choice, write `value ?? $error("why")`.
