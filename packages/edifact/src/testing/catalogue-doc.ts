import {
  exampleMessage,
  ISSUE_CATALOGUE,
  type IssueCode,
  type ValidationLayer,
} from "../issues.ts";

/*
 * docs/validation-errors.md is written from the catalogue by this function, and a test compares
 * the two, so that the page cannot drift from the code. To update the page after changing the
 * catalogue: LIBREDI_UPDATE_DOCS=1 pnpm --filter @libredi/edifact test
 */

const LAYERS: readonly [ValidationLayer, string, string][] = [
  [
    "tokenizer",
    "File integrity",
    "Problems with the file itself, found while reading it: the UNA string, the segment tags, the character set, a file that is cut off, a message too large to check.",
  ],
  [
    "envelope",
    "Envelopes",
    "The segments that wrap the data: UNB and UNZ around an interchange, UNG and UNE around a group, UNH and UNT around a message. Checked without a registry.",
  ],
  [
    "structure",
    "Message structure",
    "Segment order, groups and how often a segment may occur, from the message structure of the registry.",
  ],
  [
    "element",
    "Data elements",
    "The values: mandatory data, types and lengths, from the segment and data element definitions of the registry.",
  ],
  ["code", "Code lists", "Coded values, against the code lists of the registry."],
];

const WIDTH = 98;

function wrap(text: string, indent = ""): string {
  const lines: string[] = [];
  let line = indent;
  for (const word of text.split(" ")) {
    if (line.length + word.length + 1 > WIDTH && line.trim() !== "") {
      lines.push(line.trimEnd());
      line = indent;
    }
    line += `${line.trim() === "" ? "" : " "}${word}`;
  }
  lines.push(line.trimEnd());
  return lines.join("\n");
}

const INTRO = `# Validation errors

What the validator tells you when a file is wrong, and how to read it. The validator is
\`validate(bytes)\` in [\`@libredi/edifact\`](../packages/edifact/README.md); each problem it finds is
an **issue**, and an issue is made to answer four questions for someone who does not know EDIFACT.

| Question | Field | Example |
| --- | --- | --- |
| What is wrong? | \`code\`, \`message\` | \`UNT_COUNT_MISMATCH\`: UNT gives the number of segments as 13, but the message has 12 |
| Where? | \`position\`, \`line\`, \`column\`, \`offset\` | segment 23 (UNT), element 1; line 23, column 5 |
| What was expected, what was found? | \`expected\`, \`found\` | \`12\` and \`13\` |
| What do I do about it? | \`hint\` | Count the segments from UNH to UNT inclusive and write that number in the first element of UNT |

Other fields: \`severity\` (\`error\`: the message cannot be trusted as it is; \`warning\`: it can, but
something is off) and \`layer\` (the layer of the validator that found the problem; for
\`MISSING_MANDATORY_ELEMENT\` and \`INVALID_DATA_TYPE\` it is \`envelope\` when the segment is one of the
envelope, which is checked without a registry). \`expected\` and \`found\` are short phrases, and are
\`null\` when there is nothing to compare.

- **The codes are stable.** They are the names of the sample corpus
  ([\`samples/edifact\`](../samples/edifact/README.md)). A program may switch on \`code\`; renaming one
  is a breaking change. Messages and hints are English text for people: they may be improved
  without notice, so do not parse them.
- **Positions** are the ones of the registry and the corpus: \`segment\` is the 1-based number of the
  segment in the interchange (UNB is 1, the UNA string is 0); \`element\` and \`component\` are
  1-based, a composite counts as one element and an empty element counts; \`repetition\` is the
  1-based number of the repetition of an element that uses the syntax 4 repetition separator,
  counted from the second: \`null\` means the element itself, which is its first repetition, and
  \`component\` counts within the repetition. A field is \`null\` when the issue is about something
  larger: a whole segment, a whole element, or the whole file.
  For a segment that is missing, \`segment\` is the first segment after the gap, or the one after
  the last when the file ends.
- **One cause, one issue.** When a file stops being readable (a cut-off file, a bad UNA string, a
  message too large for the memory budget), the check ends there with that issue and does not add
  the consequences, such as every segment that is missing after the cut; the report says it is not
  \`complete\`. A missing composite is one issue, not one for each of its components.
- **The text of the file is quoted with care.** A reference or a count taken from the file is cut
  after 32 characters and its control characters are shown as \`?\`. A message with such values is
  shown in the console and kept with the message; log lines from \`info\` up and alerts carry only
  its code and position ([ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)).
- \`formatIssue(issue)\` writes an issue as a block for a terminal or a log.
- **A partner can change the severity of a code**, for one flow, or drop it: see
  [Partner overrides](partner-overrides.md). The codes under File integrity cannot be changed.
`;

