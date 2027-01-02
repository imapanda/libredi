import {
  exampleMessage,
  ISSUE_CATALOGUE,
  type IssueCode,
  type ValidationLayer,
} from "../issues.ts";

/*
 * docs/x12-validation-errors.md is written from the catalogue by this function, and a test compares the
 * two, so that the page cannot drift from the code. To update the page after changing the catalogue:
 * LIBREDI_UPDATE_DOCS=1 pnpm --filter @libredi/x12 test
 */

const LAYERS: readonly (readonly [ValidationLayer, string, string])[] = [
  [
    "tokenizer",
    "File integrity",
    "Problems with the file itself, found while reading it: the ISA segment that opens it and declares the delimiters, the segment tags, the characters, a file that is cut off.",
  ],
  [
    "envelope",
    "Envelopes",
    "The segments that wrap the data: ISA and IEA around an interchange, GS and GE around a group, ST and SE around a transaction set. Checked without a schema.",
  ],
  [
    "structure",
    "Structure of a transaction set",
    "The order of its segments and loops, and how often each may occur, as the schema you supply says it.",
  ],
  [
    "element",
    "Elements",
    "The values: which are mandatory, their types and lengths, and which go together, as the schema says it.",
  ],
  ["code", "Codes", "Coded values, against the lists of the schema."],
];

const WIDTH = 98;

function wrap(text: string): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line !== "" && line.length + word.length + 1 > WIDTH) {
      lines.push(line);
      line = "";
    }
    line += `${line === "" ? "" : " "}${word}`;
  }
  return [...lines, line].join("\n");
}

const INTRO = `# X12 validation errors

What the validator tells you when an ANSI X12 file is wrong, and how to read it. The validator is
\`validate(bytes, { schemas })\` in [\`@libredi/x12\`](../packages/x12/README.md). Its issues have the
fields of the [EDIFACT ones](validation-errors.md): \`code\`, \`message\`, \`position\`, \`line\`,
\`column\`, \`expected\`, \`found\`, \`hint\`, \`severity\` and \`layer\`.

- **The codes are stable.** A program may switch on \`code\`; renaming one is a breaking change.
  Messages and hints are English text for people: they may be improved without notice.
- **Positions** count from 1. \`segment\` is the number of the segment in its interchange (ISA is 1),
  and \`interchange\`, a field of its own, the number of the interchange in the file, from 0. For a
  segment that is missing it is the first segment after the gap, or the one after the last when the
  file ends. An empty element counts. A message names an element the way people who read X12 do:
  GS06 is the sixth element of GS.
- **One cause, one issue.** When a file stops being readable, the check ends there with that issue and
  does not add its consequences; the report then says it is not \`complete\`, and what it was
  \`stoppedBy\`.
- **The text of the file is quoted with care**: cut after 32 characters, control characters shown as
  \`?\`.
- **No text, dictionary or code list of the X12 standard is reproduced here**: it is copyrighted
  ([ADR 7](adr/0007-standards-licensing.md)). Libredi knows the syntax of the envelope, and describes
  it in its own words, with the usual terms of the trade such as control number.
`;

/** The page docs/x12-validation-errors.md, from the catalogue. */
export function catalogueDocument(): string {
  const codes = Object.entries(ISSUE_CATALOGUE) as [
    IssueCode,
    (typeof ISSUE_CATALOGUE)[IssueCode],
  ][];
  const sections = LAYERS.flatMap(([layer, title, about]) => {
    const own = codes.filter(([, info]) => info.layer === layer);
    return own.length === 0
      ? []
      : [
          `## ${title}`,
          wrap(about),
          ...own.flatMap(([code, info]) => [
            `### \`${code}\``,
            wrap(`**${info.title}.** Severity: ${info.severity}.`),
            wrap(info.meaning),
            wrap(`Message: ${exampleMessage(code)}`),
            wrap(`What to do: ${info.hint}`),
          ]),
        ];
  });
  return `${[INTRO.trimEnd(), ...sections].join("\n\n")}\n`;
}
