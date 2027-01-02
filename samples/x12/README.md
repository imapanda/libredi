# Synthetic X12 sample corpus

Fictitious ANSI X12 interchanges to develop and test [`packages/x12`](../../packages/x12/README.md)
against. Valid samples cover the delimiters, line breaks and encodings of an interchange and the
nesting of its envelope; invalid samples have one defect each, one for every code of the [X12
validation errors](../../docs/x12-validation-errors.md) but `SEGMENT_TOO_LARGE`, which needs a
segment of 256 KiB. One of these defects, a control number used twice, is a warning: the file is
valid.

**Nothing here is real, and only the layout of the envelope is X12.** The standard is copyrighted,
and passing on its segments, elements and codes needs a licence that Libredi does not have
([ADR 7](../../docs/adr/0007-standards-licensing.md)).

## Rules

1. **Everything between ST and SE is invented.** The transaction set is `Q50`, with a header,
   parties, lines and a total. Its segments are `QHD`, `QPT`, `QLN`, `QTX` and `QTL`. None of them
   exists. Do not use the number of a real transaction set, a real segment tag or a real code, not
   even in a comment.
2. **The envelope has its real layout and invented values.** ISA, GS, ST, SE, GE, IEA, and the TA1
   of one sample, are what makes a file X12. Their qualifiers, versions, kinds and flags (`Q0`,
   `QA`, `QQQ`, `Q`, `00000`, `Q00100`) are made up.
3. **Companies are called `SAMPLE …`**, dates are in 2030, references look like `PO-0001`.
4. **Never copy** a sample from a guide, a partner, a tool or the web, and never shorten a real
   file.
5. **Byte-exact files.** A `.x12` file is stored as a partner would send it. `.gitattributes`,
   `.editorconfig` and the spell checker leave it alone; check that your editor does too.
6. **Expected results never come from Libredi's own code**, or a bug would confirm itself. These
   were written with a throwaway script that builds each file and its expected result from the same
   lists.

## Layout

```text
samples/x12/
  valid/     <what it shows>.x12                            + .expected.json
  invalid/   <error-code-in-kebab-case>[-<variant>].x12     + .expected.json
```

The expected result of a **valid** sample has its `encoding` and, for each of its `interchanges`,
the `delimiters` (`repetition` is null when there is none) and the `segments`: the tag, then each
element as a list of repetitions, each a list of components, empty when there is nothing.

The expected result of an **invalid** sample names the sample it was made from (`basedOn`), says
whether the whole file could be read (`complete`), and gives the one issue the validator must
report: its code, severity, layer and position, and what was expected and found (null when there is
nothing to compare).