/**
 * The codes the worker gives a file it refuses before the checks of the catalogue run: not codes of
 * this package's validator, but on the same page, where an operator looks a code up.
 */
const PIPELINE = `## Refused before the checks

The worker gives these codes to a file that it does not process. The message fails at \`received\`,
or at \`parsed\` when the worker had to read the file to know, and nothing of it is mapped.

### \`SENDER_NOT_PARTNER\`

**The interchange does not come from the partner of its endpoint.** Severity: error.

An inbound interchange comes from the partner whose endpoint received the file, so its sender (UNB,
its identification and qualifier) must be one of that partner's identifiers, in the environment of
the message. An identifier recorded without a qualifier takes any. The worker refuses the file when
an interchange's sender is not one of them, when the partner has no identifiers, and when the file
came from no partner. It sends no acknowledgement (CONTRL) for the file, and the audit log records
the refusal (\`message.sender-refused\`). An interchange that names no sender is refused too, even
where the partner's rules let it through.

Message: The sender of interchange 2 of the file (UNB) is not one of the identifiers of the partner
it came from: the file is not processed, and gets no acknowledgement.

What to do: If the partner sends under an identifier it was not given, add it to the partner (its
scheme, qualifier and value) and replay the message. Otherwise find out where the file came from
before anything else.

### \`SENDER_AMBIGUOUS\`

**Another partner could own the sender of the interchange too.** Severity: error.

A sender is a partner's when one of the partner's identifiers has its value and the same qualifier,
or no qualifier (which takes any). One partner only of an environment may own a sender, or a file
of one could pass for the other's: the api refuses to register two identifiers that one sender
could carry. When identifiers recorded before it did name a sender for two partners (active or
not), a file that gives that sender is refused, whichever of the two it came from, as a CONTRL is
(\`CONTRL_SENDER_AMBIGUOUS\`). It sends no acknowledgement for the file, the audit log records the
refusal (\`message.sender-refused\`), and neither partner is named.

Message: The sender of interchange 1 of the file (UNB) is one that more than one partner of the
environment could own: the file is not processed, and gets no acknowledgement. Give each partner
identifiers of its own, each with its qualifier where two partners share a value.

What to do: In *Partners*, find the partners with an identifier of that value: give each the
qualifier it sends under, or remove the identifier from the one that does not send it. Then replay
the message.

### \`TEST_IN_PRODUCTION\`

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
Meanwhile, \`acceptTests: true\` in the settings of the flow takes its files as real ones: set it in
test, and promote the flow. Before you replay the message, look for a new copy of it. One with the
same control reference is a duplicate of the replay, or the replay a duplicate of it. One with
another reference is a second order: nothing links the two, and the ERP would receive both.

**A CONTRL marked as a test** fails the same way in production, and changes nothing. Production
sends no test, so it answers an interchange of the test environment, whose control reference one of
production can have too. Ask the partner to send the CONTRLs of its tests to the test environment.
For a partner that marks all it sends, \`acceptTests: true\` in the settings of the flow that sends
to it takes them; then replay the CONTRL. One that the partner does not mark is applied as any
other: nothing says that it answers a test.

### \`MESSAGE_NOT_READ\`

**A message has what the directory gives no place to.** Severity: error.

The flow has partner rules (\`settings.overrides\`) that make the file valid, and a message of it
holds a segment, an element or a component that the tree of the directory has no place for. The
mapping would not see it, so the worker fails the file instead of losing it, and its CONTRL rejects
it. It happens when a rule turns off an error such as \`TOO_MANY_REPETITIONS\`,
\`UNKNOWN_SEGMENT\` or \`UNEXPECTED_ELEMENT\`.

Message: The file is valid with the partner's rules, but a message of it has what the directory
gives no place to: BGM: segment 3 (BGM) comes again, and the document has room for one: a partner
that sends several needs a rule that lets them come (maxOccurs). Change the rules of the flow
(settings.overrides) to allow it, rather than to hide the error.

What to do: When the partner means to send it, allow it: \`maxOccurs\` for a segment, a group or an
element that comes several times. The mapping then reads a list. What the directory does not know
cannot be read: ask the partner to leave it out.

### \`CONTRL_MIXED\`

**The file holds acknowledgements (CONTRL) and other messages.** Severity: error.

A file is processed as one message, which ends \`acknowledged\` when it is a CONTRL, or goes on to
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

### \`CONTRL_NOT_UNDERSTOOD\`

**The partner's acknowledgement (CONTRL) does not say what it answers.** Severity: error.

An acknowledgement gives an action (0083) for each interchange it answers, and for the messages of
it: 7 accepted, 4 rejected, 8 received. The worker applies none of a CONTRL that gives another one,
or none, or that says something of no interchange (a UCM before any UCI): it could be a rejection.
The interchanges you sent still wait for their acknowledgement.

Message: The CONTRL cannot be understood: the action it gives for interchange IC000900, or for a
message of it, is not accepted (7), rejected (4) or received (8). Nothing of it is applied. Ask the
partner what its answer is.

What to do: Read the CONTRL (\`libredi inspect\`), and ask the partner whether it accepted the
interchange and to send a CONTRL that says so.

### \`TOO_MANY_SENDERS\`

**The interchanges of the file name more senders than one partner has.** Severity: error.

A file comes from one partner, which sends under one identifier, or a few. The worker takes at most
50 distinct senders (UNB, identification and qualifier) in a file, a CONTRL or any other, and
refuses a file of more before it asks which partners own them. It sends no acknowledgement (CONTRL)
for the file.

Message: The interchanges of the file name more than 50 senders (UNB), the most one partner may send
under in one file: it is not processed, and gets no acknowledgement. Ask the partner to send each of
its senders' interchanges in files of their own.

What to do: Look at the senders of the file (\`libredi inspect\`). A file that gathers the
interchanges of several companies has to come as one file for each, through the endpoint of each.

### \`TOO_MANY_MESSAGES\`

**The file holds more messages than the worker processes in one file.** Severity: error.

The worker processes at most 10,000 interchanges, groups and messages together in a file: each
message is a document that the worker maps, keeps and records, the record of all of them in one
step, and each interchange gets its own acknowledgement. It counts them one at a time, as it reads them,
and refuses a file with more before it checks or summarises it; the senders of the interchanges
it read until then are still checked first (\`SENDER_NOT_PARTNER\`). It sends no acknowledgement
(CONTRL) for the file. The size of a file of fewer does not matter, up to what the intake takes.

Message: The file holds more than 10000 interchanges, groups and messages together, the most the
worker processes in one file: it is not processed, and gets no acknowledgement. Ask the partner to
send them in several files.

What to do: Ask the partner to send its messages in several files, then tell the partner that this
one was not processed.

### \`TOO_MANY_INTERCHANGES\`

**More interchanges of the file ask for an acknowledgement than the worker answers for one file.**
Severity: error.

Each interchange that asks for an acknowledgement (UNB 0031 is 1) gets a CONTRL of its own: a number
of the partner's counter, a file in the archive and a delivery. The worker writes at most 500 for one
file, and only when its flow sends them. It refuses a file that asks for more once the senders of its
interchanges are checked (\`SENDER_NOT_PARTNER\`), before it writes any, so the partner gets no
acknowledgement. An interchange that does not ask does not count.

Message: 620 interchanges of the file ask for an acknowledgement, and the worker writes at most 500
for one file: it is not processed, and gets none. Ask the partner to send its interchanges in several
files.

What to do: Ask the partner to send its interchanges in several files, then tell the partner that
this one was not processed.

### \`INTERCHANGE_RECEIVED_ALREADY\`

**Some interchanges of the file were received already.** Severity: error.

An interchange is the same when its sender, recipient and control reference (UNB) are, in the
environment, whatever file it comes in. A valid file whose interchanges were all received already
is not processed: it is recorded as a \`duplicate\` of the first, and the audit log records it
(\`message.duplicate-interchange\`). A file is processed whole, so one that repeats some of its
interchanges among new ones, or holds the same one twice, fails with this code and claims none of
them. The CONTRL of either rejects the interchanges received already with 26 (duplicate detected),
and the new ones with the file, so that the partner knows. A file that failed its checks is not
an original: the partner may send the same interchange again, corrected. One that failed later,
at its mapping, is: once the flow is fixed, replay it. Do not replay the file of this code: all its
interchanges would be processed, those received already a second time, so the api refuses it unless
the request asks for a second delivery (\`deliverAgain\`). \`LibrediInterchangesReceivedAgain\` alerts
on them ([operations](operations.md#interchanges-received-again)).

Message: Some interchanges of the file were received already (interchange 1 was received already,
in message 0192e4a8-0000-7000-8000-000000000001): a file is processed whole, so it is not
processed, and its acknowledgement rejects them all, those received already as duplicates. Ask
the partner to send its new interchanges again, in a file of their own.

What to do: Ask the partner to send the new interchanges of the file again, in a file of their
own. If the original was replayed or must be processed again, replay the original rather than the
copy.
`;

