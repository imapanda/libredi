# Mapping editor

The page `/mappings` of the console: a person reviews and adjusts a mapping
([`contracts/mapping`](../../../../../contracts/mapping/README.md)), often drafted by an AI
assistant, and sees its fixtures run as it changes ([#130](https://github.com/imapanda/libredi/issues/130),
[#131](https://github.com/imapanda/libredi/issues/131)).

| File | What it does |
| --- | --- |
| `document.ts` | The mapping as a YAML document: read, changed field by field and written back with its comments and layout; the field table; the check against the contract; one expression checked by the compiler of the translator |
| `generate-validator.ts`, `generated/` | The check of `mapping.schema.json`, compiled by Ajv ahead of time: the console is served with `script-src 'self'`, which forbids compiling code in the browser. Run `pnpm --filter @libredi/web generate` after a change of the schema; a test fails until then |
| `completion.ts` | The names of the input that can come next at the caret, read from the input of the first fixture through the `forEach` around the field |
| `highlight.ts` | The tokens of a JSONata expression, for colouring; never refuses a text being typed |
| `ExpressionEditor.tsx` | A native text area over a coloured copy of its text, with the character where the expression fails marked and the error written under it with its line and column |
| `FieldTable.tsx` | The table of the fields (path, expression, confidence, specification, note) and the panel that edits one |
| `PreviewPanel.tsx`, `preview.ts`, `preview.worker.ts` | The fixtures run with the pure evaluator of `@libredi/mapping`, the code of the translator, in a Web Worker stopped after 3 seconds; the differences with the expected output, path by path, those on a field of low confidence marked |
| `store.ts` | Where a mapping is read and kept: a local file today, behind an interface for the API of #288 |
| `messages.ts` | The texts, in English and French, kept with the feature |

Choices:

- **No code editor library.** CodeMirror or Monaco would bring hundreds of kilobytes, their own
  keyboard handling and their own accessibility. A native text area keeps the keyboard, undo,
  selection and screen readers as everywhere else; colouring and the error mark are drawn behind
  it, and completion is a list of suggestions (`aria-autocomplete`) on the same text area.
- **Completion from the data.** The names offered are those the input of the first fixture has
  where the path is, inside the `forEach` around the field, through predicates: segments, groups,
  elements and components of an EDIFACT message as much as the keys of a canonical document. A
  fixture that lacks an optional segment does not offer it.
- **The YAML document is the state**, not the data read from it: a field changed keeps the rest
  of the file as its author wrote it.
- **An emptied expression stays, empty**, so that the field keeps its kind while it is typed
  again; the contract then says it is empty.
- The page is loaded when first opened, apart from the rest of the console.