/**
 * The errors of a mapping (@libredi/mapping), for the same reason: whoever looks a code up finds it
 * on this page. A test of that package compares the reasons with its own.
 */
const MAPPING = `## Errors of a mapping

A mapping that fails gives no output: nothing partial is kept. Its error says which field it was
computing, what the expression read there, what that gave, and what to change. \`libredi test\`, the
preview of the console and the message itself show the same text:

\`\`\`text
EXPRESSION_FAILED in lines[1].quantity: $number() cannot read a number: QTY[0].e1.c2 gives
"12,50". Turn the decimal comma into a point: $number($replace(QTY[0].e1.c2, ",", ".")). (item 2
of SG25)
  line 57: $number(QTY[0].e1.c2)
                  ^
\`\`\`

| Part | Field of the error | Example |
| --- | --- | --- |
| What failed | \`code\`, and \`reason\` when it is an expression | \`EXPRESSION_FAILED\`, \`NOT_A_NUMBER\` |
| For which field of the output | \`field\` | \`lines[1].quantity\`, whose item is the second that \`forEach\` selects |
| In which expression, and where | \`expression\`, \`position\`: the characters up to the end of the call or the operator that failed | \`$number(QTY[0].e1.c2)\`, \`8\` |
| What was read | \`reads\`: the part of the expression, as it is written | \`QTY[0].e1.c2\` |
| What it gave | \`found\`: 32 characters of it at most ([ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)) | \`"12,50"\` |
| Which limit was reached | \`limit\` | \`maxSequence\` |

The codes and the reasons are stable; the messages may be improved without notice.

### The codes

| Code | What happened | What to do |
| --- | --- | --- |
| \`INVALID_EXPRESSION\` | An expression is not valid JSONata. It is refused before any document is read | Correct it at the position given |
| \`UNAVAILABLE_FUNCTION\` | An expression reads \`$now\`, \`$millis\`, \`$random\`, \`$shuffle\` or \`$eval\` | Take the value from the message, such as \`interchange.date\`, or from a lookup table |
| \`EXPRESSION_FAILED\` | An expression is valid, and fails on this document | See the reason below |
| \`TOO_DEEP\` | A function calls itself too many times, or a value nests too deeply (\`limit\` says which) | Look for a recursion that does not end |
| \`TOO_LONG\` | A list, a text, a value, the output or the mapping itself is larger than its limit | Look for a range or a loop that grows with the message: the limits are far above what a message needs |
| \`TIMEOUT\` | The document took longer than the time limit | Look for a list read again for each item of another one, or for a regular expression with a repetition inside another, such as \`(a+)+\` |
| \`OUT_OF_MEMORY\` | The document needed more memory than the limit | The same |
| \`INVALID_MAPPING\` | The mapping is not shaped as [its contract](../contracts/mapping/README.md) says | Check the file against its schema: the field is named |
| \`CANONICAL_INVALID\` | The mapping ran, and what it gave is not the valid canonical document its \`flow\` names | The message names the place, the rule and the schema ([canonical documents](../contracts/canonical/README.md)). Map the value, or ask for a file that has it |
| \`INVALID_INPUT\` | The input is not JSON data | A fault of the program that calls the runner |
| \`WORKER_FAILED\`, \`BUSY\` | The worker stopped, or too many documents wait | Not a fault of the mapping: try again, then see the logs of the translator |

### The reasons of an expression

| Reason | What happened | What to do |
| --- | --- | --- |
| \`SYNTAX\` | The expression cannot be parsed | The message names what is missing, and what stands before it |
| \`UNKNOWN_FUNCTION\` | What is called does not exist, or is a value | Write its name as the [reference](mapping-reference.md#jsonata-cheat-sheet) does, with its \`$\` |
| \`WRONG_ARGUMENT\` | A function is given another kind of value than it takes: most often a list, because the segment repeats | Pick one item (\`QTY[0]\`), or call the function on each (\`QTY.$f($)\`) |
| \`NOT_A_NUMBER\` | \`$number()\` or an operator is given something else than a number: a text, an empty element, a decimal comma | Convert the text, or guard the field for the messages without a value |
| \`NOT_COMPARABLE\` | \`<\`, \`>\` or \`^(...)\` is given a number and a text | Convert one of them |
| \`NOT_A_DATE\` | The date does not exist, such as a 13th month, or is not written as the picture says | Check the picture, then the date the partner sent |
| \`WRONG_PICTURE\` | The picture of a date or of a number is not valid | Correct it: \`[Y0001]-[M01]-[D01]\`, \`#,##0.00\` |
| \`NOT_ONE_RESULT\` | \`$single()\` finds no result, or several | Narrow its condition, or take the first with \`[0]\` |
| \`WRONG_KEY\` | The name of a property of an object is not a text, or is there twice | Put names in quotes: \`{"name": value}\` |
| \`NOT_DATA\` | The field gives a function, or a number that JSON cannot hold | Call the function: \`$string(x)\`, not \`$string\` |
| \`RAISED\` | The mapping itself refused the document, with \`$error()\` or \`$assert()\` | The message is the one its author wrote, 300 characters at most: what it quotes of the document is their choice |
| \`OTHER\` | Another error of JSONata, in its own words | |

A field that is **missing** is not an error: the property is left out of the output, and the
canonical document or the partner's message is then checked against its schema. To fail there and
then, with the words of your choice, write \`value ?? $error("why")\`.
`;

export function catalogueMarkdown(): string {
  const out: string[] = [
    INTRO.trimEnd(),
    "",
    "## Catalogue",
    "",
    wrap(
      "The messages below are examples, with the values of the file in the place of the words in braces of the catalogue. The ones for file integrity are written by the reader of the file and name the place in its own words.",
    ),
    "",
  ];
  for (const [layer, title, about] of LAYERS) {
    const codes = (Object.keys(ISSUE_CATALOGUE) as IssueCode[]).filter(
      (code) => ISSUE_CATALOGUE[code].layer === layer,
    );
    if (codes.length === 0) {
      continue;
    }
    out.push(`### ${title}`, "", wrap(about), "");
    for (const code of codes) {
      const info = ISSUE_CATALOGUE[code];
      out.push(
        `#### \`${code}\``,
        "",
        `**${info.title}.** Severity: ${info.severity}.`,
        "",
        wrap(info.meaning),
        "",
        wrap(`Message: ${exampleMessage(code)}`),
        "",
        wrap(`What to do: ${info.hint}`),
        "",
      );
    }
  }
  out.push(PIPELINE.trimEnd(), "", MAPPING.trimEnd(), "");
  return `${out.join("\n").trimEnd()}\n`;
}
